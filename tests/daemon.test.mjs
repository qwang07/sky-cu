import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DaemonClient } from '../src/daemon-client.mjs';
import { startDaemon } from '../src/daemon.mjs';
import { ensurePrivateDir } from '../src/paths.mjs';
import { writePolicyAtomic } from '../src/policy.mjs';
import { ReleaseResultSchema } from '../src/protocol.mjs';
import { SessionRuntime } from '../src/session/runtime.mjs';
import { fakeClient } from './helpers/runtime-fixture.mjs';

const app_id = 'com.apple.calculator';
const target = { app_id };
const click = { app_id, x: 10, y: 20 };
const wait = { app_id, match: { kind: 'text_contains', pattern: 'missing' }, timeout_ms: 900, interval_ms: 350 };
const inspect = (client) => client.callTool('inspect_app', target);
const status = (client) => client.callTool('status');
const indexed = (snapshot) => ({ app_id, element_index: 1, snapshot_id: snapshot.snapshotId });

async function until(condition) {
  const end = performance.now() + 3000;
  while (!await condition()) {
    if (performance.now() >= end) assert.fail('Condition was not reached');
    await delay(5);
  }
}

async function fixture(t, { config = {}, options = {}, prepare, quarantine = false } = {}) {
  let daemon;
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await daemon?.stop();
  });
  const fake = fakeClient(t, 'normal', config);
  const { paths, client, frames } = fake;
  writePolicyAtomic(paths.policyPath, { version: 1, apps: { [app_id]: { access: 'interactive' } } });
  await prepare?.(fake);
  const runtimes = [];
  const runtimeFactory = (args) => {
    const runtime = new SessionRuntime({
      ...args, client, observeFn: () => ({ observation: 'clean', ownershipVerified: false, reason: 'test' }),
      terminateProcessGroup: quarantine ? async () => { await client.terminateProcessGroup(); return false; } : undefined,
    });
    runtimes.push(runtime);
    return runtime;
  };
  daemon = await startDaemon({ paths, runtimeFactory, ...options });
  function connect(channel = 'tool', metadata = {}) {
    const peer = new DaemonClient({ paths, channel, ...metadata });
    clients.push(peer);
    return peer;
  }
  const calls = () => frames.filter((f) => f.params?.tool === 'js')
    .map((f) => JSON.parse(f.params.arguments.code.split('\n').at(-2)).tool);
  return { ...fake, daemon, runtimes, calls, connect, a: connect(), b: connect(), admin: connect('admin') };
}

// Keep the real framing, session binding, runtime and audit file without a Unix listener.
function memoryTransport(t) {
  const servers = new Map();
  t.mock.method(net.Server.prototype, 'listen', function (file) {
    servers.set(file, this);
    queueMicrotask(() => this.emit('listening'));
    return this;
  });
  const chmod = fs.chmodSync;
  t.mock.method(fs, 'chmodSync', (file, mode) => {
    if (!servers.has(file)) chmod(file, mode);
  });
  t.mock.method(net, 'connect', (file) => {
    const requests = new PassThrough();
    const replies = new PassThrough();
    servers.get(file).emit('connection', Duplex.from({ readable: requests, writable: replies }));
    return Duplex.from({ readable: replies, writable: requests });
  });
}

test('memory transport audits validated client metadata per connection across owner changes', async (t) => {
  memoryTransport(t);
  const { a, paths, connect } = await fixture(t);
  const metadata = { clientName: 'Local Client-1', clientPid: 4242 };
  const named = connect('tool', metadata);
  const same = connect('tool', metadata);
  const { sessionId } = await status(named);
  assert.notEqual(sessionId, (await status(same)).sessionId);
  await assert.rejects(status(connect('tool', { clientPid: 0 })), { code: 'INVALID_PARAMS' });
  await assert.rejects(status(connect('tool', { clientName: 'invalid\nname' })), { code: 'INVALID_PARAMS' });
  await inspect(named);
  await named.callTool('type_text', { app_id, text: '5', verify: true });
  await inspect(a);
  await assert.rejects(named.callTool('type_text', { app_id: 'test.denied', text: 'secret123' }), { code: 'POLICY_DENIED' });
  const audit = fs.readFileSync(paths.auditLogPath, 'utf8');
  assert.doesNotMatch(audit, /secret123/);
  const entries = audit.trim().split('\n').map(JSON.parse);
  const executions = entries.filter((entry) => entry.event === 'executed' && entry.tool === 'inspect_app');
  assert.equal(executions[0].sessionId, sessionId);
  assert.deepEqual(executions.map(({ clientName, clientPid }) => ({ clientName, clientPid })),
    [metadata, { clientName: undefined, clientPid: process.pid }]);
  const denied = entries.find((entry) => entry.event === 'rejected');
  assert.equal(denied.sessionId, sessionId);
  assert.equal(denied.clientName, metadata.clientName);
  assert.equal(denied.clientPid, metadata.clientPid);
  assert.equal(denied.errorCode, 'POLICY_DENIED');
  assert.ok(entries.every((entry) => !('text' in entry) && !('args' in entry) && !Object.values(entry).includes('5')));
});

test('memory transport accepts cancellation with metadata and scopes it to the requesting connection', async (t) => {
  memoryTransport(t);
  const { connect, calls } = await fixture(t);
  const metadata = { clientName: 'Local Client-1', clientPid: 4242 };
  const first = connect('tool', metadata);
  const second = connect('tool', metadata);
  const controller = new AbortController();
  const args = { ...wait, timeout_ms: 5000, interval_ms: 2000 };
  const waiting = assert.rejects(first.callTool('wait_for', args, { signal: controller.signal }), { code: 'TIMEOUT' });
  const other = assert.rejects(second.callTool('wait_for', args), { code: 'TIMEOUT' });
  await until(async () => calls().length === 2 && (await status(second)).queueDepth === 2);
  controller.abort();
  await waiting;
  assert.equal((await status(first)).queueDepth, 1);
  await second.callTool('release');
  await other;
  assert.equal((await status(second)).queueDepth, 0);
});

async function raw(t, file) {
  const socket = net.connect(file);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const send = (frame) => socket.write(JSON.stringify(frame) + '\n');
  const read = async () => JSON.parse((await lines.next()).value);
  return { socket, send, read };
}

test('private, isolated sockets reject cross-channel calls, forged identities, JS and a second daemon', async (t) => {
  const { a, paths, daemon, runtimes, admin } = await fixture(t);
  for (const file of [paths.socketPath, daemon.adminPath, paths.lockPath]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(fs.statSync(paths.runtimeDir).mode & 0o777, 0o700);
  const tool = await raw(t, paths.socketPath);
  const management = await raw(t, daemon.adminPath);
  tool.send({ id: 1, method: 'admin.stop', params: {} });
  management.send({ id: 1, method: 'tool.call', params: { tool: 'status', args: {} } });
  for (const peer of [tool, management]) assert.equal((await peer.read()).error.code, 'INVALID_PARAMS');
  tool.send({ id: 2, sessionId: 'forged', method: 'tool.call', params: { tool: 'status', args: {} } });
  assert.equal((await tool.read()).error.code, 'INVALID_PARAMS');
  await assert.rejects(a.callTool('batch_js', { code: 'unsafe' }), { code: 'UNSUPPORTED_CAPABILITY' });
  const inode = fs.statSync(paths.socketPath).ino;
  await assert.rejects(startDaemon({ paths }), /already listening/);
  assert.equal(fs.statSync(paths.socketPath).ino, inode);
  assert.equal((await status(a)).executorState, 'NEW');
  assert.equal(runtimes.length, 0);
  assert.deepEqual(await admin.callAdmin('admin.stop'), { stopped: true });
  for (const file of [paths.socketPath, daemon.adminPath, paths.lockPath]) assert.equal(fs.existsSync(file), false);
});

test('only refused sockets with a dead PID are reclaimed', async (t) => {
  const { paths, a } = await fixture(t, { prepare: async ({ paths }) => {
    ensurePrivateDir(paths.runtimeDir);
    const child = spawnSync(process.execPath, ['-e', [
      "const fs = require('node:fs');",
      "const socket = require('node:net').createServer();",
      'socket.listen(process.argv[1], () => { fs.chmodSync(process.argv[1], 0o600); process.exit(0); });',
    ].join('\n'), paths.socketPath]);
    assert.equal(child.status, 0, child.stderr.toString());
    assert.ok(fs.statSync(paths.socketPath).isSocket());
    fs.writeFileSync(paths.lockPath, String(process.pid), { mode: 0o600 });
    await assert.rejects(startDaemon({ paths }), /already running/);
    fs.writeFileSync(paths.lockPath, String(child.pid));
  } });
  assert.equal(Number(fs.readFileSync(paths.lockPath)), process.pid);
  assert.equal((await status(a)).executorState, 'NEW');
});

test('status and release never launch, and inactive release or EOF cannot disturb another owner', async (t) => {
  const { a, b, connect, frames, launches, runtimes } = await fixture(t);
  const initial = await status(a);
  assert.deepEqual(initial.touchedApps, []);
  assert.equal(ReleaseResultSchema.parse(await a.callTool('release')).reason, 'not_active_owner');
  assert.equal(runtimes.length, 0);
  const snapshot = await inspect(b);
  const own = await status(b);
  assert.notEqual(own.sessionId, initial.sessionId);
  assert.deepEqual(own.touchedApps, [app_id]);
  assert.equal(JSON.stringify(await status(a)).includes(own.sessionId), false);
  assert.deepEqual((await status(a)).touchedApps, []);
  assert.equal((await a.callTool('release')).reason, 'not_active_owner');
  a.close();
  await b.callTool('click', indexed(snapshot));
  assert.equal(launches.length, 1);
  assert.equal(frames.some((f) => f.params?.tool === 'turn_ended'), false);
  const old = await inspect(b);
  const release = ReleaseResultSchema.parse(await b.callTool('release'));
  assert.equal(release.processExited, true);
  assert.deepEqual(await b.callTool('release'), release);
  await assert.rejects(b.callTool('click', indexed(old)), { code: 'STALE_SNAPSHOT' });
  const next = await inspect(b);
  b.close();
  await until(() => runtimes.at(-1).state === 'CLOSED');
  await assert.rejects(connect().callTool('click', indexed(next)), { code: 'STALE_SNAPSHOT' });
});

test('ownership transfer resets the kernel, invalidates AX and rejects stale requests before takeover', async (t) => {
  const { a, b, frames, launches } = await fixture(t);
  const first = await inspect(a);
  const second = await inspect(b);
  assert.ok(second.generation > first.generation);
  await assert.rejects(a.callTool('click', indexed(first)), { code: 'STALE_SNAPSHOT' });
  await assert.rejects(a.callTool('click', indexed(second)), { code: 'STALE_SNAPSHOT' });
  await b.callTool('click', indexed(second));
  assert.equal(frames.filter((f) => f.params?.tool === 'js_reset').length, 1);
  assert.equal(launches.length, 1);
});

for (const cause of ['timeout', 'disconnect', 'abort']) {
  test('no late write after ' + cause + ', group exits before B starts', async (t) => {
    const config = { modeByTool: { click: 'hang_and_late_write' }, lateWriteDelayMs: 500, notifyWorker: true };
    const { a, b, launches, signals, runtimes } = await fixture(t, {
      config, options: { timeoutMs: cause === 'timeout' ? 150 : 3000 },
      prepare({ root }) { config.lateWritePath = path.join(root, 'late-write'); },
    });
    await inspect(a);
    const started = once(launches[0].child.stderr, 'data');
    const controller = new AbortController();
    const pending = assert.rejects(a.callTool('click', click, { signal: controller.signal }),
      { code: 'OUTCOME_UNKNOWN', retryable: false });
    await started;
    const peer = inspect(b);
    if (cause === 'disconnect') a.close();
    if (cause === 'abort') controller.abort();
    await pending;
    await peer;
    assert.equal(runtimes[0].state, 'CLOSED');
    assert.equal(launches.length, 2);
    const group = -launches[0].child.pid;
    assert.equal(signals[0].pid, group);
    assert.throws(() => process.kill(group, 0), { code: 'ESRCH' });
    await delay(580);
    assert.equal(fs.existsSync(config.lateWritePath), false);
  });
}

test('hot policy denial blocks queued writes before reset and audits no input', async (t) => {
  const { a, b, admin, calls, paths, frames } = await fixture(t, { config: { delayMs: 200 } });
  const work = inspect(b);
  await until(() => calls().length === 1);
  const denied = assert.rejects(a.callTool('type_text', { app_id, text: 'DO-NOT-LOG' }), { code: 'POLICY_DENIED' });
  await until(async () => (await status(a)).queueDepth === 1);
  const before = await admin.callAdmin('admin.status');
  await admin.callAdmin('admin.policy.set', { app_id, access: 'deny' });
  assert.ok((await admin.callAdmin('admin.status')).policyVersion > before.policyVersion);
  await Promise.all([work, denied]);
  assert.deepEqual(calls(), ['inspect_app']);
  assert.equal(frames.some((f) => f.params?.tool === 'js_reset'), false);
  await admin.callAdmin('admin.policy.remove', target);
  assert.deepEqual((await admin.callAdmin('admin.policy.show')).apps, {});
  const audit = fs.readFileSync(paths.auditLogPath, 'utf8');
  assert.match(audit, /POLICY_DENIED/);
  assert.doesNotMatch(audit, /DO-NOT-LOG/);
});

test('corrupt external policy is rejected on dequeue without touching runtime', async (t) => {
  const { a, paths, calls } = await fixture(t, { config: { delayMs: 120 } });
  const first = inspect(a);
  const queued = assert.rejects(inspect(a), { code: 'POLICY_CORRUPT' });
  await until(() => calls().length === 1);
  fs.writeFileSync(paths.policyPath, '{');
  await Promise.all([first, queued]);
  assert.deepEqual(calls(), ['inspect_app']);
});

test('wait_for yields between polls, times out normally and issues a usable snapshot on a hit', async (t) => {
  const { a, b, calls } = await fixture(t);
  const waiting = a.callTool('wait_for', wait);
  await until(() => calls().length === 1);
  await inspect(b);
  const result = await waiting;
  assert.equal(result.matched, false);
  assert.ok(result.elapsedMs >= 890);
  assert.deepEqual(calls().slice(0, 3), ['wait_for', 'inspect_app', 'wait_for']);
  const hit = await a.callTool('wait_for', { ...wait, match: { kind: 'element_present', pattern: 'Button' } });
  assert.equal(hit.matched, true);
  await a.callTool('click', indexed(hit));
});

test('wait_for rechecks permission on each poll and release cancels sleeping requests', async (t) => {
  const { a, calls, admin } = await fixture(t);
  const waiting = assert.rejects(a.callTool('wait_for', wait), { code: 'POLICY_DENIED' });
  await until(() => calls().length === 1);
  await admin.callAdmin('admin.policy.set', { app_id, access: 'deny' });
  await waiting;
  assert.equal(calls().length, 1);
  await admin.callAdmin('admin.policy.set', { app_id, access: 'read-only' });
  const next = assert.rejects(a.callTool('wait_for', wait), { code: 'TIMEOUT' });
  await until(async () => calls().length === 2 && (await status(a)).queueDepth === 1);
  await a.callTool('release');
  await next;
  assert.equal((await status(a)).queueDepth, 0);
});

test('round robin admits B before repeated A calls and preserves A FIFO', async (t) => {
  const { a, b, calls } = await fixture(t, { config: { delayMs: 90 } });
  const jobs = [inspect(a), a.callTool('click', click), a.callTool('scroll', { app_id, direction: 'down' })];
  await until(() => calls().length === 1);
  jobs.push(b.callTool('list_apps'));
  await Promise.all(jobs);
  assert.deepEqual(calls(), ['inspect_app', 'list_apps', 'click', 'scroll']);
});

test('cancellation is local to the connection, including identical RPC IDs', async (t) => {
  const { a, paths, calls } = await fixture(t, { config: { delayMs: 130 } });
  const other = await raw(t, paths.socketPath);
  const request = inspect(a);
  await until(() => calls().length === 1);
  other.send({ id: 2, method: 'tool.cancel', params: { requestId: 1 } });
  assert.equal((await other.read()).result.cancelled, false);
  other.send({ id: 1, method: 'tool.call', params: { tool: 'click', args: click } });
  other.send({ id: 3, method: 'tool.cancel', params: { requestId: 1 } });
  const responses = [await other.read(), await other.read()];
  assert.equal(responses.find((r) => r.id === 3).result.cancelled, true);
  assert.equal(responses.find((r) => r.id === 1).error.code, 'TIMEOUT');
  await request;
  assert.deepEqual(calls(), ['inspect_app']);
});

test('user stop clears jobs immediately, no automatic reconnect or input echo', async (t) => {
  const { a, launches, paths, calls } = await fixture(t, { config: { modeByTool: { type_text: 'user_interrupted' } } });
  const input = 'sensitive-input';
  const stopped = { code: 'USER_INTERRUPTED', message: 'USER_INTERRUPTED' };
  await Promise.all([
    assert.rejects(a.callTool('type_text', { app_id, text: input }), stopped),
    assert.rejects(inspect(a), stopped), assert.rejects(a.callTool('click', click), stopped),
  ]);
  await assert.rejects(inspect(a), stopped);
  assert.equal((await status(a)).queueDepth, 0);
  assert.equal(launches.length, 1);
  assert.deepEqual(calls(), ['type_text']);
  assert.doesNotMatch(fs.readFileSync(paths.auditLogPath, 'utf8'), /sensitive-input/);
});

test('unconfirmed exit quarantines even after another client connects', async (t) => {
  const { a, b, launches } = await fixture(t, { quarantine: true });
  await inspect(a);
  assert.equal((await a.callTool('release')).processExited, false);
  await assert.rejects(b.callTool('click', click), { code: 'RUNTIME_QUARANTINED' });
  assert.equal(launches.length, 1);
});

test('queue and line limits, client timeout cancellation and disconnect cleanup', async (t) => {
  const { a, b, paths, calls } = await fixture(t, {
    options: { maxQueueLength: 1, maxMessageBytes: 256 }, config: { delayMs: 220 },
  });
  const first = inspect(a);
  await until(() => calls().length === 1);
  const second = assert.rejects(b.callTool('inspect_app', target, { timeoutMs: 150 }), { code: 'TIMEOUT' });
  await until(async () => (await status(a)).queueDepth === 1);
  await assert.rejects(inspect(a), { code: 'QUEUE_FULL' });
  await Promise.all([first, second]);
  assert.equal(calls().length, 1);
  const { socket } = await raw(t, paths.socketPath);
  const closed = once(socket, 'close');
  socket.write('中'.repeat(86));
  await closed;
  const pending = assert.rejects(inspect(a), { code: 'INTERNAL_ERROR' });
  a.close();
  await pending;
});

test('connection limit rejects extra clients and admin.stop retires an active owner', async (t) => {
  const { a, b, admin, connect, runtimes } = await fixture(t, { options: { maxConnections: 2 } });
  await inspect(a);
  await admin.callAdmin('admin.status');
  await assert.rejects(status(b));
  await assert.rejects(status(connect()));
  await admin.callAdmin('admin.stop');
  assert.equal(runtimes[0].state, 'CLOSED');
});

test('active release drains the in-flight write and cancels queued work from only its owner', async (t) => {
  const { a, b, calls, runtimes } = await fixture(t, { config: { modeByTool: { click: 'hang_and_late_write' } } });
  const unknown = assert.rejects(a.callTool('click', click), { code: 'OUTCOME_UNKNOWN' });
  const queued = assert.rejects(inspect(a), { code: 'TIMEOUT' });
  await until(() => calls().length === 1);
  const next = inspect(b);
  await until(async () => (await status(b)).queueDepth === 2);
  const released = await a.callTool('release');
  assert.equal(released.processExited, true);
  await Promise.all([unknown, queued, next]);
  assert.equal(runtimes[0].state, 'CLOSED');
  assert.deepEqual(calls(), ['click', 'inspect_app']);
});

test('screenshot admission holds one slot until delivery and honors screenshot-only revocation', async (t) => {
  const { a, b, admin, calls } = await fixture(t, { config: { delayMs: 100 } });
  const image = a.callTool('screenshot', target);
  await until(() => calls().length === 1);
  await assert.rejects(b.callTool('screenshot', target), { code: 'QUEUE_FULL' });
  assert.equal((await image).byteLength, 4);
  await admin.callAdmin('admin.policy.set', { app_id, access: 'interactive', screenshot: false });
  await assert.rejects(a.callTool('screenshot', target), { code: 'POLICY_DENIED' });
  assert.deepEqual(calls(), ['screenshot']);
});

test('client verifies private socket permissions on every send', async (t) => {
  const { a, paths, runtimes } = await fixture(t);
  await status(a);
  fs.chmodSync(paths.socketPath, 0o644);
  await assert.rejects(inspect(a), /private/);
  assert.equal(runtimes.length, 0);
  fs.chmodSync(paths.socketPath, 0o600);
});
