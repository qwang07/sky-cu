import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { classifyToolError, CodexAppServerClient, toml } from '../src/codex/app-server.mjs';
import { validateCuaTools } from '../src/codex/compat.mjs';
import { fakeClient } from './helpers/runtime-fixture.mjs';

test('tool error classification prefers structured codes over allowlisted classes at line start', () => {
  const cases = [
    [{ code: -32000, data: { code: 'SECONDARY' }, message: 'TypeError: timed out' }, 'TIMEOUT', 'rpc-32000'],
    [{ code: 'bad code', data: { code: 'native.transport:failed-1' }, error: { code: 'NESTED' } },
      'INTERNAL_ERROR', 'native.transport:failed-1'],
    [{ code: '原生错误', data: { code: 'A'.repeat(65) }, error: { code: 'NESTED' } }, 'INTERNAL_ERROR', 'NESTED'],
    [{ message: 'private details', content: [{ text: 'SkyComputerUseTransportError: failed' }] },
      'INTERNAL_ERROR', 'SkyComputerUseTransportError'],
    [{ error: { message: 'private details\nTypeError [ERR_INVALID_ARG_TYPE]: failed' } }, 'INTERNAL_ERROR', 'TypeError'],
    [{ code: '1INVALID', message: 'Error: failed' }, 'INTERNAL_ERROR', 'Error'],
    [{ message: 'NativeException: private details' }, 'INTERNAL_ERROR'],
  ];
  for (const [source, code, nativeError] of cases) {
    const error = classifyToolError(source);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.nativeError, nativeError);
    assert.equal(Object.hasOwn(error, 'nativeError'), nativeError !== undefined);
    assert.doesNotMatch(JSON.stringify(error), /nativeError|private details/);
  }
});

test('tool error diagnostics ignore codes and class names embedded in user text', () => {
  for (const message of [
    'Element not found: AXStaticText "Verification code: 482913"',
    'could not type {"text":"promo code: hunter2"}',
    'typing "MyPassw0rdError" failed: SkyComputerUseError',
    'Could not focus window "AcmeLayoffPlanError.docx": SkyComputerUseTransportError',
    '{"code":"native.transport:failed-1"}',
  ]) {
    assert.equal(Object.hasOwn(classifyToolError({ content: [{ text: message }] }), 'nativeError'), false);
  }
});

test('app-server RPC error frames carry a non-enumerable native diagnostic', async (t) => {
  const { client } = fakeClient(t, 'rpc_error');
  await client.start();
  await assert.rejects(client.callTool('js', { code: 'cua.listApps()' }), (error) => {
    assert.equal(error.code, 'APPROVAL_REQUIRED');
    assert.equal(error.nativeError, 'rpc-32000');
    assert.equal(Object.getOwnPropertyDescriptor(error, 'nativeError').enumerable, false);
    assert.doesNotMatch(JSON.stringify(error), /nativeError|rpc-32000/);
    return true;
  });
});

for (const jsonrpc of [false, true]) {
  test('handshake, discovery, JS and isolation with jsonrpc=' + jsonrpc, async (t) => {
    const { client, launches, paths, frames, signals } = fakeClient(t, 'normal', { jsonrpc });
    const { threadId, generation, tools } = await client.start();
    assert.equal(generation, 1);
    assert.equal(client.threadId, threadId);
    assert.deepEqual(frames.map((f) => f.method), ['initialize', 'initialized', 'thread/start', 'mcpServerStatus/list']);
    assert.equal(frames[0].params.clientInfo.version, pkg.version);
    assert.equal(frames[2].params.approvalPolicy.granular.mcp_elicitations, true);
    const { command, args, env, cwd, detached, child } = launches[0];
    assert.equal(command, '/fake/codex');
    assert.equal(detached, true);
    assert.equal(cwd, fs.realpathSync(paths.isolatedWorkDir));
    assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'USER']);
    assert.equal(env.CODEX_HOME, fs.realpathSync(paths.isolatedCodexHome));
    assert.equal(path.dirname(env.TMPDIR), path.join(env.CODEX_HOME, 'tmp'));
    assert.match(path.basename(env.TMPDIR), /^run-[0-9a-f-]{36}$/);
    assert.equal(fs.statSync(env.TMPDIR).mode & 0o7777, 0o700);
    assert.equal(fs.statSync(env.CODEX_HOME).mode & 0o777, 0o700);
    const config = fs.statSync(path.join(env.CODEX_HOME, 'config.toml'));
    assert.equal(config.mode & 0o777, 0o600);
    assert.equal(config.size, 0);
    assert.equal(args.at(-1), 'app-server');
    for (const feature of ['apps', 'plugins', 'hooks', 'memories', 'shell_tool', 'multi_agent']) {
      assert.ok(args.includes('features.' + feature + '=false'));
    }
    for (const option of ['model_provider="direct_disabled"', 'analytics.enabled=false', 'history.persistence="none"',
      'plugins={}', 'thread_unload_delay_secs=0']) assert.ok(args.includes(option));
    assert.match(args.join(' '), /127\.0\.0\.1:9\/v1.*requires_openai_auth = false/);
    const index = args.findIndex((arg) => arg.startsWith('mcp_servers='));
    assert.equal(args[index - 1], '-c');
    const mcp = args[index];
    assert.match(mcp, /^mcp_servers=\{ cua_repl = \{/);
    assert.ok(mcp.includes('enabled_tools = ["js", "js_reset", "turn_ended"]'));
    assert.ok(mcp.includes('startup_timeout_sec = 120'));
    assert.ok(mcp.includes('omit_tools_from = ["code_mode", "deferred"]'));
    assert.ok(mcp.includes('tools = { js = { output_token_limit = 25000 } }'));
    assert.doesNotMatch(mcp, /js_add_node_module_dir|browser/);
    const serverEnv = mcp.match(/\benv = \{ (.*?) \}/)[1];
    assert.ok(serverEnv.includes('CODEX_HOME = ' + JSON.stringify(env.CODEX_HOME)));
    assert.ok(serverEnv.split(', ').includes('HOME = ' + JSON.stringify(env.HOME)));
    assert.ok(serverEnv.includes('CUA_REPL_ENABLED_SURFACES = "computer"'));
    assert.ok(serverEnv.includes('NODE_REPL_UNTRUSTED_ENV_ALLOWLIST = "CUA_REPL_ENABLED_SURFACES"'));
    assert.ok(serverEnv.includes('NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS = "1000"'));
    assert.doesNotMatch(args.join(' '), /never-pass|ambient/);
    const result = await client.callTool('js', { code: 'cua.listApps()' }, { timeoutMs: 420 });
    assert.equal(result.isError, false);
    assert.equal(JSON.parse(result.content.at(-1).text)[0].isRunning, true);
    assert.equal(frames.at(-1).params.arguments.timeout_ms, 420);
    tools.js.inputSchema.properties.timeout_ms.minimum = 0;
    assert.throws(() => validateCuaTools({ data: [{ name: 'cua_repl', tools }] }), { code: 'RUNTIME_INCOMPATIBLE' });
    const notEligible = { cleaned: false, reason: 'not_eligible' };
    assert.deepEqual(client.cleanupIsolatedTmp(generation), notEligible);
    assert.equal(await client.terminateProcessGroup(), true);
    assert.deepEqual(signals[0], { pid: -child.pid, signal: 'SIGTERM' });
    assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
    assert.deepEqual(client.cleanupIsolatedTmp(generation + 1), notEligible);
    assert.equal(fs.existsSync(env.TMPDIR), true);
    assert.deepEqual(client.cleanupIsolatedTmp(generation), { cleaned: true, reason: 'cleaned' });
    assert.equal(fs.existsSync(env.TMPDIR), false);
    assert.deepEqual(client.cleanupIsolatedTmp(generation), notEligible);
  });
}

test('startup clears a previous isolated config and completes the handshake', async (t) => {
  const { client, paths } = fakeClient(t);
  const configPath = path.join(paths.isolatedCodexHome, 'config.toml');
  fs.mkdirSync(paths.isolatedCodexHome, { recursive: true });
  fs.writeFileSync(configPath, 'notify = ["legacy-notify"]\n', { mode: 0o644 });

  const { threadId } = await client.start();

  assert.ok(threadId);
  const stat = fs.statSync(configPath);
  assert.equal(stat.size, 0);
  assert.equal(stat.mode & 0o777, 0o600);
});

test('startup rejects linked isolated configs without changing their targets', async (t) => {
  for (const [name, link] of [['symbolic link', fs.symlinkSync], ['hard link', fs.linkSync]]) {
    await t.test(name, async (t) => {
      const { client, launches, paths, root } = fakeClient(t);
      const configPath = path.join(paths.isolatedCodexHome, 'config.toml');
      const target = path.join(root, 'target.toml');
      const contents = 'notify = ["keep"]\n';
      fs.mkdirSync(paths.isolatedCodexHome, { recursive: true });
      fs.writeFileSync(target, contents, { mode: 0o644 });
      const { mode } = fs.statSync(target);
      link(target, configPath);

      await assert.rejects(client.start(), { code: 'RUNTIME_INCOMPATIBLE' });

      assert.equal(launches.length, 0);
      assert.equal(fs.readFileSync(target, 'utf8'), contents);
      assert.equal(fs.statSync(target).mode, mode);
    });
  }
});

test('handshake uses canonical launch paths under the macOS /tmp alias', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = fs.mkdtempSync('/tmp/sky-cu-alias-');
  const { client, launches, paths, frames } = fakeClient(t);
  t.after(() => fs.rmSync(root, { recursive: true }));
  paths.isolatedCodexHome = path.join(root, 'codex-home');
  paths.isolatedWorkDir = path.join(root, 'work');
  const canonicalRoot = fs.realpathSync(root);
  assert.notEqual(canonicalRoot, root);

  const { threadId } = await client.start();
  assert.ok(threadId);
  const { env, cwd, args } = launches[0];
  const home = path.join(canonicalRoot, 'codex-home');
  const work = path.join(canonicalRoot, 'work');
  assert.equal(env.CODEX_HOME, home);
  assert.equal(path.dirname(env.TMPDIR), path.join(home, 'tmp'));
  assert.match(path.basename(env.TMPDIR), /^run-[0-9a-f-]{36}$/);
  assert.equal(cwd, work);
  assert.equal(frames.find((frame) => frame.method === 'thread/start').params.cwd, work);
  const mcp = args.find((arg) => arg.startsWith('mcp_servers='));
  assert.ok(mcp.includes('CODEX_HOME = ' + JSON.stringify(home)));
  assert.ok(mcp.includes('cwd = ' + JSON.stringify(work)));
});

test('a synchronous spawn failure discards the unbound TMPDIR without creating a generation', async (t) => {
  let tmp;
  let tmpExisted;
  const { client, paths } = fakeClient(t, 'normal', {}, {
    spawnImpl(_command, _args, { env }) {
      tmp = env.TMPDIR;
      tmpExisted = fs.statSync(tmp).isDirectory();
      throw new Error('spawn failed');
    },
  });
  await assert.rejects(client.start(), { code: 'RUNTIME_INCOMPATIBLE' });
  assert.equal(client.generation, 0);
  assert.equal(client.threadId, undefined);
  assert.equal(tmpExisted, true);
  assert.equal(fs.existsSync(tmp), false);
  assert.deepEqual(fs.readdirSync(path.join(paths.isolatedCodexHome, 'tmp')), []);
});

test('TOML skips undefined properties at any depth, escapes strings and preserves nested values', () => {
  assert.equal(toml({
    missing: undefined, 'key.with.dots': [{ omit: undefined, value: [3.5, false, true, 'a"\n\u007f'] }],
  }), '{ "key.with.dots" = [{ value = [3.5, false, true, "a\\"\\n\\u007F"] }] }');
});

test('TOML explicitly rejects null and missing array entries', () => {
  for (const value of [null, { nested: { value: null } }, [null]]) {
    assert.throws(() => toml(value), /TOML cannot represent null/);
  }
  for (const value of [undefined, [1, undefined], Array(1)]) {
    assert.throws(() => toml(value), /TOML cannot represent undefined/);
  }
});

test('request and notification allowlists reject synchronously before spawn', () => {
  const client = new CodexAppServerClient();
  for (const method of ['turn/start', 'model/list', 'rpc/custom', 'initialized', 'mcpServer/tool/call']) {
    assert.throws(() => client.request(method, {}), { code: 'UNSUPPORTED_CAPABILITY' });
  }
  for (const method of ['initialize', 'turn/start', 'model/call', 'other']) {
    assert.throws(() => client.notify(method), { code: 'UNSUPPORTED_CAPABILITY' });
  }
});

for (const modelEvent of ['turn/started', 'item/started']) {
  test('breaker kills the group and rejects all pending calls on ' + modelEvent, async (t) => {
    const { client, launches, signals } = fakeClient(t, 'unexpected_model_event', { modelEvent });
    const faults = [];
    client.on('fault', (event) => faults.push(event));
    await client.start();
    await Promise.all([client.callTool('js', { code: 'private' }), client.request('mcpServerStatus/list', {})]
      .map((p) => assert.rejects(p, { code: 'RUNTIME_INCOMPATIBLE' })));
    assert.equal(client.dirty, true);
    assert.equal(faults[0].reason, 'unexpected_model_event');
    assert.deepEqual(signals[0], { pid: -launches[0].child.pid, signal: 'SIGKILL' });
    assert.equal(await client.terminateProcessGroup(), true);
  });
}

test('startup refuses a foreign CODEX_HOME and oversized frames', async (t) => {
  for (const { client } of [fakeClient(t, 'normal', { codexHome: '/ambient' }),
    fakeClient(t, 'normal', {}, { maxLineBytes: 40 })]) {
    await assert.rejects(client.start(), { code: 'RUNTIME_INCOMPATIBLE' });
    assert.equal(await client.terminateProcessGroup(), true);
  }
});

test('old generation events cannot interfere with the next child', async (t) => {
  const { client, launches, frames } = fakeClient(t);
  await client.start();
  const old = launches[0].child;
  assert.equal(await client.terminateProcessGroup(), true);
  await client.start();
  assert.equal(client.generation, 2);
  const call = client.callTool('js', { code: 'cua.listApps()' });
  const size = frames.length;
  old.emit('exit', 1);
  for (const frame of [{ id: frames.at(-1).id, result: 'old' }, { method: 'turn/start' },
    { method: 'mcpServer/elicitation/request', id: 0 }]) {
    old.stdout.emit('data', Buffer.from(JSON.stringify(frame) + '\n'));
  }
  assert.equal((await call).isError, false);
  assert.equal(frames.length, size);
  assert.equal(client.dirty, false);
});

test('grace expiry escalates to group SIGKILL and requires ESRCH to confirm exit', async (t) => {
  for (const confirmed of [true, false]) {
    const signals = [];
    let forced = false;
    const { client, launches } = fakeClient(t, 'normal', {}, {
      graceMs: 25,
      killImpl(pid, signal) {
        if (signal) signals.push([pid, signal]);
        // Simulate a surviving descendant after the real fake leader has been stopped.
        if (signal === 'SIGTERM') return process.kill(pid, signal);
        if (signal === 'SIGKILL') forced = true;
        if (forced && confirmed) throw Object.assign(new Error(), { code: 'ESRCH' });
        if (!confirmed) throw Object.assign(new Error(), { code: 'EPERM' });
        return true;
      },
    });
    await client.start();
    const group = -launches[0].child.pid;
    assert.equal(await client.terminateProcessGroup(), confirmed);
    assert.deepEqual(signals, [[group, 'SIGTERM'], [group, 'SIGKILL']]);
    if (!confirmed) await assert.rejects(client.start(), { code: 'RUNTIME_QUARANTINED' });
  }
});

test('a fragmented oversized frame is rejected before the newline', async (t) => {
  const { client, launches } = fakeClient(t, 'hang_and_late_write', {}, { maxLineBytes: 4096 });
  await client.start();
  const pending = assert.rejects(client.callTool('js', { code: 'read()' }), { code: 'RUNTIME_INCOMPATIBLE' });
  const { stdout } = launches[0].child;
  stdout.emit('data', Buffer.alloc(4096, 32));
  assert.equal(client.dirty, false);
  stdout.emit('data', Buffer.alloc(1, 32));
  await pending;
  assert.equal(client.dirty, true);
});
