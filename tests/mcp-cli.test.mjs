import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Duplex, PassThrough } from 'node:stream';
import { before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JSONRPCMessageSchema, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { DaemonClient, readLines } from '../src/daemon-client.mjs';
import { startDaemon } from '../src/daemon.mjs';
import { runMcp } from '../src/mcp.mjs';
import { resolvePaths } from '../src/paths.mjs';
import { writePolicyAtomic } from '../src/policy.mjs';
import { ReleaseResultSchema } from '../src/protocol.mjs';
import { SessionRuntime } from '../src/session/runtime.mjs';
import { fakeClient } from './helpers/runtime-fixture.mjs';

const exec = promisify(execFile);
const bundle = fileURLToPath(new URL('../dist/sky-cu.mjs', import.meta.url));
const build = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));
const binDir = path.dirname(process.execPath);
const app_id = 'com.apple.calculator';
const target = { app_id };
const wait = {
  ...target, match: { kind: 'text_contains', pattern: 'absent from the fixture' },
  timeout_ms: 15000, interval_ms: 2000,
};
const toolNames = [
  'list_apps', 'inspect_app', 'screenshot', 'click', 'type_text', 'press_key', 'scroll', 'batch', 'wait_for', 'release', 'status',
];

before(() => execFileSync(process.execPath, [build], { timeout: 15000 }));

function context(root) {
  const env = { SKY_CU_HOME: root, HOME: root, PATH: `${binDir}:/usr/bin:/bin` };
  return { root, env, paths: resolvePaths(env) };
}

function temporaryContext(t) {
  const root = fs.mkdtempSync('/tmp/sky-cu-d4-');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return context(root);
}

async function cli(env, ...args) {
  const { stdout, stderr } = await exec(process.execPath, [bundle, ...args], { env, timeout: 12000 });
  assert.equal(stderr, '');
  return stdout;
}

async function cliJson(env, ...args) {
  return JSON.parse(await cli(env, ...args, '--json'));
}

async function cliError(env, code, ...args) {
  await assert.rejects(exec(process.execPath, [bundle, ...args, '--json'], { env, timeout: 8000 }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(JSON.parse(error.stderr).error.code, code);
    return true;
  });
}

async function until(check) {
  const deadline = performance.now() + 4000;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (performance.now() >= deadline) assert.fail('Condition was not reached');
    await delay(10);
  }
}

function startMcp(t, env) {
  const child = spawn(process.execPath, [bundle, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const messages = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    try { messages.push(JSON.parse(line)); } catch { /* finish checks every raw line */ }
  });
  let nextId = 1;
  const send = (frame) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  function startRequest(method, params) {
    const id = nextId++;
    send({ id, method, params });
    return id;
  }
  async function request(method, params) {
    const id = startRequest(method, params);
    const reply = await until(() => {
      const response = messages.find((entry) => entry?.id === id);
      if (!response && child.exitCode !== null) assert.fail(`MCP exited with code ${child.exitCode}: ${stderr}`);
      return response;
    });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  }
  async function initialize(name = 'Sky Test Client') {
    const result = await request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name, version: '1.0' },
    });
    assert.equal(result.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.deepEqual(result.serverInfo, { name: 'sky-cu', version: '0.2.0' });
    assert.deepEqual(result.capabilities, { tools: {} });
    send({ method: 'notifications/initialized' });
  }
  async function finish(signal) {
    if (signal) child.kill(signal);
    else child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    assert.equal(stderr, '');
    assert.ok(stdout.endsWith('\n'));
    for (const line of stdout.slice(0, -1).split('\n')) {
      assert.ok(JSONRPCMessageSchema.safeParse(JSON.parse(line)).success, 'stdout frame is valid JSON-RPC');
    }
  }
  return { request, initialize, startRequest, send, finish, messages, pid: child.pid };
}

function toolText(result) {
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

async function socketAvailable(t, root) {
  const server = net.createServer();
  try {
    await once(server.listen(path.join(root, 'probe.sock')), 'listening');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('The sandbox disallows Unix socket listeners');
    return false;
  }
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return true;
}

async function fakeDaemon(t) {
  let daemon;
  let client;
  t.after(async () => {
    client?.close();
    await daemon?.stop();
  });
  const fake = fakeClient(t);
  const fixture = context(fake.root);
  if (!await socketAvailable(t, fixture.root)) return;
  const { paths } = fixture;
  writePolicyAtomic(paths.policyPath, { version: 1, apps: { [app_id]: { access: 'interactive' } } });
  const runtimes = [];
  daemon = await startDaemon({ paths, runtimeFactory(options) {
    const runtime = new SessionRuntime({
      ...options, client: fake.client,
      observeFn: () => ({ observation: 'clean', ownershipVerified: false, reason: 'test' }),
    });
    runtimes.push(runtime);
    return runtime;
  } });
  client = new DaemonClient({ paths });
  return { ...fixture, client, runtimes };
}

test('bundled MCP initializes, advertises eleven tools, and rejects bad calls without a socket',
  { timeout: 10000 }, async (t) => {
    const { env, paths } = temporaryContext(t);
    const mcp = startMcp(t, env);
    await mcp.initialize();
    const { tools } = await mcp.request('tools/list');
    assert.deepEqual(tools.map((tool) => tool.name), toolNames);
    for (const { inputSchema, description } of tools) {
      assert.equal(inputSchema.type, 'object');
      assert.equal(inputSchema.additionalProperties, false);
      assert.ok(description.length);
    }
    assert.equal(tools.find(({ name }) => name === 'click').inputSchema.properties.snapshot_id.type, 'string');
    for (const [name, args, code] of [
      ['batch', { ...target, steps: [{ action: 'click', x: 1, y: 2 },
        { action: 'press_key', key: 'shift+Super+q' }] }, 'FORBIDDEN_SHORTCUT'],
      ['batch_js', {}, 'UNSUPPORTED_CAPABILITY'], ['js', {}, 'UNSUPPORTED_CAPABILITY'],
      ['admin.stop', {}, 'UNSUPPORTED_CAPABILITY'], ['click', { ...target, element_index: 1 }, 'INVALID_PARAMS'],
      ['press_key', { ...target, key: 'shift+Super+q' }, 'FORBIDDEN_SHORTCUT'],
    ]) {
      const result = await mcp.request('tools/call', { name, arguments: args });
      assert.equal(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0].text), {
        error: { code, message: code, retryable: false, clearsQueue: false },
      });
    }
    await mcp.finish();
    assert.equal(fs.existsSync(paths.stateDir), false);
  });

test('bundled MCP exits cleanly on SIGTERM with stdin still open', { timeout: 10000 }, async (t) => {
  const { env } = temporaryContext(t);
  const mcp = startMcp(t, env);
  await mcp.initialize();
  await mcp.finish('SIGTERM');
});

test('bundled MCP release without a prior connection does not start a daemon', { timeout: 10000 }, async (t) => {
  let cleanup;
  t.after(async () => { await cleanup?.(); });
  const { env, paths } = temporaryContext(t);
  cleanup = async () => {
    if (fs.existsSync(paths.socketPath)) await cliJson(env, 'stop');
  };
  const mcp = startMcp(t, env);
  await mcp.initialize();
  const released = toolText(await mcp.request('tools/call', { name: 'release' }));
  assert.deepEqual(ReleaseResultSchema.parse(released), {
    protocolEnded: false, processExited: false, observation: 'unknown',
    ownershipVerified: true, reason: 'not_active_owner',
  });
  assert.equal(fs.existsSync(paths.socketPath), false);
  await mcp.finish();
});

test('bundled CLI handles help, version, offline commands and corrupt policy', { timeout: 20000 }, async (t) => {
  const { env, paths } = temporaryContext(t);
  assert.match(await cli(env, '--help'), /Usage: sky-cu/);
  assert.match(await cli(env, '-h'), /policy set/);
  assert.equal((await cli(env, '--version')).trim(), '0.2.0');
  assert.equal((await exec(bundle, ['-v'], { env, timeout: 8000 })).stdout.trim(), '0.2.0');
  const { policyVersion, ...status } = await cliJson(env, 'status');
  assert.ok(policyVersion > 0);
  assert.deepEqual(status, { running: false, policyStatus: 'missing',
    paths: { socketPath: paths.socketPath, policyPath: paths.policyPath } });
  assert.deepEqual(await cliJson(env, 'release'), { running: false, released: false });
  assert.deepEqual(await cliJson(env, 'stop'), { stopped: true, wasRunning: false });
  assert.deepEqual(await cliJson(env, 'policy', 'show'), { version: 1, apps: {} });
  assert.equal(fs.existsSync(paths.stateDir), false);

  const args = ['policy', 'set', app_id, 'read-only', '--screenshot=true'];
  const expected = { version: 1, apps: { [app_id]: { access: 'read-only', screenshot: true } } };
  assert.deepEqual(await cliJson(env, ...args), expected);
  assert.deepEqual(await cliJson(env, 'policy', 'show'), expected);
  assert.deepEqual(await cliJson(env, 'policy', 'remove', app_id), { version: 1, apps: {} });
  assert.deepEqual(await cliJson(env, 'policy', 'show'), { version: 1, apps: {} });

  fs.writeFileSync(paths.policyPath, 'invalid fixture policy');
  await cliError(env, 'POLICY_CORRUPT', 'policy', 'show');
  await cliError(env, 'POLICY_CORRUPT', 'policy', 'remove', app_id);
  await cliError(env, 'POLICY_CORRUPT', ...args);
  await cliError(env, 'INVALID_PARAMS', ...args.slice(0, -1), '--screenshot=maybe', '--force-reset');
  assert.equal(fs.readFileSync(paths.policyPath, 'utf8'), 'invalid fixture policy');
  assert.deepEqual(await cliJson(env, ...args, '--force-reset'), expected);
  assert.equal(fs.statSync(paths.policyPath).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(paths.runtimeDir), false);
});

test('bundled doctor reports incompatibility and path safety without starting a daemon',
  { timeout: 20000 }, async (t) => {
    const { env, paths } = temporaryContext(t);
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.socketPath, '', { mode: 0o600 });
    const { codexRuntime, skyResiduals, policy, sockets } = await cliJson(env, 'doctor');
    assert.equal(codexRuntime.compatible, false);
    assert.equal(codexRuntime.error.code, 'RUNTIME_INCOMPATIBLE');
    assert.ok(['unknown', 'clean', 'residual_detected'].includes(skyResiduals.observation));
    assert.equal(policy.status, 'missing');
    assert.equal(policy.path, paths.policyPath);
    assert.equal(sockets.tool.status, 'unsafe');
    assert.equal(sockets.admin.status, 'missing');
    assert.deepEqual(fs.readdirSync(paths.runtimeDir), ['daemon.sock']);
  });

test('bundled MCP calls fake Sky over a real Unix socket and returns screenshot bytes only in memory',
  { timeout: 20000 }, async (t) => {
    const fixture = await fakeDaemon(t);
    if (!fixture) return;
    const { env, paths, root, runtimes } = fixture;
    const mcp = startMcp(t, env);
    await mcp.initialize('Sky D4 Integration');
    const call = (name, args) => mcp.request('tools/call', { name, arguments: args });
    const status = toolText(await call('status'));
    assert.equal(status.executorState, 'NEW');
    assert.equal(runtimes.length, 0);
    const denied = await call('type_text', { app_id: 'test.denied.app', text: 'D4-private-fixture-input' });
    assert.equal(denied.isError, true);
    assert.deepEqual(JSON.parse(denied.content[0].text), {
      error: { code: 'POLICY_DENIED', message: 'POLICY_DENIED', retryable: false, clearsQueue: false },
    });
    assert.equal(runtimes.length, 0);
    assert.deepEqual(toolText(await call('list_apps')), [{ id: app_id, displayName: 'Calculator', isRunning: true }]);
    const snapshot = toolText(await call('inspect_app', target));
    assert.ok(snapshot.snapshotId);
    assert.match(snapshot.ax, /Calculator/);

    const filesBefore = fs.readdirSync(root, { recursive: true }).sort();
    const screenshot = await call('screenshot', target);
    assert.ok(!screenshot.isError);
    const [image, metadata] = screenshot.content;
    assert.equal(screenshot.content.length, 2);
    assert.equal(image.type, 'image');
    assert.equal(image.mimeType, 'image/jpeg');
    assert.deepEqual(Buffer.from(image.data, 'base64'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(Buffer.from(image.data, 'base64').toString('base64'), image.data);
    assert.equal(metadata.type, 'text');
    assert.deepEqual(JSON.parse(metadata.text), { appId: app_id, byteLength: 4,
      disclosure: 'sky_runtime_may_write_tmp_jpeg' });
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), filesBefore);
    assert.deepEqual(filesBefore.filter((file) => /\.(jpe?g|png)$/i.test(file)), []);

    const batch = await call('batch', { ...target, steps: [
      { action: 'press_key', key: 'enter' }, { action: 'screenshot' }, { action: 'inspect_app' },
    ] });
    assert.equal(batch.content.length, 2);
    assert.deepEqual(batch.content[0], image);
    assert.doesNotMatch(batch.content[1].text, /dataBase64|\/9j\/2Q==/);
    const batchText = JSON.parse(batch.content[1].text);
    assert.ok(batchText.snapshotId);
    assert.deepEqual(batchText.results[1], { action: 'screenshot', mimeType: 'image/jpeg',
      byteLength: 4, disclosure: 'sky_runtime_may_write_tmp_jpeg' });

    const fresh = toolText(await call('inspect_app', target));
    assert.deepEqual(toolText(await call('click', { ...target, element_index: 1, snapshot_id: fresh.snapshotId })),
      { appId: app_id });
    const released = ReleaseResultSchema.parse(toolText(await call('release')));
    assert.equal(released.processExited, true);
    assert.equal(released.observation, 'clean');
    assert.equal(runtimes[0].state, 'CLOSED');
    const auditText = fs.readFileSync(paths.auditLogPath, 'utf8');
    assert.doesNotMatch(auditText, /D4-private-fixture-input/);
    const audit = auditText.trim().split('\n').map(JSON.parse);
    const executed = audit.find(({ event, tool }) => event === 'executed' && tool === 'inspect_app');
    assert.equal(executed.clientName, 'Sky D4 Integration');
    assert.equal(executed.clientPid, mcp.pid);
    assert.equal(executed.sessionId, status.sessionId);
    await mcp.finish();
  });

test('bundled MCP forwards cancellation and releases its owning session on stdin EOF',
  { timeout: 20000 }, async (t) => {
    const fixture = await fakeDaemon(t);
    if (!fixture) return;
    const { env, paths, runtimes, client } = fixture;
    const mcp = startMcp(t, env);
    await mcp.initialize('invalid\nclient');
    const status = () => client.callTool('status');
    const waiting = () => mcp.startRequest('tools/call', { name: 'wait_for', arguments: wait });
    const requestId = waiting();
    await until(async () => (await status()).queueDepth === 1);
    mcp.send({ method: 'notifications/cancelled', params: { requestId } });
    await until(async () => (await status()).queueDepth === 0);
    assert.equal(mcp.messages.some(({ id }) => id === requestId), false);

    waiting();
    await until(async () => (await status()).queueDepth === 1);
    await mcp.finish();
    await until(() => runtimes[0].state === 'CLOSED');
    assert.equal((await status()).queueDepth, 0);
    const audit = fs.readFileSync(paths.auditLogPath, 'utf8').trim().split('\n').map(JSON.parse);
    const executed = audit.find(({ event, tool }) => event === 'executed' && tool === 'wait_for');
    assert.equal(executed.clientName, 'mcp-client');
    assert.equal(executed.clientPid, mcp.pid);
  });

test('bundled CLI reads online status, revokes queued work and stops idempotently',
  { timeout: 20000 }, async (t) => {
    const fixture = await fakeDaemon(t);
    if (!fixture) return;
    const { env, paths, client, runtimes } = fixture;
    const first = await cliJson(env, 'status');
    assert.equal(first.running, true);
    assert.equal(first.executorState, 'NEW');
    assert.equal(runtimes.length, 0);
    assert.deepEqual(await cliJson(env, 'policy', 'show'), { version: 1, apps: { [app_id]: { access: 'interactive' } } });

    const revoked = assert.rejects(client.callTool('wait_for', wait), { code: 'POLICY_DENIED' });
    await until(async () => (await client.callTool('status')).queueDepth === 1);
    const expected = { version: 1, apps: { [app_id]: { access: 'deny', screenshot: false } } };
    assert.deepEqual(await cliJson(env, 'policy', 'set', app_id, 'deny', '--screenshot=false'), expected);
    assert.equal((await client.callTool('status')).queueDepth, 0);
    await revoked;
    assert.deepEqual(await cliJson(env, 'policy', 'show'), expected);
    assert.deepEqual(await cliJson(env, 'policy', 'remove', app_id), { version: 1, apps: {} });
    assert.deepEqual(await cliJson(env, 'policy', 'show'), { version: 1, apps: {} });

    fs.writeFileSync(paths.policyPath, 'invalid fixture policy');
    await cliError(env, 'POLICY_CORRUPT', 'policy', 'show');
    await cliError(env, 'POLICY_CORRUPT', 'policy', 'set', app_id, 'deny');
    assert.equal(fs.readFileSync(paths.policyPath, 'utf8'), 'invalid fixture policy');
    assert.deepEqual(await cliJson(env, 'policy', 'set', app_id, 'deny', '--screenshot=false', '--force-reset'), expected);
    const released = ReleaseResultSchema.parse(await cliJson(env, 'release'));
    assert.equal(released.reason, 'not_active_owner');
    assert.equal((await client.callTool('status')).activeOwner, true);
    assert.deepEqual(await cliJson(env, 'stop'), { stopped: true, wasRunning: true });
    assert.equal(runtimes[0].state, 'CLOSED');
    assert.deepEqual(await cliJson(env, 'stop'), { stopped: true, wasRunning: false });
  });

test('bundled MCP auto-starts the bundled daemon on first use and status leaves Sky idle',
  { timeout: 20000 }, async (t) => {
    let cleanup;
    t.after(async () => { await cleanup?.(); });
    const { root, env } = temporaryContext(t);
    if (!await socketAvailable(t, root)) return;
    const mcp = startMcp(t, env);
    cleanup = () => cliJson(env, 'stop');
    await mcp.initialize();
    const status = toolText(await mcp.request('tools/call', { name: 'status' }));
    assert.equal(status.executorState, 'NEW');
    await mcp.finish('SIGTERM');
    const online = await cliJson(env, 'status');
    assert.equal(online.running, true);
    assert.equal(online.executorState, 'NEW');
    assert.deepEqual(await cliJson(env, 'stop'), { stopped: true, wasRunning: true });
    cleanup = undefined;
  });

test('bundled MCP reconnects on status after the bundled CLI stops the daemon', { timeout: 20000 }, async (t) => {
  let cleanup;
  t.after(async () => { await cleanup?.(); });
  const { root, env, paths } = temporaryContext(t);
  if (!await socketAvailable(t, root)) return;
  const mcp = startMcp(t, env);
  cleanup = () => cliJson(env, 'stop');
  await mcp.initialize();
  const status = async () => toolText(await mcp.request('tools/call', { name: 'status' }));
  const first = await status();
  assert.ok(first.sessionId);
  assert.deepEqual(await cliJson(env, 'stop'), { stopped: true, wasRunning: true });
  assert.equal(fs.existsSync(paths.socketPath), false);

  const recovered = await status();
  assert.equal(recovered.executorState, 'NEW');
  assert.ok(recovered.sessionId);
  assert.notEqual(recovered.sessionId, first.sessionId);
  assert.equal(fs.statSync(paths.socketPath).isSocket(), true);
  await mcp.finish();
});

test('B11 bundled MCP forwards old daemon UNSUPPORTED_CAPABILITY without splitting or retrying', async (t) => {
  const { env, paths, root } = temporaryContext(t);
  if (!await socketAvailable(t, root)) return;
  fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  const calls = [];
  const legacy = net.createServer((socket) => {
    createInterface({ input: socket }).on('line', (line) => {
      const frame = JSON.parse(line);
      calls.push(frame.params.tool);
      socket.write(JSON.stringify({ id: frame.id, error: { code: 'UNSUPPORTED_CAPABILITY' } }) + '\n');
    });
  });
  await once(legacy.listen(paths.socketPath), 'listening');
  t.after(() => legacy.close());
  fs.chmodSync(paths.socketPath, 0o600);
  const mcp = startMcp(t, env);
  await mcp.initialize();
  const result = await mcp.request('tools/call', { name: 'batch', arguments: { app_id, steps: [
    { action: 'click', x: 0, y: 0 }, { action: 'press_key', key: 'enter' },
  ] } });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).error.code, 'UNSUPPORTED_CAPABILITY');
  await mcp.finish();
  assert.deepEqual(calls, ['batch']);
});

test('B10/B11 MCP emits image bytes once and never retries unsupported batch over in-memory RPC', async (t) => {
  const { paths } = temporaryContext(t);
  fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  const requests = new PassThrough();
  const replies = new PassThrough();
  t.mock.method(net, 'connect', () => Duplex.from({ readable: replies, writable: requests }));
  const calls = [];
  const image = { mimeType: 'image/jpeg', dataBase64: '/9j/2Q==' };
  const metadata = { appId: app_id, results: [{ action: 'click' }, { action: 'screenshot',
    mimeType: image.mimeType, byteLength: 4, disclosure: 'sky_runtime_may_write_tmp_jpeg' }] };
  readLines(requests, 1024, ({ id, params }) => {
    calls.push(params.tool);
    const response = calls.length === 1 ? { result: { ...metadata, image } } : { error: { code: 'UNSUPPORTED_CAPABILITY' } };
    replies.write(JSON.stringify({ id, ...response }) + '\n');
  });
  const [local, transport] = InMemoryTransport.createLinkedPair();
  const server = runMcp(paths, { transport, client: new DaemonClient({ paths }) });
  const client = new Client({ name: 'Test', version: '1' });
  try {
    await client.connect(local);
    const call = () => client.callTool({ name: 'batch', arguments: { app_id, steps: [
      { action: 'click', x: 0, y: 0 }, { action: 'screenshot' },
    ] } });
    assert.deepEqual((await call()).content, [
      { type: 'image', data: image.dataBase64, mimeType: image.mimeType },
      { type: 'text', text: JSON.stringify(metadata) },
    ]);
    const result = await call();
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'UNSUPPORTED_CAPABILITY');
    assert.deepEqual(calls, ['batch', 'batch']);
  } finally {
    await client.close();
    await server;
  }
});
