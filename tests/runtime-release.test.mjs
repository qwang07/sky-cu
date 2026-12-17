import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import { createAuditLog } from '../src/audit.mjs';
import { createIsolatedRunTmpDir, resolvePaths } from '../src/paths.mjs';
import { observeSkyResiduals } from '../src/platform/macos/observe.mjs';
import { ReleaseResultSchema } from '../src/protocol.mjs';
import { executeProtocolRelease } from '../src/release.mjs';
import { SessionRuntime } from '../src/session/runtime.mjs';
import { fakeClient } from './helpers/runtime-fixture.mjs';

const appId = 'com.apple.calculator';
const read = { tool: 'inspect_app', appId, code: 'getAppState()', isWrite: false };
const write = { tool: 'click', appId, code: 'private_click()', isWrite: true };
const policy = { status: 'ready', version: 1, apps: { [appId]: { access: 'interactive' } } };
const clean = { observation: 'clean', ownershipVerified: false, reason: 'no_residual_observed' };

function fixture(t, mode, config, options = {}) {
  const fake = fakeClient(t, mode, config);
  const events = [];
  const auditLog = { degraded: false, record: (event) => events.push(event) };
  const runtime = new SessionRuntime({
    client: fake.client, auditLog, getPolicySnapshot: () => policy, observeFn: () => clean, ...options,
  });
  const states = () => events.filter((e) => e.event === 'state').map((e) => e.decision);
  return { ...fake, runtime, auditLog, events, states };
}

test('single flight, normal state transitions, matching metadata and idempotent release', async (t) => {
  const { runtime, states, frames, events } = fixture(t);
  assert.equal(runtime.state, 'NEW');
  const startup = runtime.start();
  assert.equal(runtime.state, 'STARTING');
  await assert.rejects(runtime.execute(read));
  await startup;
  const work = runtime.execute(write);
  assert.equal(runtime.state, 'EXECUTING');
  await assert.rejects(runtime.execute(write), { code: 'QUEUE_FULL' });
  assert.equal((await work).isError, false);
  assert.equal(runtime.state, 'READY');
  const release = runtime.release();
  assert.equal(runtime.state, 'RELEASING');
  await assert.rejects(runtime.execute(write));
  assert.equal(runtime.release(), release);
  assert.deepEqual(await release, { protocolEnded: true, processExited: true, ...clean });
  assert.equal(runtime.state, 'CLOSED');
  await assert.rejects(runtime.execute(write));
  assert.equal(runtime.release(), release);
  assert.deepEqual(states(), ['STARTING', 'READY', 'EXECUTING', 'READY', 'RELEASING', 'CLOSED']);
  const calls = frames.filter((f) => f.method === 'mcpServer/tool/call').map((f) => f.params);
  assert.deepEqual(calls.map((p) => p.tool), ['js', 'turn_ended']);
  assert.deepEqual(calls[1].arguments, {
    hook_event_name: 'Stop', session_id: runtime.threadId, turn_id: calls[0]._meta['x-codex-turn-metadata'].turn_id,
  });
  assert.doesNotMatch(JSON.stringify(events), /private_click|Calculator/);
  assert.equal(events.find((e) => e.event === 'release').releaseSummary.processExited, true);
});

test('A1/A2: sessions with shared cache and separate state preserve the other run and historical files', async (t) => {
  const a = fakeClient(t);
  const b = fakeClient(t);
  Object.assign(b.paths, resolvePaths({
    SKY_CU_HOME: b.root, SKY_CU_CACHE_DIR: a.paths.cacheDir, SKY_CU_STATE_DIR: b.paths.stateDir,
  }));
  assert.equal(a.paths.cacheDir, b.paths.cacheDir);
  assert.notEqual(a.paths.stateDir, b.paths.stateDir);
  const historical = createIsolatedRunTmpDir(path.join(a.paths.isolatedCodexHome, 'tmp'));
  const sentinels = [path.join(historical.path, 'history'), path.join(path.dirname(historical.path), 'sentinel')];
  for (const file of sentinels) fs.writeFileSync(file, 'historical');
  const originalInodes = sentinels.map((file) => fs.statSync(file).ino);
  const checkHistory = () => {
    assert.equal(fs.statSync(historical.path).ino, historical.ino);
    assert.deepEqual(sentinels.map((file) => fs.statSync(file).ino), originalInodes);
    for (const file of sentinels) assert.equal(fs.readFileSync(file, 'utf8'), 'historical');
  };
  const runtimeFor = ({ client, paths }) => new SessionRuntime({
    client, auditLog: createAuditLog(paths.auditLogPath), getPolicySnapshot: () => policy, observeFn: () => clean,
  });
  const first = runtimeFor(a);
  const second = runtimeFor(b);
  await first.start();
  const firstTmp = a.launches[0].env.TMPDIR;
  const firstFile = path.join(firstTmp, 'first');
  fs.writeFileSync(firstFile, 'a');
  await second.start();
  const secondTmp = b.launches[0].env.TMPDIR;
  assert.notEqual(firstTmp, secondTmp);
  assert.equal(path.dirname(firstTmp), path.dirname(secondTmp));
  assert.equal(fs.readFileSync(firstFile, 'utf8'), 'a');
  const secondFile = path.join(secondTmp, 'second');
  fs.writeFileSync(secondFile, 'b');
  checkHistory();

  assert.equal((await first.release()).processExited, true);
  assert.equal(fs.existsSync(firstTmp), false);
  assert.equal(fs.readFileSync(secondFile, 'utf8'), 'b');
  assert.equal((await second.execute(read)).isError, false);
  checkHistory();
  assert.equal((await second.release()).processExited, true);
  assert.equal(fs.existsSync(secondTmp), false);
  checkHistory();
});

test('A3: replaced run directories are preserved and audited without filesystem details', async (t) => {
  for (const change of ['symlink', 'inode', 'mode']) {
    await t.test(change, async (t) => {
      const { client, paths, root, launches } = fakeClient(t);
      const runtime = new SessionRuntime({
        client, auditLog: createAuditLog(paths.auditLogPath), observeFn: () => clean,
      });
      await runtime.start();
      const tmp = launches[0].env.TMPDIR;
      const outside = path.join(root, 'private-original');
      const original = change === 'mode' ? tmp : outside;
      const sentinel = 'private-sentinel';
      fs.writeFileSync(path.join(tmp, sentinel), 'keep');
      if (change === 'mode') {
        fs.chmodSync(tmp, 0o750);
      } else {
        fs.renameSync(tmp, outside);
        if (change === 'symlink') fs.symlinkSync(outside, tmp, 'dir');
        else {
          fs.mkdirSync(tmp, { mode: 0o700 });
          fs.writeFileSync(path.join(tmp, sentinel), 'replacement');
        }
      }

      assert.deepEqual(await runtime.release(), { protocolEnded: true, processExited: true, ...clean });
      assert.equal(runtime.state, 'CLOSED');
      assert.equal(fs.readFileSync(path.join(original, sentinel), 'utf8'), 'keep');
      if (change === 'symlink') assert.equal(fs.lstatSync(tmp).isSymbolicLink(), true);
      if (change === 'inode') assert.equal(fs.readFileSync(path.join(tmp, sentinel), 'utf8'), 'replacement');
      if (change === 'mode') assert.equal(fs.statSync(tmp).mode & 0o7777, 0o750);
      const audit = fs.readFileSync(paths.auditLogPath, 'utf8');
      const events = audit.trim().split('\n').map((line) => JSON.parse(line));
      const failures = events.filter(({ event }) => event === 'tmp_cleanup_failed');
      assert.equal(failures.length, 1);
      assert.deepEqual(failures[0], {
        ts: failures[0].ts, event: 'tmp_cleanup_failed', sessionId: events[0].sessionId, reason: 'cleanup_failed',
      });
      assert.doesNotMatch(audit, /private-original|private-sentinel|run-|directory_identity_changed|directory_not_private/);
    });
  }
});

test('A4: a pre-spawn inspection failure leaves the previous session in charge of its run', async (t) => {
  let inspectionFails = false;
  const { client, paths, launches } = fakeClient(t, 'normal', {}, {
    inspectRuntime: async () => {
      if (inspectionFails) throw new Error('inspection failed');
      return { compatible: true, paths, codexPath: '/fake/codex', cuaRepl: { command: '/fake/node_repl', env: {} } };
    },
  });
  const cleanup = t.mock.method(client, 'cleanupIsolatedTmp');
  const createRuntime = () => new SessionRuntime({ client, auditLog: { record() {} }, observeFn: () => clean });
  const previous = createRuntime();
  const { threadId } = await previous.start();
  const generation = client.generation;
  assert.equal(await client.terminateProcessGroup(), true);
  const tmp = launches[0].env.TMPDIR;
  const sentinel = path.join(tmp, 'previous-session');
  fs.writeFileSync(sentinel, 'keep');
  inspectionFails = true;

  const next = createRuntime();
  await assert.rejects(next.start(), { code: 'RUNTIME_INCOMPATIBLE' });
  assert.equal(next.state, 'CLOSED');
  assert.equal(next.threadId, undefined);
  assert.equal(client.generation, generation);
  assert.equal(client.threadId, threadId);
  assert.deepEqual(fs.readdirSync(path.dirname(tmp)), [path.basename(tmp)]);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  await next.release();
  assert.equal(launches.length, 1);
  assert.equal(cleanup.mock.callCount(), 0);
  assert.equal((await previous.release()).processExited, true);
  assert.equal(fs.existsSync(tmp), false);
});

test('A6: an I/O failure during cleanup is audited once and release still closes', async (t) => {
  const { client, runtime, launches, events } = fixture(t);
  const cleanup = t.mock.method(client, 'cleanupIsolatedTmp');
  await runtime.start();
  const tmp = launches[0].env.TMPDIR;
  for (const file of ['first', 'second']) fs.writeFileSync(path.join(tmp, file), 'test');
  const unlinkSync = fs.unlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.dirname(file) === tmp && ++attempts === 2) {
      throw Object.assign(new Error(`private I/O detail: ${file}`), { code: 'EIO' });
    }
    return unlinkSync(file);
  });

  const release = runtime.release();
  assert.equal(runtime.release(), release);
  assert.deepEqual(await release, { protocolEnded: true, processExited: true, ...clean });
  assert.equal(runtime.state, 'CLOSED');
  assert.equal(runtime.release(), release);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.deepEqual(client.cleanupIsolatedTmp(client.generation), { cleaned: false, reason: 'not_eligible' });
  assert.equal(attempts, 2);
  assert.equal(fs.readdirSync(tmp).length, 1);
  assert.deepEqual(events.filter(({ event }) => event === 'tmp_cleanup_failed'), [
    { event: 'tmp_cleanup_failed', sessionId: events[0].sessionId, reason: 'cleanup_failed' },
  ]);
});

test('policy blocks before dispatch even when the service would skip elicitation', async (t) => {
  const { runtime, frames } = fixture(t);
  await runtime.start();
  await assert.rejects(runtime.execute({ ...write, appId: 'com.other.app' }), { code: 'POLICY_DENIED' });
  await assert.rejects(runtime.execute({ ...write, isWrite: false }), { code: 'INVALID_PARAMS' });
  assert.equal(frames.some((f) => f.params?.tool === 'js'), false);
  assert.equal(runtime.state, 'READY');
  await runtime.release();
});

test('live policy is checked again during elicitation and cancellation is audited', async (t) => {
  let version = 1;
  const { runtime, events, frames } = fixture(t, 'require_elicitation', { omitTurnId: true }, {
    getPolicySnapshot: () => ({ ...policy, version }),
  });
  await runtime.start();
  await runtime.execute(read);
  const call = runtime.execute(write);
  version++;
  await assert.rejects(call, { code: 'APPROVAL_REQUIRED' });
  assert.deepEqual(frames.filter((f) => f.result).map((f) => f.result),
    [{ action: 'accept', content: {} }, { action: 'cancel' }]);
  assert.deepEqual(events.filter((e) => e.event === 'elicitation').map((e) => e.reason), ['allowed', 'policy_version_changed']);
  await runtime.release();
});

test('timed-out writes drain the group, block concurrent work and prevent late descendant writes', async (t) => {
  const config = { lateWriteDelayMs: 480 };
  let duringDrain;
  const { root, runtime, states, frames, signals, launches, client } = fixture(t, 'hang_and_late_write', config, {
    terminateProcessGroup: async () => {
      duringDrain = runtime.state;
      return client.terminateProcessGroup();
    },
  });
  config.lateWritePath = path.join(root, 'late-marker');
  await runtime.start();
  const generation = runtime.runtimeGeneration;
  await assert.rejects(runtime.execute({ ...write, timeoutMs: 80 }), { code: 'OUTCOME_UNKNOWN', retryable: false });
  assert.equal(duringDrain, 'RELEASING');
  assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
  assert.ok(runtime.runtimeGeneration > generation);
  assert.equal(frames.filter((f) => f.params?.tool === 'js').length, 1);
  assert.equal(frames.find((f) => f.params?.tool === 'js').params.arguments.timeout_ms, 80);
  assert.equal(signals[0].pid, -launches[0].child.pid);
  assert.throws(() => process.kill(-launches[0].child.pid, 0), { code: 'ESRCH' });
  await delay(600);
  assert.equal(fs.existsSync(config.lateWritePath), false);
});

test('a read timeout is retryable only after the old group retires', async (t) => {
  const { runtime, states } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  await assert.rejects(runtime.execute({ ...read, timeoutMs: 20 }), { code: 'TIMEOUT', retryable: true });
  assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
  assert.equal((await runtime.release()).processExited, true);
});

test('explicit release cancels a write and immediately closes admission while draining', async (t) => {
  const { runtime } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  const pending = assert.rejects(runtime.execute(write), { code: 'OUTCOME_UNKNOWN' });
  const release = runtime.release();
  assert.equal(runtime.state, 'DRAINING');
  await assert.rejects(runtime.execute(write));
  assert.equal((await release).processExited, true);
  await pending;
});

test('A5: unconfirmed group exit quarantines the runtime and preserves TMPDIR despite protocol success', async (t) => {
  const { client, runtime, launches, events } = fixture(t, 'hang_and_late_write', {}, {
    terminateProcessGroup: async () => {
      await client.terminateProcessGroup();
      return false;
    },
  });
  const cleanup = t.mock.method(client, 'cleanupIsolatedTmp');
  await runtime.start();
  const tmp = launches[0].env.TMPDIR;
  const sentinel = path.join(tmp, 'in-use');
  fs.writeFileSync(sentinel, 'keep');
  await assert.rejects(runtime.execute({ ...write, timeoutMs: 10 }), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(runtime.state, 'QUARANTINED');
  assert.deepEqual(await runtime.release(), { protocolEnded: true, processExited: false, ...clean });
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(cleanup.mock.callCount(), 0);
  assert.equal(events.some(({ event }) => event === 'tmp_cleanup_failed'), false);
  for (const task of [read, write]) await assert.rejects(runtime.execute(task), { code: 'RUNTIME_QUARANTINED' });
  await assert.rejects(runtime.start(), { code: 'RUNTIME_QUARANTINED' });
});

for (const interruption of ['userStoppedSession', 'userIntervened']) {
  test(interruption + ' clears the queue before release with no reconnect', async (t) => {
    const stopped = [];
    const { runtime, launches, states } = fixture(t, 'user_interrupted', { interruption }, {
      onSessionTerminated: (error) => stopped.push([runtime.state, error.code]),
    });
    await runtime.start();
    await assert.rejects(runtime.execute(write), { code: 'USER_INTERRUPTED', retryable: false, clearsQueue: true });
    assert.deepEqual(stopped, [['DRAINING', 'USER_INTERRUPTED']]);
    assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
    await assert.rejects(runtime.execute(write));
    assert.equal(launches.length, 1);
  });
}

test('crash mid-write invalidates generation, returns unknown and never replays', async (t) => {
  const { runtime, frames, launches, states } = fixture(t, 'crash_mid_call');
  await runtime.start();
  const generation = runtime.runtimeGeneration;
  await assert.rejects(runtime.execute(write), { code: 'OUTCOME_UNKNOWN', retryable: false });
  assert.ok(runtime.runtimeGeneration > generation);
  assert.equal(launches.length, 1);
  assert.equal(frames.filter((f) => f.params?.tool === 'js').length, 1);
  assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
  assert.equal((await runtime.release()).protocolEnded, false);
});

test('kernel reset and child recreation each invalidate snapshot generation', async (t) => {
  const { runtime, client, frames } = fixture(t);
  await runtime.start();
  const generation = runtime.runtimeGeneration;
  await runtime.reset();
  assert.ok(runtime.runtimeGeneration > generation);
  assert.equal(frames.at(-1).params.tool, 'js_reset');
  await runtime.release();
  const next = new SessionRuntime({ client, auditLog: { record() {} }, observeFn: () => clean });
  await next.start();
  assert.ok(next.runtimeGeneration > runtime.runtimeGeneration);
  assert.equal(client.generation, 2);
  await next.release();
});

test('degraded audit denies new writes but release still works', async (t) => {
  const { runtime, auditLog, frames } = fixture(t);
  await runtime.start();
  auditLog.degraded = true;
  await assert.rejects(runtime.execute(write), { code: 'AUDIT_UNAVAILABLE' });
  assert.equal(frames.some((f) => f.params?.tool === 'js'), false);
  assert.equal((await runtime.release()).protocolEnded, true);
});

test('read-only observation requires visible alpha and trustworthy menu access', async () => {
  const observe = (data) => observeSkyResiduals({
    platform: 'darwin', execFileImpl: async () => ({ stdout: JSON.stringify(data) }),
  });
  assert.deepEqual(await observeSkyResiduals({ platform: 'linux' }),
    { observation: 'unknown', ownershipVerified: false, reason: 'platform_unsupported' });
  const cursor = { alpha: 0, isOnscreen: true, isSoftwareCursorHeuristic: true };
  const baseline = { softwareCursorCount: 1, windows: [cursor], menu: { axTrusted: false, menuAccessible: false } };
  assert.deepEqual(await observe(baseline), {
    observation: 'unknown', ownershipVerified: false, reason: 'accessibility_unavailable', softwareCursorCount: 0,
  });
  assert.deepEqual(await observe({ ...baseline, windows: [{ ...cursor, alpha: 0.1 }] }), {
    observation: 'residual_detected', ownershipVerified: false, reason: 'software_cursor_visible', softwareCursorCount: 1,
  });
  const trusted = { axTrusted: true, menuAccessible: true, softwareCursorCount: 0, stopItems: [] };
  assert.deepEqual(await observe(trusted), { ...clean, softwareCursorCount: 0 });
  assert.equal((await observe({ ...trusted, menuAccessible: false })).observation, 'unknown');
  assert.equal((await observe({ ...trusted, stopItems: ['private'] })).observation, 'residual_detected');
});

test('an absent menu host stays unknown and never hides a cursor or missing accessibility', async () => {
  const observe = (data) => observeSkyResiduals({
    platform: 'darwin', execFileImpl: async () => ({ stdout: JSON.stringify(data) }),
  });
  const unknown = (reason, extra = {}) => ({ observation: 'unknown', ownershipVerified: false, reason, ...extra });
  const baseline = { axTrusted: true, menuAccessible: false, stopVisible: false, softwareCursorCount: 0 };
  const hostAbsent = { ...baseline, hostRunning: false };
  assert.deepEqual(await observe(hostAbsent), unknown('menu_host_not_running', { softwareCursorCount: 0 }));
  assert.deepEqual(await observe({ menu: hostAbsent, softwareCursorCount: 0 }),
    unknown('menu_host_not_running', { softwareCursorCount: 0 }));
  assert.deepEqual(await observe({ ...hostAbsent, axTrusted: false }),
    unknown('accessibility_unavailable', { softwareCursorCount: 0 }));
  assert.deepEqual(await observe({ ...hostAbsent, softwareCursorCount: undefined }), unknown('windows_unavailable'));
  assert.deepEqual(await observe({ ...hostAbsent, softwareCursorCount: 1 }), {
    observation: 'residual_detected', ownershipVerified: false, reason: 'software_cursor_visible', softwareCursorCount: 1,
  });
  assert.deepEqual(await observe(baseline), unknown('menu_unavailable', { softwareCursorCount: 0 }));
  assert.deepEqual(await observe({ ...baseline, hostRunning: 'false' }),
    unknown('menu_unavailable', { softwareCursorCount: 0 }));
});

test('Swift observation allows 8000ms for cold startup and accepts a custom timeout', async () => {
  const timeouts = [];
  const execFileImpl = async (_file, _args, options) => {
    timeouts.push(options.timeout);
    return { stdout: '{"softwareCursorCount":0}' };
  };
  await observeSkyResiduals({ platform: 'darwin', execFileImpl });
  await observeSkyResiduals({ platform: 'darwin', execFileImpl, timeoutMs: 37 });
  assert.deepEqual(timeouts, [8000, 37]);
});

test('release bounds observation at 9000ms independently of the hook timeout and accepts overrides', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const observeTimeoutMs of [undefined, 42]) {
    const observing = Promise.withResolvers();
    let finished = false;
    const release = executeProtocolRelease({
      timeoutMs: 5, observeTimeoutMs, terminateProcessGroup: () => true,
      observeFn() {
        observing.resolve();
        return new Promise(() => {});
      },
    }).then((result) => { finished = true; return result; });
    await observing.promise;
    t.mock.timers.tick((observeTimeoutMs ?? 9000) - 1);
    await nextTick();
    assert.equal(finished, false);
    t.mock.timers.tick(1);
    await nextTick();
    assert.equal(finished, true);
    assert.equal((await release).reason, 'observation_failed');
  }
});

test('release still terminates and observes after a hung hook, rejecting invalid diagnostic fields', async () => {
  const order = [];
  const summary = await executeProtocolRelease({
    threadId: 't', turnId: 'u', timeoutMs: 20,
    client: { callTool(tool) { order.push(tool); return new Promise(() => {}); } },
    terminateProcessGroup() { order.push('terminate'); return true; },
    observeFn() { order.push('observe'); return { ...clean, reason: 'private invalid reason' }; },
  });
  assert.deepEqual(order, ['turn_ended', 'terminate', 'observe']);
  assert.deepEqual(ReleaseResultSchema.parse(summary), {
    protocolEnded: false, processExited: true, observation: 'unknown', ownershipVerified: false, reason: 'observation_failed',
  });
});

test('native kernel timeout invalidates generation and never makes a write retryable', async (t) => {
  for (const action of [read, write]) {
    const { runtime, launches, frames } = fixture(t, 'hang_and_late_write');
    await runtime.start();
    const generation = runtime.runtimeGeneration;
    const work = runtime.execute(action);
    const response = {
      id: frames.at(-1).id,
      result: { isError: true, content: [{ type: 'text', text: 'js execution timed out; kernel reset, rerun your request' }] },
    };
    launches[0].child.stdout.emit('data', Buffer.from(JSON.stringify(response) + '\n'));
    await assert.rejects(work, { code: action.isWrite ? 'OUTCOME_UNKNOWN' : 'TIMEOUT', retryable: !action.isWrite });
    assert.ok(runtime.runtimeGeneration > generation);
    assert.equal(runtime.state, 'CLOSED');
  }
});

test('a native write failure keeps its diagnostic in the OUTCOME_UNKNOWN audit event', async (t) => {
  const { runtime, launches, frames, events } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  const work = runtime.execute(write);
  const response = {
    id: frames.at(-1).id,
    result: { isError: true, content: [{ type: 'text', text: 'SkyComputerUseError: private failure details' }] },
  };
  launches[0].child.stdout.emit('data', Buffer.from(JSON.stringify(response) + '\n'));
  await assert.rejects(work, {
    code: 'OUTCOME_UNKNOWN', message: 'OUTCOME_UNKNOWN', retryable: false, nativeError: 'SkyComputerUseError',
  });
  const failure = events.find((event) => event.event === 'execution_failed');
  assert.equal(failure.errorCode, 'OUTCOME_UNKNOWN');
  assert.equal(failure.nativeError, 'SkyComputerUseError');
  assert.doesNotMatch(JSON.stringify(events), /private failure details/);
});

test('external cancellation drains an in-flight write without replay', async (t) => {
  const { runtime, states, frames } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  const controller = new AbortController();
  const work = runtime.execute({ ...write, signal: controller.signal });
  controller.abort();
  await assert.rejects(work, { code: 'OUTCOME_UNKNOWN', retryable: false });
  assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
  assert.equal(frames.filter((f) => f.params?.tool === 'js').length, 1);
});

test('a release racing startup prevents READY and retires that child', async (t) => {
  const { client, runtime, states, launches, paths } = fixture(t);
  const startup = assert.rejects(runtime.start(), { code: 'INTERNAL_ERROR' });
  assert.equal((await runtime.release()).processExited, true);
  await startup;
  assert.equal(launches.length, 0);
  assert.equal(client.generation, 0);
  assert.equal(fs.existsSync(path.join(paths.isolatedCodexHome, 'tmp')), false);
  assert.deepEqual(states(), ['STARTING', 'DRAINING', 'RELEASING', 'CLOSED']);
});

for (const hangAt of ['initialize', 'thread/start', 'mcpServerStatus/list']) {
  test('release immediately retires the group stalled at ' + hangAt, { timeout: 3000 }, async (t) => {
    const { runtime, states, launches, signals, stalled } = fixture(t, 'normal', { hangAt });
    const startup = assert.rejects(runtime.start(), { code: 'INTERNAL_ERROR' });
    assert.equal(await stalled, hangAt);
    assert.equal(runtime.state, 'STARTING');
    const group = -launches[0].child.pid;
    const started = performance.now();
    const release = runtime.release();
    assert.equal(runtime.release(), release);
    assert.deepEqual(await release, { protocolEnded: false, processExited: true, ...clean });
    assert.ok(performance.now() - started < 1500);
    await startup;
    assert.deepEqual(signals[0], { pid: group, signal: 'SIGKILL' });
    assert.throws(() => process.kill(group, 0), { code: 'ESRCH' });
    assert.equal(fs.existsSync(launches[0].env.TMPDIR), false);
    assert.deepEqual(states(), ['STARTING', 'DRAINING', 'RELEASING', 'CLOSED']);
  });
}

test('an interrupted handshake quarantines the runtime when exit is unconfirmed', { timeout: 3000 }, async (t) => {
  const { runtime, states, stalled } = fixture(t, 'normal', { hangAt: 'initialize' }, {
    terminateProcessGroup: () => false,
  });
  const startup = assert.rejects(runtime.start(), { code: 'INTERNAL_ERROR' });
  await stalled;
  assert.equal((await runtime.release()).processExited, false);
  await startup;
  assert.deepEqual(states(), ['STARTING', 'DRAINING', 'RELEASING', 'QUARANTINED']);
});

test('an unstarted runtime and a mismatched thread cannot release a different session', async (t) => {
  const { runtime, client, signals } = fixture(t);
  await runtime.start();
  const unstarted = new SessionRuntime({ client, auditLog: { record() {} }, observeFn: () => clean });
  await assert.rejects(unstarted.start(), { code: 'RUNTIME_QUARANTINED' });
  await unstarted.release();
  const summary = await executeProtocolRelease({ client, threadId: 'foreign', turnId: 'other', observeFn: () => clean });
  assert.equal(summary.protocolEnded, false);
  assert.equal(summary.processExited, false);
  assert.equal(signals.length, 0);
  assert.equal((await runtime.execute(read)).isError, false);
  await runtime.release();
});

test('unexpected model requests trip the breaker and record no payload or stderr', async (t) => {
  const { runtime, launches, events } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  const work = runtime.execute(read);
  const child = launches[0].child;
  child.stderr.emit('data', Buffer.from('private'.repeat(3000)));
  child.stdout.emit('data', Buffer.from('{"id":0,"method":"turn/other","params":{"text":"private"}}\n'));
  await assert.rejects(work, { code: 'RUNTIME_INCOMPATIBLE' });
  assert.ok(events.some((event) => event.reason === 'unexpected_model_event'));
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(runtime.state, 'CLOSED');
});

test('a failed audit during elicitation cannot grant permission', async (t) => {
  const { runtime, frames } = fixture(t, 'require_elicitation', {}, {
    auditLog: { record: (entry) => ({ ok: entry.event !== 'elicitation' }) },
  });
  await runtime.start();
  await assert.rejects(runtime.execute(write), { code: 'APPROVAL_REQUIRED' });
  assert.deepEqual(frames.at(-1).result, { action: 'cancel' });
  await assert.rejects(runtime.execute(write), { code: 'AUDIT_UNAVAILABLE' });
  assert.equal((await runtime.release()).protocolEnded, true);
});

test('structured user intervention takes priority over a timeout message', async (t) => {
  const stopped = [];
  const { runtime, launches, frames } = fixture(t, 'hang_and_late_write', {}, {
    onSessionTerminated: (error) => stopped.push(error.code),
  });
  await runtime.start();
  const work = runtime.execute(write);
  const response = {
    id: frames.at(-1).id, error: { code: -32000, message: 'timeout', data: { code: 'USER_INTERVENED' } },
  };
  launches[0].child.stdout.emit('data', Buffer.from(JSON.stringify(response) + '\n'));
  await assert.rejects(work, { code: 'USER_INTERRUPTED', retryable: false, clearsQueue: true });
  assert.deepEqual(stopped, ['USER_INTERRUPTED']);
  assert.equal(runtime.state, 'CLOSED');
});

test('idle EOF retires the current generation without another execute', async (t) => {
  const { runtime, launches, states } = fixture(t);
  await runtime.start();
  const generation = runtime.runtimeGeneration;
  launches[0].child.stdout.emit('end');
  assert.equal(runtime.state, 'DRAINING');
  await runtime.release();
  assert.ok(runtime.runtimeGeneration > generation);
  assert.deepEqual(states().slice(-3), ['DRAINING', 'RELEASING', 'CLOSED']);
});

test('batch metadata is checked and frozen, and validation runs before READY and executed', async (t) => {
  const { runtime, client, events, frames } = fixture(t);
  await runtime.start();
  const args = { ...write, tool: 'batch', requiredTools: ['click'], stepCount: 2, validateResult: (result) => result };
  for (const fields of [{ requiredTools: [] }, { requiredTools: ['batch'] }, { requiredTools: ['sleep'] },
    { requiredTools: undefined }, { validateResult: undefined }, { isWrite: false }, { requiredTools: ['inspect_app'] }, { stepCount: 21 }]) {
    await assert.rejects(runtime.execute({ ...args, ...fields }), { code: 'INVALID_PARAMS' });
  }
  assert.ok(!frames.some((f) => f.params?.tool === 'js'));
  const original = client.callTool.bind(client);
  client.callTool = (name, input, context) => {
    if (name === 'js') {
      assert.ok(Object.isFrozen(context.activeCall.requiredTools));
      assert.deepEqual(context.activeCall.requiredTools, ['click']);
    }
    return original(name, input, context);
  };
  const work = runtime.execute({ ...args, validateResult(result) {
    assert.equal(runtime.state, 'EXECUTING');
    assert.equal(result.isError, false);
    assert.ok(!events.some((event) => event.event === 'executed'));
    return 'validated';
  } });
  args.requiredTools.push('screenshot');
  assert.equal(await work, 'validated');
  assert.equal(runtime.state, 'READY');
  assert.equal(events.at(-1).stepCount, 2);
  await runtime.release();
});

test('B6 a batch native timeout kills the group even without the daemon deadline timer', async (t) => {
  const { runtime, signals, events } = fixture(t, 'hang_and_late_write');
  await runtime.start();
  await assert.rejects(runtime.execute({ ...write, tool: 'batch', requiredTools: ['click'], timeoutMs: 50,
    stepCount: 1, validateResult: () => assert.fail('no response expected') }), { code: 'OUTCOME_UNKNOWN', retryable: false });
  assert.equal(signals[0].signal, 'SIGKILL');
  assert.equal(runtime.state, 'CLOSED');
  assert.ok(!events.some((event) => event.event === 'executed'));
});
