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
  const context = vm.createContext({ cua: {
    listApps(opts) { assert.equal(opts.emit, false); return state.apps; },
    getApp(id) {
      calls.push(['getApp', id]);
      state.baseline = state.ax;
      return app;
    },
  } });
  const runtime = {
    runtimeGeneration: 9,
    async execute({ code }) {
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
      return { content };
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
  assert.deepEqual(calls, []);
  const index = locator(await run('inspect_app'));
  for (const [key, value] of Object.entries({
    enter: 'Return', escape: 'Escape', backspace: 'BackSpace', tab: 'Tab', 'shift+left': 'shift+Left', up: 'Up',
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
