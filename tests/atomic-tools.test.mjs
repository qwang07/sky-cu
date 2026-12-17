import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createAtomicTools } from '../src/tools/atomic.mjs';
import { createSnapshots } from '../src/tools/snapshots.mjs';
import { SkyCuError } from '../src/protocol.mjs';
import { SessionRuntime } from '../src/session/runtime.mjs';
import { fakeClient } from './helpers/runtime-fixture.mjs';

const app_id = 'com.apple.calculator';
const other = 'test.other';
const target = { app_id };
const policySnapshot = { status: 'ready', version: 1, apps: {
  [app_id]: { access: 'interactive' }, [other]: { access: 'read-only' },
} };
const stale = { code: 'STALE_SNAPSHOT' };
const locator = ({ snapshotId }) => ({ app_id, element_index: 0, snapshot_id: snapshotId });

// Exercise the actual closed template against an isolated in-memory CUA surface.
// The subprocess fixture independently tests the wire format without running JS.
function fixture(policy = policySnapshot) {
  const calls = [];
  const snapshots = createSnapshots();
  const atomic = createAtomicTools({ snapshots });
  const state = {
    apps: [{ id: app_id, isRunning: true, useCount: 123, lastUsedDate: 'private', displayName: 'Calc' },
      { id: 'test.denied', isRunning: true }, { id: other, isRunning: false }],
    ax: 'Window: Main\n0 Group\n  1 Button Save\n  2 Field\n3 Menu\n  4 save copy',
    image: Buffer.from([255, 216, 255, 192, 0, 7, 8, 1, 144, 2, 88, 255, 217]),
  };
  const app = {};
  for (const name of ['click', 'typeText', 'paste', 'pressKey', 'scroll', 'getAXState', 'getScreenshot']) {
    app[name] = async (...args) => {
      calls.push([name, ...structuredClone(args)]);
      if (name === 'getAXState') {
        const unchanged = state.baseline === state.ax;
        state.baseline = state.ax;
        return !args[0].disableDiffing && unchanged ? 'Empty AX diff' : state.ax;
      }
      if (name === 'getScreenshot') {
        state.baseline = state.ax;
        return state.image;
      }
      if (state.failure) throw state.failure;
    };
  }
  const context = vm.createContext({ setTimeout, cua: {
    listApps(opts) { assert.equal(opts.emit, false); return state.apps; },
    getApp(id) {
      calls.push(['getApp', id]);
      state.baseline = state.ax;
      return app;
    },
  } });
  const runtime = {
    runtimeGeneration: 9,
    async execute({ code, validateResult }) {
      const content = [{ type: 'text', text: 'first call intro' }];
      context.nodeRepl = {
        write(text) { content.push({ type: 'text', text }); },
        emitImage(image) {
          if (typeof image === 'string') return content.push({ type: 'text', text: image });
          const block = { type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') };
          content.push(block);
          if (state.duplicate) content.push(block);
        },
      };
      await vm.runInContext('(async () => { ' + code + ' })()', context);
      return validateResult({ content });
    },
  };
  const run = (tool, args = target) => atomic.execute({ tool, args, runtime, sessionId: 'A', policySnapshot: policy });
  return { state, calls, run, context, snapshots, runtime };
}

test('list_apps exposes only authorized running apps and strips usage statistics', async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run('list_apps', {}), [{ id: app_id, isRunning: true, displayName: 'Calc' }]);
  assert.deepEqual(calls, []);
});

test('inspect_app refreshes AX on binding and after screenshots, then resumes diffs', async () => {
  const { state, calls, run } = fixture();
  assert.equal((await run('inspect_app')).ax, state.ax);
  assert.equal((await run('inspect_app')).ax, 'Empty AX diff');
  await run('screenshot');
  assert.equal((await run('inspect_app')).ax, state.ax);
  assert.equal((await run('inspect_app')).ax, 'Empty AX diff');
  state.apps.at(-1).isRunning = true;
  assert.equal((await run('inspect_app', { app_id: other })).ax, state.ax);
  assert.deepEqual(calls.filter(([op]) => op === 'getAXState').map(([, opts]) => opts.disableDiffing),
    [true, false, true, false, true]);
});

test('inspect_app keeps ancestors, window and matching lines in order and bounds results', async () => {
  const { run, calls } = fixture();
  const result = await run('inspect_app', { app_id, query: 'SaVe', full: true, max_lines: 4 });
  assert.equal(result.ax, 'Window: Main\n0 Group\n  1 Button Save\n3 Menu');
  assert.equal(result.truncated, true);
  assert.equal(result.lineCount, 4);
  assert.equal(result.generation, 9);
  assert.deepEqual(calls.at(-1), ['getAXState', { emit: false, disableDiffing: true }]);
  assert.equal((await run('inspect_app', { app_id, query: 'missing' })).lineCount, 0);
  assert.equal(calls.at(-1)[1].disableDiffing, false);
});

test('no tool calls getApp on a stopped app, even if an unrelated app is running', async () => {
  const { state, run, calls } = fixture();
  state.apps[0].isRunning = false;
  for (const [tool, args] of Object.entries({
    inspect_app: {}, screenshot: {}, click: { x: 0, y: 0 }, type_text: { text: 'Hello' },
    press_key: { key: 'enter' }, scroll: { direction: 'up' },
    wait_for: { match: { kind: 'element_absent', pattern: 'foo' } },
  })) await assert.rejects(run(tool, { app_id, ...args }), { code: 'APP_NOT_RUNNING' });
  assert.deepEqual(calls, []);
});

test('screenshot supports one image or data URL, verifies decoded size and invalidates AX', async () => {
  const { state, run } = fixture();
  const old = locator(await run('inspect_app'));
  const first = run('screenshot');
  await assert.rejects(run('screenshot'), { code: 'QUEUE_FULL' });
  assert.deepEqual(await first, { appId: app_id, mimeType: 'image/jpeg', byteLength: state.image.length,
    dataBase64: state.image.toString('base64'), disclosure: 'sky_runtime_may_write_tmp_jpeg' });
  await assert.rejects(run('click', old), stale);
  state.image = 'data:image/png;base64,AA==';
  assert.equal((await run('screenshot')).byteLength, 1);
  state.image = Buffer.alloc(65536);
  assert.equal((await run('screenshot', { app_id, max_bytes: 65536 })).byteLength, 65536);
  state.image = Buffer.alloc(65537);
  await assert.rejects(run('screenshot', { app_id, max_bytes: 65536 }),
    { code: 'INVALID_PARAMS', message: 'screenshot_too_large' });
  state.duplicate = true;
  await assert.rejects(run('screenshot'), { code: 'INTERNAL_ERROR' });
  state.image = 'data:image/png;base64,!!';
  await assert.rejects(run('screenshot'), { code: 'INTERNAL_ERROR' });
  await assert.rejects(run('screenshot', { app_id, max_bytes: 5242881 }), { code: 'INVALID_PARAMS' });
});

test('fake subprocess screenshot leaves no new files or changed cache contents', async (t) => {
  const { client, root } = fakeClient(t);
  const runtime = new SessionRuntime({ client, getPolicySnapshot: () => policySnapshot,
    auditLog: { record() {} }, observeFn: () => ({}) });
  await runtime.start();
  const files = () => fs.readdirSync(root, { recursive: true }).map((file) => [file, fs.statSync(root + '/' + file).mtimeMs]);
  const before = files();
  const image = await createAtomicTools().execute({ tool: 'screenshot', args: target,
    runtime, sessionId: 'A', policySnapshot });
  assert.equal(image.dataBase64, '/9j/2Q==');
  assert.deepEqual(files(), before);
  await runtime.release();
});

test('click preserves binding, maps options, returns native incremental observation and consumes index', async () => {
  const { state, calls, run } = fixture();
  const index = locator(await run('inspect_app'));
  state.ax = 'native AX diff\n' + 'row\n'.repeat(500);
  const result = await run('click', { ...index, clicks: 2, modifier: 'shift', button: 'right', verify: true });
  assert.equal(result.snapshotId, undefined);
  assert.equal(result.observedDiff.split('\n').length, 400);
  assert.match(result.observedDiff, /^native AX diff/);
  assert.deepEqual(calls.slice(-2), [['click', 0, { mouseButton: 'right', clickCount: 2, key: 'shift' }],
    ['getAXState', { emit: false, disableDiffing: false }]]);
  assert.equal(calls.filter(([op]) => op === 'getApp').length, 1);
  await assert.rejects(run('click', index), stale);
  await run('click', { app_id, x: 1, y: 2 });
  assert.deepEqual(calls.at(-1)[1], [1, 2]);
});

test('type_text treats code as data, focuses first, splits multiline input and redacts verification and errors', async () => {
  const { state, calls, run, context } = fixture();
  const index = locator(await run('inspect_app'));
  const ascii = '");globalThis.injected=1;//';
  const text = ascii + '\r\n中文😊\tend';
  state.ax = 'native diff ' + text;
  const result = await run('type_text', { ...index, text, verify: true });
  assert.equal(context.injected, undefined);
  assert.deepEqual(calls.slice(2, -1), [['click', 0], ['typeText', ascii], ['pressKey', 'Return'],
    ['paste', '中文😊'], ['pressKey', 'Tab'], ['typeText', 'end']]);
  assert.doesNotMatch(JSON.stringify(result), /injected|中文|end/);
  await assert.rejects(run('type_text', { ...index, text }), stale);
  state.failure = new SkyCuError('OUTCOME_UNKNOWN', text);
  await assert.rejects(run('type_text', { app_id, text }), { message: 'OUTCOME_UNKNOWN' });
});

test('type_text verification preserves single-digit AX indexes and redacts longer segments', async () => {
  const { state, run } = fixture();
  await run('inspect_app');
  state.ax = '5 Button\n15 Display';
  const type = (text) => run('type_text', { app_id, text, verify: true });
  assert.equal((await type('5')).observedDiff, state.ax);
  state.ax = '5 Button\n15 Display secret123';
  assert.equal((await type('secret123')).observedDiff, '5 Button\n15 Display [redacted]');
  state.failure = new SkyCuError('OUTCOME_UNKNOWN', '5');
  await assert.rejects(type('5'), { message: 'OUTCOME_UNKNOWN' });
});

test('press_key blocks forbidden shortcuts, translates xdotool names, invalidates and verifies', async () => {
  const { run, calls, state } = fixture();
  await assert.rejects(run('press_key', { app_id, key: 'shift+super+3' }), { code: 'FORBIDDEN_SHORTCUT' });
  await assert.rejects(run('press_key', { app_id, key: 'cmd+q' }), { code: 'FORBIDDEN_SHORTCUT' });
  assert.deepEqual(calls, []);
  const index = locator(await run('inspect_app'));
  for (const [key, value] of Object.entries({
    enter: 'Return', escape: 'Escape', backspace: 'BackSpace', tab: 'Tab', 'shift+left': 'shift+Left', up: 'Up',
    'cmd+a': 'super+a', 'command+shift+a': 'super+shift+a',
  })) {
    state.ax = 'key diff: ' + key;
    const result = await run('press_key', { app_id, key, verify: true });
    assert.equal(result.observedDiff, state.ax);
    assert.deepEqual(calls.at(-2), ['pressKey', value]);
  }
  await assert.rejects(run('click', index), stale);
});

test('scroll uses index or coordinates and invalidates indexes', async () => {
  const { run, calls } = fixture();
  const index = locator(await run('inspect_app'));
  const args = { ...index, direction: 'down' };
  await run('scroll', args);
  assert.deepEqual(calls.at(-1), ['scroll', 0, 'down', 1]);
  await assert.rejects(run('scroll', args), stale);
  await run('scroll', { app_id, direction: 'right', pages: 2, x: 1, y: 4 });
  assert.deepEqual(calls.at(-1), ['scroll', [1, 4], 'right', 2]);
});

test('unlocated scroll targets the root without taking a screenshot when screenshots are denied', async () => {
  const { run, calls } = fixture({ ...policySnapshot, apps: { [app_id]: { access: 'interactive', screenshot: false } } });
  await assert.rejects(run('screenshot'), { code: 'POLICY_DENIED' });
  assert.deepEqual(await run('scroll', { app_id, direction: 'left' }), { appId: app_id });
  assert.equal(calls.filter(([op]) => op === 'getScreenshot').length, 0);
  assert.deepEqual(calls.at(-1), ['scroll', 0, 'left', 1]);
});

test('target switch and generation change invalidate previous indexes', async () => {
  const { state, run, runtime } = fixture();
  state.apps.at(-1).isRunning = true;
  const old = locator(await run('inspect_app'));
  await run('inspect_app', { app_id: other });
  await assert.rejects(run('click', old), stale);
  const next = locator(await run('inspect_app'));
  runtime.runtimeGeneration++;
  await assert.rejects(run('click', next), stale);
});

test('wait_for checks a full tree exactly once per poll with literal matching', async () => {
  const { run, calls } = fixture();
  for (const [kind, pattern, matched] of [
    ['text_contains', 'Main', true], ['element_present', 'Button', true],
    ['element_absent', 'Button', false], ['element_absent', '.*', true],
  ]) {
    const result = await run('wait_for', { app_id, match: { kind, pattern } });
    assert.equal(result.matched, matched);
    assert.equal(Boolean(result.snapshotId), matched);
  }
  const reads = calls.filter(([op]) => op === 'getAXState');
  assert.equal(reads.length, 4);
  assert.ok(reads.every(([, opts]) => opts.disableDiffing));
});

test('arbitrary JS, untyped locators and extra fields never reach the runtime', async () => {
  const { run, calls } = fixture();
  for (const tool of ['js', 'batch_js', 'js_reset']) {
    await assert.rejects(run(tool, { code: 'anything()' }), { code: 'UNSUPPORTED_CAPABILITY' });
  }
  for (const [tool, args] of Object.entries({
    click: { x: '0);evil()', y: 1 }, type_text: { text: 'foo', code: 'evil()' },
    press_key: { key: 'ctrl+evil()' }, scroll: { direction: 'up);evil()' },
  })) await assert.rejects(run(tool, { app_id, ...args }), { code: 'INVALID_PARAMS' });
  assert.deepEqual(calls, []);
});

const clickStep = { action: 'click', x: 1, y: 2 };
const inspectStep = { action: 'inspect_app' };
const shotStep = { action: 'screenshot', max_bytes: 65536 };
const keyStep = { action: 'press_key', key: 'shift+left' };
const batchArgs = (...steps) => ({ app_id, steps });

test('B1/B2 atomic validation refuses the entire batch before runtime entry', async () => {
  const { runtime, run } = fixture();
  let calls = 0;
  runtime.execute = () => { calls++; };
  await assert.rejects(run('batch', batchArgs(clickStep, { ...keyStep, key: 'shift+Super+q' })), { code: 'FORBIDDEN_SHORTCUT' });
  await assert.rejects(run('batch', batchArgs(clickStep, { ...keyStep, key: 'CMD+q' })), { code: 'FORBIDDEN_SHORTCUT' });
  for (const step of [{ ...keyStep, verify: true }, { action: 'scroll', direction: 'left' }, inspectStep, shotStep]) {
    await assert.rejects(run('batch', { snapshot_id: 'snap', ...batchArgs(step, { action: 'click', element_index: 0 }) }),
      { code: 'INVALID_PARAMS' });
  }
  assert.equal(calls, 0);
});

test('B3 missing or foreign REPL binding refuses even a later index before any click or getApp', async () => {
  const { run, context, calls } = fixture();
  for (const tool of ['click', 'batch']) {
    const args = locator(await run('inspect_app'));
    calls.length = 0;
    if (tool === 'click') delete context.__skyCuBinding;
    else context.__skyCuBinding = { id: other };
    await assert.rejects(run(tool, tool === 'click' ? args :
      { ...batchArgs(clickStep, { action: 'click', element_index: 0 }), snapshot_id: args.snapshot_id }),
    { code: 'STALE_SNAPSHOT', zeroWrites: true });
    assert.deepEqual(calls, []);
  }
});

test('one closed invocation reuses static indexes, maps keys and only issues a final full AX snapshot', async () => {
  const { state, calls, run, runtime } = fixture();
  const old = locator(await run('inspect_app'));
  const execute = runtime.execute;
  let dispatches = 0;
  runtime.execute = (options) => { dispatches++; return execute(options); };
  const result = await run('batch', { snapshot_id: old.snapshot_id, ...batchArgs(
    { action: 'click', element_index: 0 }, { action: 'type_text', element_index: 1, text: 'ab\r\n中文' },
    keyStep, { action: 'scroll', direction: 'up' }, shotStep, { ...inspectStep, query: 'Save' },
  ) });
  assert.equal(dispatches, 1);
  assert.deepEqual(calls.slice(2).map((call) => call.slice(0, 2)), [
    ['click', 0], ['click', 1], ['typeText', 'ab'], ['pressKey', 'Return'], ['paste', '中文'],
    ['pressKey', 'shift+Left'], ['scroll', 0], ['getScreenshot', { emit: false }], ['getAXState', { emit: false, disableDiffing: true }],
  ]);
  assert.equal(result.image.dataBase64, state.image.toString('base64'));
  assert.equal(result.results[4].byteLength, state.image.length);
  assert.match(result.results[5].ax, /Button Save/);
  assert.doesNotMatch(result.results[5].ax, /Field/);
  assert.equal(result.generation, 9);
  await assert.rejects(run('click', old), stale);
  await run('click', locator(result));
  const next = locator(await run('inspect_app'));
  assert.equal((await run('batch', batchArgs(inspectStep, keyStep))).snapshotId, undefined);
  await assert.rejects(run('click', next), stale);
  const work = run('batch', batchArgs(shotStep));
  await assert.rejects(run('screenshot'), { code: 'QUEUE_FULL' });
  await work;
  assert.equal((await run('inspect_app')).ax, state.ax);
});

test('sleep checks liveness before further actions and never claims zero writes after a write', async () => {
  for (const wrote of [false, true]) {
    const { state, context, run, calls } = fixture();
    let checks = 0;
    context.cua.listApps = () => ++checks === 1 ? state.apps : [];
    await assert.rejects(run('batch', batchArgs(wrote ? clickStep : inspectStep, { action: 'sleep', ms: 10 }, keyStep)),
      wrote ? { code: 'INTERNAL_ERROR' } : { code: 'APP_NOT_RUNNING', zeroWrites: true });
    assert.equal(context.__skyCuBinding, undefined);
    assert.equal(checks, 2);
    assert.ok(!calls.some(([name]) => name === 'pressKey'));
  }
});

test('B9 redacts every verified diff before clipping but preserves requested AX and hides thrown text', async () => {
  const { run, context, state, calls } = fixture();
  const input = 'secret.*\r\nsecret\t私密';
  const steps = [{ ...keyStep, verify: true }, { action: 'type_text', text: input, verify: true },
    { ...clickStep, verify: true }, { ...keyStep, verify: true }, inspectStep];
  await run('inspect_app');
  let reads = 0;
  context.__skyCuBinding.app.getAXState = () => 'secret.* secret 私密 ' +
    (reads++ === 0 ? 'x'.repeat(15978) : '') + 'secret.* 私密';
  const { results } = await run('batch', batchArgs(...steps));
  for (const { observedDiff } of results.slice(0, 4)) {
    assert.match(observedDiff, /^\[redacted\] \[redacted\] \[redacted\]/);
    assert.doesNotMatch(observedDiff, /secret|私密|\.\*/);
  }
  assert.match(results.at(-1).ax, /secret\.\*/);
  state.failure = new SkyCuError('INTERNAL_ERROR', input);
  calls.length = 0;
  await assert.rejects(run('batch', batchArgs(...steps)), { message: 'INTERNAL_ERROR' });
  assert.deepEqual(calls, [['pressKey', 'shift+Left']]);
});

test('batch text is bounded as serialized UTF-8 including escaping and keeps all steps', async () => {
  const { run, state } = fixture();
  state.ax = '测😀\u0001'.repeat(30000);
  const result = await run('batch', batchArgs(clickStep, inspectStep));
  assert.equal(result.truncated, true);
  assert.equal(result.results[1].truncated, true);
  assert.equal(result.results[1].lineCount, 1);
  assert.ok(result.results[1].ax.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536);
  assert.deepEqual(JSON.parse(JSON.stringify(result)).results.map(({ action }) => action), ['click', 'inspect_app']);
  assert.ok(result.snapshotId);
});

test('B4/B5 partial writes and invalid reports drain once, never replay, never audit success', async (t) => {
  const report = (...results) => JSON.stringify({ ok: true, results });
  for (const [name, config, second = keyStep] of [
    ['approval', { modeByTool: { batch: 'require_elicitation' }, elicitationBundleId: other }],
    ['JSON', { batchText: 'broken' }], ['missing', { batchText: report({ action: 'click' }) }],
    ['order', { batchText: report({ action: 'press_key' }, { action: 'click' }) }],
    ['extra field', { batchText: report({ action: 'click', text: 'private' }, { action: 'press_key' }) }],
    ['missing diff', { batchText: report({ action: 'click' }, { action: 'press_key' }) }, { ...keyStep, verify: true }],
    ['unexpected image', { extraImage: true }], ['oversized image', { imageBytes: 65537 }, shotStep],
    ['bad base64', { getScreenshot: 'broken!' }, shotStep],
    ['unmarked failure', { batchText: '{"error":"APP_NOT_RUNNING"}' }],
    ['forged marker', { batchText: '{"error":"STALE_SNAPSHOT","zeroWrites":true,"extra":1}' }],
  ]) await t.test(name, async (t) => {
    const { root, client, frames } = fakeClient(t, 'normal', config);
    config.stepLog = root + '/steps';
    const events = [];
    const runtime = new SessionRuntime({ client, getPolicySnapshot: () => policySnapshot,
      auditLog: { record(entry) { events.push(entry); } }, observeFn: () => ({}) });
    await runtime.start();
    await assert.rejects(createAtomicTools().execute({ tool: 'batch', args: batchArgs(clickStep, second),
      runtime, sessionId: 'A', policySnapshot }), { code: 'OUTCOME_UNKNOWN', retryable: false });
    assert.equal(fs.readFileSync(config.stepLog, 'utf8').split('\n')[0], 'click');
    if (name === 'approval') {
      assert.equal(fs.readFileSync(config.stepLog, 'utf8'), 'click\n');
      assert.ok(events.some((e) => e.event === 'elicitation' && e.decision === 'cancel'));
    }
    assert.equal(frames.filter((f) => f.params?.tool === 'js').length, 1);
    assert.deepEqual(events.filter((e) => e.event === 'state').map((e) => e.decision),
      ['STARTING', 'READY', 'EXECUTING', 'DRAINING', 'RELEASING', 'CLOSED']);
    assert.equal(events.filter((e) => e.event === 'release').length, 1);
    assert.ok(!events.some((e) => e.event === 'executed'));
    assert.equal(events.find((e) => e.event === 'execution_failed').stepCount, 2);
  });
});

test('only explicit REPL zero-write preflights preserve the original error and a ready runtime', async (t) => {
  for (const error of ['STALE_SNAPSHOT', 'APP_NOT_RUNNING']) {
    const { client } = fakeClient(t, 'normal', { batchText: JSON.stringify({ error, zeroWrites: true }) });
    const runtime = new SessionRuntime({ client, getPolicySnapshot: () => policySnapshot,
      auditLog: { record() {} }, observeFn: () => ({}) });
    await runtime.start();
    await assert.rejects(createAtomicTools().execute({ tool: 'batch', args: batchArgs(clickStep),
      runtime, sessionId: 'A', policySnapshot }), { code: error, zeroWrites: true });
    assert.equal(runtime.state, 'READY');
    await runtime.release();
  }
});
