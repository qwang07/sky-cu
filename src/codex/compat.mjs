import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify, isDeepStrictEqual } from 'node:util';
import { resolvePaths } from '../paths.mjs';
import { SkyCuError } from '../protocol.mjs';

export const RUNTIME_COMPAT_MATRIX = Object.freeze({
  codexCli: '>=0.177.0 <1.0.0',
  unifiedComputerUsePlugin: '>=26.1209.0',
  skyService: '>=26.1209.0',
  oaiCua: '0.2.x',
  oaiSky: '0.8.x',
  openaiTeamId: '2DC432GLL2',
  requiredCuaTools: Object.freeze(['js', 'js_reset', 'turn_ended']),
});

const run = promisify(execFile);
const execOptions = { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } };
const officialKeys = [
  'NODE_REPL_NODE_MODULE_DIRS', 'NODE_REPL_NODE_PATH', 'NODE_REPL_TRUSTED_CODE_PATHS',
  'NODE_REPL_TRUSTED_SERVICES', 'SKY_CUA_SERVICE_PATH', 'CODEX_CLI_PATH',
  'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
  'NODE_REPL_JS_BANNER', 'NODE_REPL_LAZY_TRUSTED_WORKER', 'SKY_ENABLE_AUDIO', 'NODE_REPL_ENABLE_AUDIO',
];

function incompatible(reason) {
  throw new SkyCuError('RUNTIME_INCOMPATIBLE', reason);
}

// Apply the same allowlists during discovery and at the process boundary.
export function buildCuaRepl(source, paths, home = os.homedir()) {
  const env = {
    HOME: home, CODEX_HOME: paths.isolatedCodexHome, CUA_REPL_ENABLED_SURFACES: 'computer',
    NODE_REPL_UNTRUSTED_ENV_ALLOWLIST: 'CUA_REPL_ENABLED_SURFACES',
  };
  for (const key of officialKeys) {
    const value = source.env[key];
    if (value !== undefined && typeof value !== 'string') incompatible('plugin_env');
    if (value !== undefined) env[key] = value;
  }
  const args = source.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) incompatible('plugin_args');
  const timeout = source.startup_timeout_sec;
  const server = {
    command: source.command, enabled: true, cwd: paths.isolatedWorkDir, env,
    args: args.filter((arg) => arg !== '--require-browser-access' && !arg.startsWith('--require-browser-access=')),
    enabled_tools: [...RUNTIME_COMPAT_MATRIX.requiredCuaTools],
    startup_timeout_sec: Number.isSafeInteger(timeout) && timeout > 0 ? timeout : 120,
  };
  const omit = source.omit_tools_from;
  if (omit !== undefined) {
    if (!Array.isArray(omit) || omit.some((item) => typeof item !== 'string')) incompatible('omit_tools_from');
    server.omit_tools_from = [...omit];
  }
  const limit = source.tools?.js?.output_token_limit;
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit <= 0) incompatible('output_token_limit');
    server.tools = { js: { output_token_limit: limit } };
  }
  return server;
}

export async function verifyBinarySignature(binaryPath, expectedTeamId, {
  fsImpl = fs, execFileImpl = run, platform = process.platform,
} = {}) {
  try {
    if (platform !== 'darwin' || !path.isAbsolute(binaryPath)) incompatible('binary_path');
    const realPath = fsImpl.realpathSync(binaryPath);
    if (!path.isAbsolute(realPath)) incompatible('binary_path');
    const verified = await execFileImpl('/usr/bin/codesign', ['--verify', '--strict', realPath], execOptions);
    const details = await execFileImpl('/usr/bin/codesign', ['-dv', realPath], execOptions);
    for (const result of [verified, details]) {
      if (result?.error || result?.signal || (result?.status !== undefined && result.status !== 0)) {
        incompatible('binary_signature');
      }
    }
    const { stderr } = details;
    const teams = stderr.split(/\r?\n/).filter((line) => line.startsWith('TeamIdentifier='));
    if (!expectedTeamId || teams.length !== 1 || teams[0] !== 'TeamIdentifier=' + expectedTeamId) {
      incompatible('signing_team');
    }
    return { realPath, teamId: expectedTeamId };
  } catch (error) {
    if (error instanceof SkyCuError) throw error;
    incompatible('binary_signature');
  }
}

const numericTuplePattern = /^(\d+)\.(\d+)\.(\d+)$/;
const semverPrereleasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseNumericTuple(version) {
  if (typeof version !== 'string') return null;
  const match = numericTuplePattern.exec(version);
  if (!match) return null;
  const tuple = match.slice(1).map(Number);
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

function compareTuples(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const versionMatchers = {
  codexCli(version) {
    if (typeof version !== 'string') return false;
    const match = semverPrereleasePattern.exec(version);
    if (!match) return false;
    const tuple = match.slice(1, 4).map(Number);
    if (!tuple.every(Number.isSafeInteger) || tuple[0] !== 0) return false;
    const cmp = compareTuples(tuple, [0, 177, 0]);
    return cmp > 0 || (cmp === 0 && !match[4]);
  },
  unifiedComputerUsePlugin(version) {
    const tuple = parseNumericTuple(version);
    return tuple !== null && compareTuples(tuple, [26, 1209, 0]) >= 0;
  },
  skyService(version) {
    const tuple = parseNumericTuple(version);
    return tuple !== null && compareTuples(tuple, [26, 1209, 0]) >= 0;
  },
  oaiCua(version) {
    const tuple = parseNumericTuple(version);
    return tuple !== null && tuple[0] === 0 && tuple[1] === 2;
  },
  oaiSky(version) {
    const tuple = parseNumericTuple(version);
    return tuple !== null && tuple[0] === 0 && tuple[1] === 8;
  },
};

function checkVersion(key, version) {
  if (!versionMatchers[key]?.(version)) incompatible(key);
  return version;
}

export async function inspectCodexRuntime({
  env = process.env, fsImpl = fs, signal, platform = process.platform,
  execFileImpl = (file, args, options) => run(file, args, { ...options, signal }),
  disableAudio = true, codexPath = '/opt/homebrew/bin/codex',
} = {}) {
  if (platform !== 'darwin') incompatible('platform');
  const home = env.HOME || os.homedir();
  const paths = resolvePaths(env, home, platform);
  const root = path.join(home, '.codex/plugins/cache/openai-bundled/unified-computer-use');
  const readJson = (file) => JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  try {
    const latest = fsImpl.readdirSync(root).filter((name) => parseNumericTuple(name) !== null)
      .sort((a, b) => compareTuples(parseNumericTuple(a), parseNumericTuple(b))).at(-1);
    const versions = { unifiedComputerUsePlugin: checkVersion('unifiedComputerUsePlugin', latest) };
    const pluginPath = path.join(root, latest, '.mcp.json');
    const official = readJson(pluginPath).mcpServers.cua_repl;
    const cuaRepl = buildCuaRepl(official, paths, home);
    const serverEnv = cuaRepl.env;
    if (disableAudio) Object.assign(serverEnv, { SKY_ENABLE_AUDIO: '0', NODE_REPL_ENABLE_AUDIO: '0' });

    const service = serverEnv.SKY_CUA_SERVICE_PATH;
    const binaries = {
      codex: codexPath, bundledCodex: serverEnv.CODEX_CLI_PATH,
      nodeRepl: official.command, node: serverEnv.NODE_REPL_NODE_PATH,
      service, client: path.join(service, 'Contents/SharedSupport/SkyComputerUseClient.app'),
    };
    const signatures = {};
    for (const [key, file] of Object.entries(binaries)) {
      signatures[key] = await verifyBinarySignature(file, RUNTIME_COMPAT_MATRIX.openaiTeamId,
        { fsImpl, execFileImpl, platform });
    }
    // Never execute even --version until the executable has been verified.
    for (const key of ['codex', 'bundledCodex']) {
      const { stdout } = await execFileImpl(signatures[key].realPath, ['--version'], {
        ...execOptions, env: { ...execOptions.env, CODEX_HOME: paths.isolatedCodexHome, HOME: home },
      });
      const version = checkVersion('codexCli', /^codex-cli (\S+)$/.exec(stdout.trim())?.[1]);
      if (key === 'codex') versions.codexCli = version;
      else versions.bundledCodex = version;
    }
    const { stdout } = await execFileImpl('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString',
      'raw', '-o', '-', path.join(signatures.service.realPath, 'Contents/Info.plist')], execOptions);
    versions.skyService = checkVersion('skyService', stdout.trim());
    const modulePath = serverEnv.NODE_REPL_NODE_MODULE_DIRS;
    if (!modulePath || !path.isAbsolute(modulePath) || modulePath.includes(path.delimiter)) incompatible('module_path');
    const modules = fsImpl.realpathSync(modulePath);
    if (!path.isAbsolute(modules) || modules.includes(path.delimiter)) incompatible('module_path');
    serverEnv.NODE_REPL_NODE_MODULE_DIRS = modules;
    for (const [key, name] of [['oaiCua', 'cua'], ['oaiSky', 'sky']]) {
      versions[key] = checkVersion(key, readJson(path.join(modules, '@oai', name, 'package.json')).version);
    }
    Object.assign(serverEnv, {
      CODEX_CLI_PATH: signatures.bundledCodex.realPath, NODE_REPL_NODE_PATH: signatures.node.realPath,
      SKY_CUA_SERVICE_PATH: signatures.service.realPath,
    });
    cuaRepl.command = signatures.nodeRepl.realPath;
    return { compatible: true, versions, signatures, pluginPath, paths, codexPath: signatures.codex.realPath, cuaRepl };
  } catch (error) {
    if (error instanceof SkyCuError) throw error;
    incompatible('runtime_discovery');
  }
}

const nonempty = { type: 'string', minLength: 1 };
const inputs = {
  js: { properties: {
    code: { type: 'string' }, title: { ...nonempty, maxLength: 80 }, timeout_ms: { type: 'integer', minimum: 1 },
  }, required: ['code'] },
  js_reset: { properties: {} },
  turn_ended: {
    properties: { hook_event_name: nonempty, session_id: nonempty, turn_id: nonempty },
    required: ['hook_event_name', 'session_id', 'turn_id'],
  },
};

export function validateCuaTools(status) {
  const server = status?.data?.[0];
  if (status?.data?.length !== 1 || status.nextCursor != null || server?.name !== 'cua_repl'
    || Object.keys(server.tools ?? {}).length !== RUNTIME_COMPAT_MATRIX.requiredCuaTools.length
    || server.tools.turn_ended?.annotations?.idempotentHint !== true) incompatible('tool_discovery');
  for (const name of RUNTIME_COMPAT_MATRIX.requiredCuaTools) {
    const tool = server.tools[name];
    const schema = structuredClone(tool?.inputSchema);
    for (const property of Object.values(schema?.properties ?? {})) {
      if (property && typeof property === 'object') delete property.description;
    }
    if (tool?.name !== name || !isDeepStrictEqual(schema, {
      type: 'object', additionalProperties: false, ...inputs[name],
    })) incompatible('tool_schema');
  }
}
