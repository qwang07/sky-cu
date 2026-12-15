import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./helpers/fake-app-server.mjs', import.meta.url));
const calculator = 'com.apple.calculator';
const defaultCode = 'nodeRepl.write(await cua.computer.get_app_state({ app: "com.apple.calculator" }));';

function launch(t, mode, config = {}, { useArgs = false, includeJsonRpc = false } = {}) {
  const args = useArgs ? [script, '--mode', mode, '--config', JSON.stringify(config)] : [script];
  const env = useArgs ? {} : { FAKE_APP_SERVER_MODE: mode, FAKE_APP_SERVER_CONFIG: JSON.stringify(config) };
  if (includeJsonRpc) env.FAKE_INCLUDE_JSONRPC = '1';
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'], env });
  const bus = new EventEmitter();
  const shutdown = new AbortController();
  const messages = [];
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      shutdown.abort();
      resolve({ code, signal });
    });
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    bus.emit('message', message);
  });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async function waitFor(predicate) {
    const alreadyReceived = messages.find(predicate);
    if (alreadyReceived) return alreadyReceived;
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
    for await (const [message] of on(bus, 'message', { signal })) {
      if (predicate(message)) return message;
    }
  }

  function response(id) {
    return waitFor((message) => message.id === id && !message.method);
  }

  return { send, waitFor, response, closed, messages };
}

async function initialize(fake) {
  fake.send({ id: 1, method: 'initialize', params: {
    clientInfo: { name: 'unit-test', version: '1.0.0' }, capabilities: { experimentalApi: true },
  } });
  const init = await fake.response(1);
  assert.equal(init.result.codexHome, '/fake/codex-home');
  assert.equal(init.result.platformFamily, 'unix');
  assert.equal(init.result.platformOs, 'macos');

  fake.send({ method: 'initialized' });
  const approvalPolicy = { granular: { mcp_elicitations: true } };
  fake.send({ id: 2, method: 'thread/start', params: { ephemeral: true, cwd: '/fake/work', approvalPolicy } });
  const start = (await fake.response(2)).result;
  assert.equal(start.thread.ephemeral, true);
  assert.equal(start.model, 'direct-disabled');
  assert.equal(start.modelProvider, 'direct_disabled');
  assert.deepEqual(start.approvalPolicy, approvalPolicy);
  assert.match(start.thread.id, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  await fake.waitFor((message) => message.method === 'mcpServer/startupStatus/updated' && message.params.status === 'ready');
  return start.thread.id;
}

function call(fake, threadId, id, tool = 'js', args = { code: defaultCode, timeout_ms: 1000 }) {
  fake.send({ id, method: 'mcpServer/tool/call', params: { threadId, server: 'cua_repl', tool, arguments: args } });
}

test('normal fake speaks the D0 handshake, discovery, fixture tools and release acknowledgment', async (t) => {
  const listApps = [{ id: calculator, displayName: 'Test Calculator', isRunning: true }];
  const getAppState = { axTree: '0 Window: Test Calculator' };
  const getScreenshot = '/9j/2Q==';
  const fake = launch(t, 'normal', { listApps, getAppState, getScreenshot }, { useArgs: true });
  const threadId = await initialize(fake);
  assert.ok(fake.messages.some(({ method }) => method === 'thread/started'));

  fake.send({ id: 3, method: 'mcpServerStatus/list', params: {} });
  const { data } = (await fake.response(3)).result;
  assert.equal(data[0].name, 'cua_repl');
  assert.deepEqual(Object.keys(data[0].tools).sort(), ['js', 'js_reset', 'turn_ended']);
  for (const tool of Object.values(data[0].tools)) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(data[0].tools.turn_ended.annotations.idempotentHint, true);

  call(fake, threadId, 4, 'js', { code: 'nodeRepl.write(await cua.listApps({ emit: false }));' });
  const list = (await fake.response(4)).result;
  assert.equal(list.isError, false);
  assert.equal(list.content.length, 2);
  assert.match(list.content[0].text, /runtime documentation/);
  assert.deepEqual(JSON.parse(list.content[1].text), listApps);

  call(fake, threadId, 5);
  const state = (await fake.response(5)).result;
  assert.deepEqual(JSON.parse(state.content[0].text), getAppState);
  assert.deepEqual(state._meta['codex/toolSurface'], { app: calculator, kind: 'computerUse' });

  call(fake, threadId, 6, 'js', { code: 'await app.getScreenshot({ emit: false });' });
  const screenshot = (await fake.response(6)).result;
  assert.deepEqual(screenshot.content, [{ type: 'image', mimeType: 'image/jpeg', data: getScreenshot }]);

  call(fake, threadId, 7, 'turn_ended', { hook_event_name: 'turn_ended', session_id: 's1', turn_id: 't1' });
  assert.deepEqual((await fake.response(7)).result, { isError: false, content: [{ type: 'text', text: '{}' }] });
  call(fake, threadId, 8, 'js_reset', {});
  assert.equal((await fake.response(8)).result.content[0].text, 'js kernel reset');
  call(fake, threadId, 9);
  assert.match((await fake.response(9)).result.content[0].text, /runtime documentation/);
  assert.ok(fake.messages.every(({ method }) => !method || !/^(?:turn|item)\//.test(method)));
  assert.ok(fake.messages.every((message) => !Object.hasOwn(message, 'jsonrpc')));
});

test('the fake can include JSON-RPC headers while accepting both inbound formats', async (t) => {
  const fake = launch(t, 'require_elicitation', {}, { includeJsonRpc: true });
  const threadId = await initialize(fake);
  fake.send({ jsonrpc: '2.0', id: 3, method: 'mcpServerStatus/list', params: {} });
  assert.equal((await fake.response(3)).result.data[0].name, 'cua_repl');
  call(fake, threadId, 4);
  const request = await fake.waitFor((message) => message.method === 'mcpServer/elicitation/request');
  fake.send({ jsonrpc: '2.0', id: request.id, result: { action: 'accept', content: {} } });
  assert.equal((await fake.response(4)).result.isError, false);
  fake.send({ jsonrpc: '1.0', id: 5, method: 'mcpServerStatus/list', params: {} });
  assert.equal((await fake.response(null)).error.code, -32600);
  assert.ok(fake.messages.every((message) => message.jsonrpc === '2.0'));
});

test('approval mode sends the real elicitation shape and records a one-time client reply', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-elicitation-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const elicitationReplyPath = path.join(directory, 'reply.jsonl');
  const fake = launch(t, 'require_elicitation', { elicitationReplyPath });
  const threadId = await initialize(fake);
  call(fake, threadId, 4);

  const request = await fake.waitFor((message) => message.method === 'mcpServer/elicitation/request');
  assert.equal(Object.hasOwn(request, 'jsonrpc'), false);
  assert.equal(request.id, 0);
  assert.equal(request.params.threadId, threadId);
  assert.equal(request.params.turnId, null);
  assert.equal(request.params.mode, 'form');
  assert.equal(request.params.serverName, 'cua_repl');
  assert.equal(request.params.environmentId, null);
  assert.equal(request.params._meta.codex_approval_kind, 'mcp_tool_call');
  assert.deepEqual(request.params._meta.tool_params, { app: calculator });
  assert.equal(request.params._meta.tool_name, 'get_app_state');
  assert.deepEqual(request.params.requestedSchema, { type: 'object', properties: {} });
  assert.equal(fake.messages.some((message) => message.id === 4), false);

  const result = { action: 'accept', content: {} };
  fake.send({ id: request.id, result });
  assert.equal((await fake.response(4)).result.isError, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(elicitationReplyPath, 'utf8')), { id: request.id, result });
  call(fake, threadId, 5);
  const next = await fake.waitFor((message) => message.method === request.method && message.id !== request.id);
  fake.send({ id: next.id, result: { action: 'cancel' } });
  assert.equal((await fake.response(5)).result.isError, true);
});

test('approval faults can change the bundle ID, omit turnId and supply an unknown schema', async (t) => {
  const elicitationBundleId = 'com.apple.TextEdit';
  const requestedSchema = { type: 'object', properties: { unexpected: { type: 'string' } } };
  const fake = launch(t, 'require_elicitation', { elicitationBundleId, omitTurnId: true, requestedSchema });
  const threadId = await initialize(fake);
  call(fake, threadId, 3);
  const request = await fake.waitFor((message) => message.method === 'mcpServer/elicitation/request');
  assert.equal(Object.hasOwn(request.params, 'turnId'), false);
  assert.equal(request.params._meta.tool_params.app, elicitationBundleId);
  assert.deepEqual(request.params.requestedSchema, requestedSchema);
  fake.send({ id: request.id, result: { action: 'decline' } });
  assert.match((await fake.response(3)).result.content[0].text, /was not approved/);
});

for (const modelEvent of ['turn/started', 'item/started']) {
  test(`unexpected model mode emits ${modelEvent} for the zero-model circuit breaker`, async (t) => {
    const fake = launch(t, 'unexpected_model_event', { modelEvent });
    const threadId = await initialize(fake);
    call(fake, threadId, 3);
    const event = await fake.waitFor((message) => message.method === modelEvent);
    assert.equal(event.params.threadId, threadId);
    const response = await fake.response(3);
    assert.ok(fake.messages.indexOf(event) < fake.messages.indexOf(response));
  });
}

for (const interruption of ['userStoppedSession', 'userIntervened']) {
  test(`interruption mode returns a CUA tool error for ${interruption}`, async (t) => {
    const fake = launch(t, 'user_interrupted', { interruption });
    const threadId = await initialize(fake);
    call(fake, threadId, 3);
    const { result, error } = await fake.response(3);
    assert.equal(error, undefined);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, interruption === 'userIntervened' ? /userIntervened/ : /explicitly stopped by the user/);
  });
}

test('late write mode produces a marker independently of the hanging request', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-late-write-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const lateWritePath = path.join(directory, 'marker');
  const fake = launch(t, 'hang_and_late_write', { lateWritePath, lateWriteDelayMs: 200 });
  const threadId = await initialize(fake);
  const dispatchedAt = performance.now();
  call(fake, threadId, 3);
  let marker = '';
  while (!marker && performance.now() - dispatchedAt < 5000) {
    await delay(20);
    if (fs.existsSync(lateWritePath)) marker = fs.readFileSync(lateWritePath, 'utf8');
  }
  assert.equal(marker, 'LATE_WRITE\n');
  assert.ok(performance.now() - dispatchedAt >= 200);
  assert.equal(fake.messages.some((message) => message.id === 3), false);
});

test('crash mode exits the subprocess mid-call without a response', async (t) => {
  const fake = launch(t, 'crash_mid_call');
  const threadId = await initialize(fake);
  call(fake, threadId, 3);
  assert.deepEqual(await fake.closed, { code: 1, signal: null });
  assert.equal(fake.messages.some((message) => message.id === 3), false);
});
