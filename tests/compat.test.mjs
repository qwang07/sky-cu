import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCodexRuntime, verifyBinarySignature } from '../src/codex/compat.mjs';

const team = '2DC432GLL2';
const pluginEnv = {
  NODE_REPL_NODE_PATH: '/vendor/node', NODE_REPL_NODE_MODULE_DIRS: '/vendor/modules',
  NODE_REPL_TRUSTED_CODE_PATHS: '/vendor/trusted', NODE_REPL_TRUSTED_SERVICES: 'sky',
  SKY_CUA_SERVICE_PATH: '/vendor/Codex Computer Use.app', CODEX_CLI_PATH: '/vendor/codex',
  NODE_REPL_JS_BANNER: 'banner', NODE_REPL_LAZY_TRUSTED_WORKER: '1',
};

function fixture(overrides = {}) {
  const reads = [];
  const commands = [];
  const fsImpl = {
    readdirSync(dir) {
      assert.equal(dir, '/fixture/.codex/plugins/cache/openai-bundled/unified-computer-use');
      return overrides.plugins ?? ['26.1209.9', '.DS_Store', overrides.plugin ?? '26.1209.41427'];
    },
    readFileSync(file) {
      reads.push(file);
      if (file === '/canonical/vendor/modules/@oai/cua/package.json') return JSON.stringify({ version: overrides.cua ?? '0.2.9' });
      if (file === '/canonical/vendor/modules/@oai/sky/package.json') return JSON.stringify({ version: overrides.sky ?? '0.8.5' });
      const expectedPlugin = overrides.expectedPlugin ?? overrides.plugin ?? '26.1209.41427';
      if (overrides.missing || !file.endsWith(`/${expectedPlugin}/.mcp.json`)) throw new Error('unexpected file');
      return JSON.stringify({ mcpServers: { cua_repl: {
        command: '/vendor/node_repl', args: ['--require-browser-access'],
        enabled_tools: ['js', 'js_add_node_module_dir'], startup_timeout_sec: 120,
        omit_tools_from: ['code_mode', 'deferred'],
        tools: { js: { output_token_limit: 25000, extra: 'private' }, extra: {} },
        ...overrides.server,
        env: {
          ...pluginEnv, CODEX_HOME: '/ambient', CUA_REPL_ENABLED_SURFACES: 'browser,computer',
          HOME: '/ambient', NODE_REPL_UNTRUSTED_ENV_ALLOWLIST: 'HOME,WECOM_EXAMPLE',
          NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: '1000',
          BROWSER_USE_ACCESS_PIPE_PATH: '/browser', BROWSER_USE_NEW_OPTION: 'anything',
          SKY_ENABLE_AUDIO: '1', NODE_REPL_ENABLE_AUDIO: '1', WECOM_EXAMPLE: 'private',
          ...overrides.env,
        },
      } } });
    },
    realpathSync: (file) => '/canonical' + file,
  };
  async function execFileImpl(file, args) {
    commands.push([file, ...args]);
    if (args[0] === '--version') {
      const version = file === '/canonical/vendor/codex'
        ? (overrides.bundledCli ?? overrides.cli ?? '0.177.4')
        : (overrides.cli ?? '0.177.4');
      return { stdout: 'codex-cli ' + version + '\n' };
    }
    if (file === '/usr/bin/plutil') return { stdout: overrides.service ?? '26.1209.1002408' };
    if (args[0] === '--verify' && overrides.invalid) throw new Error('signature failed');
    if (args[0] === '--verify' && overrides.nonzero) return { status: 1 };
    return { stderr: 'Identifier=test\nTeamIdentifier=' + (overrides.team ?? team) + '\n' };
  }
  return { env: { HOME: '/fixture', CODEX_HOME: '/ambient' }, platform: 'darwin', fsImpl, execFileImpl, reads, commands };
}

test('D0 versions and canonical signatures yield an isolated computer-only server', async () => {
  const options = fixture();
  const { versions, signatures, cuaRepl, paths, codexPath } = await inspectCodexRuntime(options);
  assert.equal(versions.codexCli, '0.177.4');
  assert.equal(versions.unifiedComputerUsePlugin, '26.1209.41427');
  assert.equal(codexPath, '/canonical/opt/homebrew/bin/codex');
  assert.equal(cuaRepl.env.HOME, options.env.HOME);
  assert.equal(cuaRepl.env.CODEX_HOME, paths.isolatedCodexHome);
  assert.equal(cuaRepl.env.CUA_REPL_ENABLED_SURFACES, 'computer');
  assert.equal(cuaRepl.env.NODE_REPL_UNTRUSTED_ENV_ALLOWLIST, 'CUA_REPL_ENABLED_SURFACES');
  assert.equal(cuaRepl.env.NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS, '1000');
  assert.equal(cuaRepl.env.NODE_REPL_NODE_MODULE_DIRS, '/canonical/vendor/modules');
  assert.deepEqual(options.reads.slice(-2), [
    '/canonical/vendor/modules/@oai/cua/package.json', '/canonical/vendor/modules/@oai/sky/package.json',
  ]);
  assert.deepEqual(cuaRepl.enabled_tools, ['js', 'js_reset', 'turn_ended']);
  assert.equal(cuaRepl.startup_timeout_sec, 120);
  assert.deepEqual(cuaRepl.omit_tools_from, ['code_mode', 'deferred']);
  assert.deepEqual(cuaRepl.tools, { js: { output_token_limit: 25000 } });
  assert.equal(cuaRepl.env.SKY_ENABLE_AUDIO, '0');
  assert.equal(cuaRepl.env.NODE_REPL_ENABLE_AUDIO, '0');
  assert.deepEqual(cuaRepl.args, []);
  assert.doesNotMatch(JSON.stringify(cuaRepl), /BROWSER_USE_|browser|ambient|private/);
  for (const key of Object.keys(pluginEnv)) assert.ok(cuaRepl.env[key]);
  assert.equal(Object.keys(signatures).length, 6);
  for (const { realPath } of Object.values(signatures)) {
    assert.ok(options.commands.some(([, action, flag, path]) => action === '--verify' && flag === '--strict' && path === realPath));
    assert.ok(options.commands.some(([, action, path]) => action === '-dv' && path === realPath));
  }
  assert.match(signatures.client.realPath, /SkyComputerUseClient\.app$/);
  assert.equal((await inspectCodexRuntime({ ...fixture(), disableAudio: false })).cuaRepl.env.SKY_ENABLE_AUDIO, '1');
});

test('only positive integer startup timeouts override 120 and absent optional fields stay absent', async () => {
  for (const timeout of [undefined, null, 0, -1, 1.5, '99', 180]) {
    const { cuaRepl } = await inspectCodexRuntime(fixture({
      server: { startup_timeout_sec: timeout, omit_tools_from: undefined, tools: undefined },
      env: { NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: undefined },
    }));
    assert.equal(cuaRepl.startup_timeout_sec, timeout === 180 ? 180 : 120);
    assert.ok(!Object.hasOwn(cuaRepl, 'omit_tools_from'));
    assert.ok(!Object.hasOwn(cuaRepl, 'tools'));
    assert.ok(!Object.hasOwn(cuaRepl.env, 'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS'));
  }
});

test('malformed tool exclusions and output limits fail closed', async () => {
  for (const server of [{ omit_tools_from: ['deferred', {}] }, { tools: { js: { output_token_limit: -1 } } }]) {
    await assert.rejects(inspectCodexRuntime(fixture({ server })), { code: 'RUNTIME_INCOMPATIBLE' });
  }
});

test('invalid or missing module paths fail before reading either package', async () => {
  for (const dir of [undefined, 'relative', '/one:/two', '/missing', '/alias']) {
    const options = fixture({ env: { NODE_REPL_NODE_MODULE_DIRS: dir } });
    const realpath = options.fsImpl.realpathSync;
    options.fsImpl.realpathSync = (file) => {
      if (file === '/missing') throw Object.assign(new Error(), { code: 'ENOENT' });
      if (file === '/alias') return '/canonical:/second';
      return realpath(file);
    };
    await assert.rejects(inspectCodexRuntime(options), { name: 'SkyCuError', code: 'RUNTIME_INCOMPATIBLE' });
    assert.ok(options.reads.every((file) => !file.endsWith('package.json')));
  }
});

test('newer Codex CLI, prerelease bundled CLI, and CalVer plugin/service versions are accepted', async () => {
  const { versions } = await inspectCodexRuntime(fixture({
    plugins: ['26.1209.41427', '26.1212.41730'],
    expectedPlugin: '26.1212.41730',
    cli: '0.178.0',
    bundledCli: '0.178.0-alpha.5',
    service: '26.1214.1002552',
    sky: '0.8.6',
  }));
  assert.equal(versions.unifiedComputerUsePlugin, '26.1212.41730');
  assert.equal(versions.codexCli, '0.178.0');
  assert.equal(versions.bundledCodex, '0.178.0-alpha.5');
  assert.equal(versions.skyService, '26.1214.1002552');
  assert.equal(versions.oaiSky, '0.8.6');

  const nextYear = await inspectCodexRuntime(fixture({
    plugins: ['26.1212.41730', '27.0105.100'],
    expectedPlugin: '27.0105.100',
    cli: '0.177.0',
    bundledCli: '0.179.0-rc.1',
    service: '27.0105.200',
  }));
  assert.equal(nextYear.versions.unifiedComputerUsePlugin, '27.0105.100');
  assert.equal(nextYear.versions.codexCli, '0.177.0');
  assert.equal(nextYear.versions.bundledCodex, '0.179.0-rc.1');
  assert.equal(nextYear.versions.skyService, '27.0105.200');
});

test('missing plugin, drift, unsupported platform and invalid signatures fail closed', async () => {
  for (const override of [
    { missing: true },
    { plugins: ['26.1208.99999'], expectedPlugin: '26.1208.99999' },
    { plugins: ['25.1212.41730'], expectedPlugin: '25.1212.41730' },
    { cli: '0.176.9' },
    { cli: '0.177.0-alpha.1' },
    { bundledCli: '1.0.0' },
    { bundledCli: '0.178.0-alpha..5' },
    { sky: '0.8.5-beta' },
    { sky: '0.9.0' },
    { cua: '0.3.1' },
    { service: '26.1208.1002408' },
    { service: '26.1214.1002552-beta' },
    { invalid: true },
    { nonzero: true },
    { team: team + 'x' },
  ]) {
    const options = fixture(override);
    await assert.rejects(inspectCodexRuntime(options), { code: 'RUNTIME_INCOMPATIBLE' });
    assert.ok(options.reads.every((file) => !file.includes('config.toml')));
    if (override.invalid || override.team) assert.ok(options.commands.every(([, arg]) => arg !== '--version'));
  }
  await assert.rejects(inspectCodexRuntime({ ...fixture(), platform: 'linux' }), { code: 'RUNTIME_INCOMPATIBLE' });
  await assert.rejects(verifyBinarySignature('relative', team, fixture()), { code: 'RUNTIME_INCOMPATIBLE' });
  await assert.rejects(verifyBinarySignature('/binary', team, fixture({ team: team + '\nTeamIdentifier=other' })),
    { code: 'RUNTIME_INCOMPATIBLE' });
});
