import fs from 'node:fs';
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { inspectCodexRuntime } from './codex/compat.mjs';
import { DaemonClient, daemonSocketPath, isDaemonListening } from './daemon-client.mjs';
import { startDaemon } from './daemon.mjs';
import { runMcp } from './mcp.mjs';
import { resolvePaths, verifySocketPathSafety } from './paths.mjs';
import { observeSkyResiduals } from './platform/macos/observe.mjs';
import { loadPolicy, removePolicyApp, setPolicyApp, showPolicy, writePolicyAtomic } from './policy.mjs';
import { parseDaemonRequest, SkyCuError } from './protocol.mjs';

const help = `Usage: sky-cu <command> [--json]

  mcp                 Run the MCP stdio server
  daemon              Run the local daemon in the foreground
  status              Show daemon status without starting it
  doctor              Check runtime compatibility, residuals and policy
  policy show         Show local app policy
  policy set <bundleId> <deny|read-only|interactive> [--screenshot=true|false] [--force-reset]
  policy remove <bundleId>
  release             Release the current tool connection
  stop                Stop the local daemon
  -h, --help          Show this help
  -v, --version       Show the version`;

function print(value, json) {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, json ? 0 : 2)}\n`);
}

function reportError(cause, json) {
  const error = cause instanceof SkyCuError ? cause : new SkyCuError('INTERNAL_ERROR');
  const { code, retryable, clearsQueue } = error;
  const message = code === 'POLICY_CORRUPT'
    ? 'Policy is corrupt. Repair policy.json or use policy set with --force-reset to replace it.' : code;
  process.stderr.write(`${json ? JSON.stringify({ error: { code, message, retryable, clearsQueue } })
    : `${code}${message === code ? '' : `: ${message}`}`}\n`);
}

async function callDaemon(paths, channel, call, offline) {
  if (!await isDaemonListening(paths, channel)) return offline();
  const client = new DaemonClient({ paths, channel, clientName: 'sky-cu-cli' });
  try {
    return await call(client);
  } finally {
    client.close();
  }
}

function inspectSocketPath(file) {
  try {
    verifySocketPathSafety(file);
    return fs.lstatSync(file, { throwIfNoEntry: false }) ? 'safe' : 'missing';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
}

async function doctor(paths) {
  const codex = inspectCodexRuntime().then(({ compatible, versions }) => ({ compatible, versions }), (error) => {
    if (!(error instanceof SkyCuError)) throw error;
    return { compatible: false, error: { code: error.code, message: error.message } };
  });
  const [codexRuntime, skyResiduals] = await Promise.all([codex, observeSkyResiduals()]);
  const { status, version } = loadPolicy(paths.policyPath);
  const adminPath = daemonSocketPath(paths, 'admin');
  return {
    codexRuntime,
    skyResiduals,
    policy: { status, version, path: paths.policyPath },
    sockets: {
      tool: { path: paths.socketPath, status: inspectSocketPath(paths.socketPath) },
      admin: { path: adminPath, status: inspectSocketPath(adminPath) },
    },
  };
}

function policyRequest(paths, [action, appId, access, ...rest], values) {
  const { screenshot, 'force-reset': forceReset } = values;
  if (!['show', 'set', 'remove'].includes(action) || rest.length
    || (action === 'show' && appId !== undefined) || (action === 'remove' && access !== undefined)
    || (action !== 'set' && (screenshot !== undefined || forceReset))
    || (screenshot !== undefined && !['true', 'false'].includes(screenshot))) {
    throw new SkyCuError('INVALID_PARAMS');
  }
  const params = action === 'show' ? {} : { app_id: appId };
  if (action === 'set') {
    params.access = access;
    if (screenshot !== undefined) params.screenshot = screenshot === 'true';
    if (forceReset) params.force_reset = true;
  }
  const method = `admin.policy.${action}`;
  parseDaemonRequest('admin', { id: 1, method, params });
  return callDaemon(paths, 'admin', (client) => client.callAdmin(method, params), () => {
    const current = showPolicy(loadPolicy(paths.policyPath));
    if (!current && !(action === 'set' && forceReset)) throw new SkyCuError('POLICY_CORRUPT');
    if (action === 'show') return current;
    const rule = { access, ...(params.screenshot !== undefined && { screenshot: params.screenshot }) };
    const next = action === 'set' ? setPolicyApp(current ?? { version: 1, apps: {} }, appId, rule)
      : removePolicyApp(current, appId);
    writePolicyAtomic(paths.policyPath, next);
    return next;
  });
}

async function runDaemon(paths, json) {
  let daemon;
  let interrupted = false;
  function shutdown() {
    interrupted = true;
    daemon?.stop().catch((error) => {
      reportError(error, json);
      process.exitCode = 1;
    });
  }

  // Restrict socket permissions from bind time, including before startDaemon applies chmod.
  process.umask(0o077);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  try {
    daemon = await startDaemon({ paths });
  } catch (error) {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    throw error;
  }
  if (interrupted) await daemon.stop();
}

export async function runCli(args) {
  let json = args.includes('--json');
  try {
    const { values, positionals: [command, ...params] } = parseArgs({
      args, allowPositionals: true, options: {
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' }, screenshot: { type: 'string' },
        'force-reset': { type: 'boolean' },
      },
    });
    json = values.json === true;
    if (command !== 'policy' && (params.length || values.screenshot !== undefined || values['force-reset'])) {
      throw new SkyCuError('INVALID_PARAMS');
    }
    if (command === 'mcp' && (values.help || values.version)) throw new SkyCuError('INVALID_PARAMS');
    if (values.help || (!command && !values.version)) {
      print(json ? { help } : help, json);
      return 0;
    }
    if (values.version) {
      print(json ? { version: pkg.version } : pkg.version, json);
      return 0;
    }

    const paths = resolvePaths();
    let result;
    switch (command) {
      case 'mcp': await runMcp(paths); return 0;
      case 'daemon': await runDaemon(paths, json); return 0;
      case 'status':
        result = await callDaemon(paths, 'admin', async (client) => ({
          running: true, ...await client.callAdmin('admin.status'),
        }), () => {
          const { status, version } = loadPolicy(paths.policyPath);
          return { running: false, policyStatus: status, policyVersion: version,
            paths: { socketPath: paths.socketPath, policyPath: paths.policyPath } };
        });
        break;
      case 'doctor': result = await doctor(paths); break;
      case 'policy': result = await policyRequest(paths, params, values); break;
      case 'release':
        result = await callDaemon(paths, 'tool', (client) => client.callTool('release'),
          () => ({ running: false, released: false }));
        break;
      case 'stop':
        result = await callDaemon(paths, 'admin', async (client) => ({
          ...await client.callAdmin('admin.stop'), wasRunning: true,
        }), () => ({ stopped: true, wasRunning: false }));
        break;
      default: throw new SkyCuError('INVALID_PARAMS');
    }
    print(result, json);
    return 0;
  } catch (error) {
    reportError(error?.code?.startsWith('ERR_PARSE_ARGS') ? new SkyCuError('INVALID_PARAMS') : error, json);
    return 1;
  }
}
