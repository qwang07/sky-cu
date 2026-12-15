import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { createAuditLog } from './audit.mjs';
import { readLines } from './daemon-client.mjs';
import { ensurePrivateDir, resolvePaths, verifySocketPathSafety } from './paths.mjs';
import {
  evaluateAccess, filterAllowedRunningApps, loadPolicy, removePolicyApp, setPolicyApp, showPolicy, writePolicyAtomic,
} from './policy.mjs';
import {
  analyzeBatch, ClientMetadataSchema, createConnectionSessions, parseDaemonRequest, SkyCuError, ToolRpcSchema,
} from './protocol.mjs';
import { SessionRuntime } from './session/runtime.mjs';
import { createAtomicTools } from './tools/atomic.mjs';
import { createSnapshots } from './tools/snapshots.mjs';

const rpcId = ToolRpcSchema.shape.id;
const cancelSchema = z.object({
  id: rpcId, ...ClientMetadataSchema.shape, method: z.literal('tool.cancel'), params: z.object({ requestId: rpcId }).strict(),
}).strict();
const inactive = {
  protocolEnded: false, processExited: false, observation: 'unknown',
  ownershipVerified: true, reason: 'not_active_owner',
};

function coordinator({ paths, maxQueueLength, timeoutMs, runtimeFactory, auditLog }) {
  const snapshots = createSnapshots();
  const atomic = createAtomicTools({ snapshots });
  const pending = new Set();
  const ready = new Map();
  let active;
  let last;
  let runtime;
  let owner;
  let policy;
  let stopped = false;

  function record({ sessionId, clientName, clientPid }, entry) {
    return auditLog.record({ ...entry, sessionId, clientName, clientPid });
  }

  // A single runtime serves multiple connections. Attribute events to its current owner.
  const runtimeAuditLog = {
    get degraded() { return auditLog.degraded; },
    record(entry) { return record(owner, entry); },
  };

  function getPolicySnapshot() {
    const next = loadPolicy(paths.policyPath);
    if (next.fingerprint !== policy?.fingerprint || next.status !== policy?.status) policy = next;
    return policy;
  }

  function authorize({ session, tool, args, batch, revoked }, policySnapshot = getPolicySnapshot()) {
    if (revoked) throw new SkyCuError('POLICY_DENIED');
    const appId = args.app_id;
    const access = evaluateAccess({ policySnapshot, tool, appId, requiredTools: batch?.requiredTools });
    if (!access.allowed || auditLog.degraded) {
      const code = access.errorCode ?? 'AUDIT_UNAVAILABLE';
      record(session, { event: 'rejected', appId, tool, stepCount: batch?.stepCount,
        policyVersion: policySnapshot.version, reason: access.reason, errorCode: code });
      throw new SkyCuError(code);
    }
    return policySnapshot;
  }

  function finish(job, error, result) {
    if (!pending.delete(job)) return;
    clearTimeout(job.timer);
    clearTimeout(job.deadlineTimer);
    const queue = ready.get(job.session);
    if (queue?.includes(job)) {
      queue.splice(queue.indexOf(job), 1);
      if (!queue.length) ready.delete(job.session);
    }
    job.session.jobs.delete(job.id);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function cancel(job, code = 'TIMEOUT') {
    if (active !== job) return finish(job, new SkyCuError(code));
    job.controller.abort();
    if (owner === job.session && runtime.state === 'STARTING') runtime.release('cancel');
  }

  function clearSession(session, code) {
    snapshots.invalidateSession(session.sessionId);
    session.touched.clear();
    for (const job of session.jobs.values()) cancel(job, code);
  }

  function interrupt(session) {
    session.interrupted = true;
    clearSession(session, 'USER_INTERRUPTED');
  }

  function release(session, reason = 'release') {
    clearSession(session, 'TIMEOUT');
    if (session !== owner) return inactive;
    return runtime.release(reason);
  }

  function check(job) {
    if (job.revoked) throw new SkyCuError('POLICY_DENIED');
    if (job.session.interrupted) throw new SkyCuError('USER_INTERRUPTED');
    if (job.controller.signal.aborted || stopped || job.session.closed || performance.now() >= job.deadline) {
      throw new SkyCuError('TIMEOUT');
    }
  }

  function remaining(job) {
    const left = job.deadline - performance.now();
    const ms = Math.min(timeoutMs, job.batch ? Math.floor(left) : Math.ceil(left));
    if (job.batch && ms < Math.max(1000, job.batch.totalSleepMs + 1000)) throw new SkyCuError('TIMEOUT');
    return Math.max(1, ms);
  }

  async function dispatch(job) {
    const { session, tool, args, controller: { signal } } = job;
    check(job);
    authorize(job);
    // An idle process fault or an out-of-band release can still be draining.
    if (runtime && !['READY', 'CLOSED', 'QUARANTINED'].includes(runtime.state)) {
      await runtime.release('drain');
      check(job);
      authorize(job);
    }
    if (runtime?.state === 'QUARANTINED') throw new SkyCuError('RUNTIME_QUARANTINED');
    if (job.batch) remaining(job);
    if (job.batch?.usesElementIndex || args.element_index !== undefined) {
      snapshots.validate({ sessionId: session.sessionId, appId: args.app_id,
        snapshotId: args.snapshot_id, runtimeGeneration: runtime?.runtimeGeneration });
    }
    if (!runtime || runtime.state === 'CLOSED') {
      snapshots.invalidateAll();
      owner = session;
      runtime = runtimeFactory({ getPolicySnapshot, auditLog: runtimeAuditLog, onSessionTerminated: () => interrupt(owner) });
      await runtime.start();
    } else if (owner !== session) {
      snapshots.invalidateAll();
      owner = session;
      try {
        await runtime.reset({ signal, timeoutMs: job.batch ? remaining(job) : timeoutMs });
      } catch (error) {
        await runtime.release('reset_failed');
        throw error;
      }
    }
    check(job);
    const policySnapshot = authorize(job);
    const executionMs = remaining(job);
    if (args.app_id) session.touched.add(args.app_id);
    const result = await atomic.execute({ sessionId: session.sessionId, tool, args, runtime, signal,
      policySnapshot, timeoutMs: executionMs,
      beforeDelivery: () => {
        if (job.batch) check(job);
        if (job.batch || tool === 'inspect_app' || tool === 'wait_for' || tool === 'screenshot' || args.verify) {
          authorize(job);
        }
      },
    });
    if (tool === 'list_apps') return filterAllowedRunningApps(authorize(job), result);
    return result;
  }

  function enqueue(job) {
    if (!ready.has(job.session)) ready.set(job.session, []);
    ready.get(job.session).push(job);
    pump();
  }

  function elapsed(job) { return Math.round(performance.now() - job.start); }
  function expire(job) {
    if (job === active) return cancel(job);
    finish(job, null, { matched: false, appId: job.args.app_id, elapsedMs: elapsed(job) });
  }

  async function pump() {
    if (active || stopped) return;
    while (ready.size && !stopped) {
      // Rotate after service, even when the other client joined mid-call.
      if (ready.size > 1 && ready.keys().next().value === last) {
        const queue = ready.get(last);
        ready.delete(last);
        ready.set(last, queue);
      }
      const [session, queue] = ready.entries().next().value;
      ready.delete(session);
      const job = active = queue.shift();
      last = session;
      if (queue.length) ready.set(session, queue);
      try {
        const result = await dispatch(job);
        if (job.tool !== 'wait_for') finish(job, null, result);
        else if (performance.now() >= job.deadline) {
          snapshots.invalidateSession(session.sessionId);
          finish(job, null, { matched: false, appId: job.args.app_id, elapsedMs: elapsed(job) });
        } else if (result.matched) finish(job, null, { ...result, elapsedMs: elapsed(job) });
        else job.timer = setTimeout(() => enqueue(job), job.args.interval_ms);
      } catch (error) {
        if (error.code === 'USER_INTERRUPTED') interrupt(session);
        if (session.interrupted) finish(job, new SkyCuError('USER_INTERRUPTED'));
        else if (job.revoked && error.code !== 'OUTCOME_UNKNOWN') finish(job, new SkyCuError('POLICY_DENIED'));
        else if (job.batch && job.controller.signal.aborted && error.code !== 'OUTCOME_UNKNOWN') {
          finish(job, new SkyCuError('TIMEOUT'));
        } else if (job.tool === 'wait_for' && performance.now() >= job.deadline
          && ['TIMEOUT', 'INTERNAL_ERROR'].includes(error.code)) {
          finish(job, null, { matched: false, appId: job.args.app_id, elapsedMs: elapsed(job) });
        } else finish(job, error);
      } finally {
        if (runtime && runtime.state !== 'READY') snapshots.invalidateAll();
        active = undefined;
      }
    }
  }

  function status(session) {
    return {
      ...(session && { sessionId: session.sessionId, touchedApps: [...session.touched],
        interrupted: session.interrupted, activeOwner: owner === session && ['READY', 'EXECUTING'].includes(runtime.state) }),
      policyVersion: getPolicySnapshot().version, queueDepth: pending.size - (active ? 1 : 0),
      executorState: runtime?.state ?? 'NEW', auditDegraded: auditLog.degraded,
    };
  }

  function toolRequest(session, { id, method, params }, batch) {
    if (method === 'tool.cancel') {
      const job = session.jobs.get(params.requestId);
      if (job) cancel(job);
      return { cancelled: Boolean(job) };
    }
    const { tool, args } = params;
    if (session.jobs.has(id)) throw new SkyCuError('INVALID_PARAMS');
    if (tool === 'release') return release(session);
    if (tool === 'status') return status(session);
    if (session.interrupted) throw new SkyCuError('USER_INTERRUPTED');
    authorize({ session, tool, args, batch });
    if (pending.size - (active ? 1 : 0) >= maxQueueLength) throw new SkyCuError('QUEUE_FULL');
    const start = performance.now();
    const job = { id, session, tool, args, batch, start, controller: new AbortController(),
      deadline: batch ? start + timeoutMs : tool === 'wait_for' ? start + args.timeout_ms : Infinity,
      ...Promise.withResolvers() };
    if (batch) job.deadlineTimer = setTimeout(() => cancel(job), timeoutMs);
    if (tool === 'wait_for') job.deadlineTimer = setTimeout(() => expire(job), args.timeout_ms);
    session.jobs.set(id, job);
    pending.add(job);
    enqueue(job);
    return job.promise;
  }

  function adminRequest({ method, params }) {
    if (method === 'admin.status') return status();
    const { app_id, force_reset, ...rule } = params;
    const current = showPolicy(getPolicySnapshot());
    if (!current && !(method === 'admin.policy.set' && force_reset)) throw new SkyCuError('POLICY_CORRUPT');
    if (method === 'admin.policy.show') return current;
    const next = method === 'admin.policy.set'
      ? setPolicyApp(current ?? { version: 1, apps: {} }, app_id, rule) : removePolicyApp(current, app_id);
    writePolicyAtomic(paths.policyPath, next);
    const updated = getPolicySnapshot();
    // Revocation is terminal for both queued and active jobs, even after a re-grant.
    for (const job of pending) {
      if (job !== active && current && job.args.app_id !== app_id) continue;
      try {
        authorize(job, updated);
      } catch (error) {
        job.revoked = true;
        cancel(job, error.code);
      }
    }
    return showPolicy(updated);
  }

  return {
    toolRequest, adminRequest,
    disconnect(session) {
      session.closed = true;
      return release(session, 'eof');
    },
    async stop() {
      stopped = true;
      snapshots.invalidateAll();
      for (const job of pending) cancel(job);
      await runtime?.release('stop');
    },
  };
}

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
function sameFile(a, b) { return a && b && a.dev === b.dev && a.ino === b.ino; }

async function probe(file) {
  const socket = net.connect(file);
  socket.setTimeout(1000, () => socket.destroy(new Error('Socket probe timed out')));
  try {
    await once(socket, 'connect');
    throw new Error('Daemon already listening on ' + file);
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
  } finally {
    socket.destroy();
  }
}

async function claim(paths, files) {
  ensurePrivateDir(paths.runtimeDir);
  const lock = paths.lockPath;
  const previous = stat(lock);
  const stale = new Map();
  for (const file of files) {
    verifySocketPathSafety(file);
    const existing = stat(file);
    if (existing) {
      await probe(file);
      stale.set(file, existing);
    }
  }
  if (!previous && stale.size) throw new Error('Cannot establish ownership of stale socket');
  if (previous) {
    if (!previous.isFile() || previous.uid !== process.getuid() || previous.nlink !== 1 || previous.size > 32) {
      throw new Error('Unsafe daemon lock');
    }
    const fd = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let pid;
    try {
      if (!sameFile(previous, fs.fstatSync(fd))) throw new Error('Daemon lock changed');
      pid = Number(fs.readFileSync(fd, 'utf8').trim());
    } finally {
      fs.closeSync(fd);
    }
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error('Invalid daemon PID');
    try {
      process.kill(pid, 0);
      throw new Error('Daemon already running');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    // Serialize contenders recovering the same dead PID, then recheck identities.
    const guard = lock + '.reap-' + pid;
    fs.closeSync(fs.openSync(guard, 'wx', 0o600));
    try {
      if (!sameFile(previous, stat(lock))) throw new Error('Daemon lock changed');
      for (const [file, existing] of stale) {
        if (!sameFile(existing, stat(file))) throw new Error('Daemon socket changed');
        fs.unlinkSync(file);
      }
      fs.unlinkSync(lock);
    } finally {
      fs.unlinkSync(guard);
    }
  }
  const fd = fs.openSync(lock, 'wx', 0o600);
  const owned = fs.fstatSync(fd);
  function unlock() {
    if (sameFile(owned, stat(lock))) fs.unlinkSync(lock);
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
  } catch (error) {
    unlock();
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  return unlock;
}

function deliverImage(socket, line, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.destroy();
      finish();
    }, timeoutMs);
    function finish() {
      clearTimeout(timer);
      socket.off('close', finish);
      socket.off('error', finish);
      resolve();
    }
    socket.once('close', finish);
    socket.once('error', finish);
    try {
      socket.write(line, finish);
    } catch {
      socket.destroy();
      finish();
    }
  });
}

export async function startDaemon({
  paths = resolvePaths(), runtimeFactory = (options) => new SessionRuntime(options),
  auditLog = createAuditLog(paths.auditLogPath), timeoutMs = 30000,
  maxConnections = 16, maxMessageBytes = 1024 * 1024, maxQueueLength = 64, imageWriteTimeoutMs = 10000,
} = {}) {
  if (![maxConnections, maxMessageBytes, maxQueueLength, timeoutMs, imageWriteTimeoutMs]
    .every((n) => Number.isSafeInteger(n) && n > 0) || timeoutMs > 2147483000 || imageWriteTimeoutMs > 2147483647) {
    throw new SkyCuError('INVALID_PARAMS');
  }
  const adminPath = path.join(paths.runtimeDir, 'admin.sock');
  const files = [paths.socketPath, adminPath];
  const sessions = createConnectionSessions();
  const sockets = new Set();
  const servers = [];
  const scheduler = coordinator({ paths, maxQueueLength, timeoutMs, runtimeFactory, auditLog });
  const unlock = await claim(paths, files);
  let stopping;
  let imagePending = false;

  function stop(requester, id) {
    if (stopping) return stopping;
    stopping = (async () => {
      for (const server of servers) server.close();
      try {
        await scheduler.stop();
      } finally {
        for (const socket of sockets) {
          if (socket !== requester) socket.destroy();
        }
        unlock();
      }
      if (requester?.writable) requester.end(JSON.stringify({ id, result: { stopped: true } }) + '\n');
    })();
    return stopping;
  }

  function accept(channel, socket) {
    if (stopping || sockets.size >= maxConnections) return socket.destroy();
    sockets.add(socket);
    let session;
    const disconnect = () => {
      if (!sockets.delete(socket)) return;
      if (session) {
        sessions.unbind(socket);
        scheduler.disconnect(session);
      }
    };
    socket.on('error', () => socket.destroy());
    socket.once('end', disconnect);
    socket.once('close', disconnect);
    readLines(socket, maxMessageBytes, async (frame) => {
      if (stopping) return;
      const id = rpcId.safeParse(frame?.id).data ?? null;
      let reserved = false;
      try {
        let result;
        if (channel === 'admin') {
          const request = parseDaemonRequest('admin', frame);
          if (request.method === 'admin.stop') return stop(socket, id);
          result = scheduler.adminRequest(request);
        } else {
          const request = frame?.method === 'tool.cancel'
            ? cancelSchema.safeParse(frame).data : parseDaemonRequest('tool', frame);
          if (!request) throw new SkyCuError('INVALID_PARAMS');
          if (!session) {
            const { clientName, clientPid } = request;
            session = { ...sessions.bind(socket, { clientName, clientPid }),
              jobs: new Map(), touched: new Set(), interrupted: false };
          }
          const batch = request.params.tool === 'batch' ? analyzeBatch(request.params.args) : undefined;
          if (request.params.tool === 'screenshot' || batch?.hasScreenshot) {
            if (imagePending) throw new SkyCuError('QUEUE_FULL');
            reserved = imagePending = true;
          }
          result = await scheduler.toolRequest(session, request, batch);
        }
        if (!socket.writable) return;
        const line = JSON.stringify({ id, result }) + '\n';
        if (reserved) await deliverImage(socket, line, imageWriteTimeoutMs);
        else socket.write(line);
      } catch (error) {
        const code = error instanceof SkyCuError ? error.code : 'INTERNAL_ERROR';
        const message = error.message === 'screenshot_too_large' ? error.message : code;
        if (socket.writable) socket.write(JSON.stringify({ id, error: { code, message } }) + '\n');
      } finally {
        if (reserved) imagePending = false;
      }
    });
  }

  try {
    for (const file of files) {
      const channel = file === adminPath ? 'admin' : 'tool';
      const server = net.createServer((socket) => accept(channel, socket));
      server.listen(file);
      await once(server, 'listening');
      servers.push(server);
      fs.chmodSync(file, 0o600);
      verifySocketPathSafety(file);
    }
    return { paths, adminPath, stop: () => stop() };
  } catch (error) {
    await stop();
    throw error;
  }
}
