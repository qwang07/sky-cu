import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pkg from '../../package.json' with { type: 'json' };
import { createIsolatedRunTmpDir, ensurePrivateDir, removeIsolatedRunDir } from '../paths.mjs';
import { SkyCuError } from '../protocol.mjs';
import { buildCuaRepl, inspectCodexRuntime, RUNTIME_COMPAT_MATRIX, validateCuaTools } from './compat.mjs';
import { handleElicitationRequest } from './elicitation.mjs';

const requests = new Set(['initialize', 'thread/start', 'mcpServer/tool/call', 'mcpServerStatus/list']);
const envKeys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL'];
const provider = {
  name: 'Direct dispatch disabled', base_url: 'http://127.0.0.1:9/v1', wire_api: 'responses',
  request_max_retries: 0, stream_max_retries: 0, supports_websockets: false, requires_openai_auth: false,
};

export function toml(value) {
  if (value === null || value === undefined) throw new Error('TOML cannot represent ' + String(value));
  if (Array.isArray(value)) return '[' + Array.from(value, toml).join(', ') + ']';
  if (typeof value === 'object') {
    const fields = Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => {
      const name = /^[A-Za-z0-9_-]+$/.test(key) ? key : toml(key);
      return name + ' = ' + toml(item);
    });
    return '{ ' + fields.join(', ') + ' }';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Expected a finite TOML number');
  return JSON.stringify(value).replaceAll('\u007f', '\\u007F');
}

function launchOptions({ paths, cuaRepl }, env) {
  const { isolatedCodexHome, isolatedWorkDir } = paths;
  for (const dir of [isolatedCodexHome, isolatedWorkDir]) ensurePrivateDir(dir);
  const home = fs.realpathSync(isolatedCodexHome);
  const cwd = fs.realpathSync(isolatedWorkDir);
  const fd = fs.openSync(path.join(home, 'config.toml'),
    fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) {
      throw new SkyCuError('RUNTIME_INCOMPATIBLE', 'isolated_config');
    }
    fs.ftruncateSync(fd, 0);
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  const clean = { CODEX_HOME: home };
  for (const key of envKeys) if (typeof env[key] === 'string') clean[key] = env[key];
  const server = buildCuaRepl(cuaRepl, { ...paths, isolatedCodexHome: home, isolatedWorkDir: cwd }, env.HOME || undefined);
  const config = [
    'model_provider="direct_disabled"', 'model="direct-disabled"', 'model_providers.direct_disabled=' + toml(provider),
    'thread_unload_delay_secs=0', 'analytics.enabled=false', 'history.persistence="none"', 'plugins={}',
    ...['apps', 'plugins', 'hooks', 'memories', 'shell_tool', 'multi_agent'].map((key) => 'features.' + key + '=false'),
    'mcp_servers=' + toml({ cua_repl: server }),
  ];
  const tmpRunDir = createIsolatedRunTmpDir(path.join(home, 'tmp'));
  clean.TMPDIR = tmpRunDir.path;
  return {
    args: [...config.flatMap((item) => ['-c', item]), 'app-server'],
    options: { detached: true, cwd, env: clean, stdio: ['pipe', 'pipe', 'pipe'] },
    tmpRunDir,
  };
}

async function stopGroup(pid, force, graceMs, kill) {
  if (pid === undefined) return true; // spawn failed before a child existed
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  for (const signal of force ? ['SIGKILL'] : ['SIGTERM', 'SIGKILL']) {
    try {
      kill(-pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      if (error.code !== 'EPERM') return false;
    }
    // On macOS a child between EOF and waitpid can still yield EPERM.
    // Only ESRCH proves the entire group is gone, even after the leader exits.
    const deadline = performance.now() + graceMs;
    do {
      await delay(10);
      try {
        kill(-pid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') return true;
        if (error.code !== 'EPERM') return false;
      }
    } while (performance.now() < deadline);
  }
  return false;
}

export function classifyToolError(error) {
  const texts = Array.isArray(error?.content) ? error.content.map((block) => block?.text) : [];
  const marker = [error?.code, error?.message, error?.data?.code, error?.error?.code, error?.error?.message,
    ...texts].filter((value) => typeof value === 'string').join(' ');
  const nativeCode = [error?.code, error?.data?.code, error?.error?.code].find((value) => (
    Number.isFinite(value) || (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(value))
  ));
  let nativeError = typeof nativeCode === 'number' ? `rpc${nativeCode}` : nativeCode;
  if (nativeError === undefined) {
    const messages = [error?.message, error?.error?.message, ...texts].filter((value) => typeof value === 'string');
    const nativeClass = /^(SkyComputerUseError|SkyComputerUseTransportError|TypeError|RangeError|SyntaxError|ReferenceError|AbortError|Error)(?=:| \[)/m;
    nativeError = messages.join('\n').match(nativeClass)?.[1];
  }
  let code = 'INTERNAL_ERROR';
  if (/user_?stopped_?session|user_?intervened|explicitly stopped by the user|user_interrupted/i.test(marker)) {
    code = 'USER_INTERRUPTED';
  } else if (/timed out|timeout/i.test(marker)) {
    code = 'TIMEOUT';
  } else if (/was not approved/i.test(marker)) {
    code = 'APPROVAL_REQUIRED';
  }
  return new SkyCuError(code, undefined, nativeError);
}

export class CodexAppServerClient extends EventEmitter {
  #options;
  #run;
  #starting = false;
  #generation = 0;
  #nextId = 1;

  constructor({
    env = process.env, inspectRuntime = inspectCodexRuntime, spawnImpl = spawn, killImpl = process.kill,
    maxLineBytes = 16 * 1024 * 1024, graceMs = 350, timeoutSlackMs = 250, disableAudio = true,
  } = {}) {
    super();
    if (![maxLineBytes, timeoutSlackMs, graceMs].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new SkyCuError('INVALID_PARAMS');
    }
    this.#options = { env, inspectRuntime, spawnImpl, killImpl, maxLineBytes, graceMs, timeoutSlackMs, disableAudio };
  }

  get generation() { return this.#generation; }
  get busy() { return this.#starting || Boolean(this.#run && !this.#run.exited); }
  get threadId() { return this.#run?.threadId; }
  get dirty() { return this.#run?.dirty ?? false; }

  async start({ signal } = {}) {
    if (this.busy) throw new SkyCuError('RUNTIME_QUARANTINED');
    this.#starting = true;
    let tmpRunDir;
    let run;
    try {
      const { inspectRuntime, spawnImpl, env, disableAudio } = this.#options;
      signal?.throwIfAborted();
      const report = await inspectRuntime({ env, disableAudio, signal });
      signal?.throwIfAborted();
      if (report.compatible !== true) throw new SkyCuError('RUNTIME_INCOMPATIBLE');
      const launch = launchOptions(report, env);
      const { args, options } = launch;
      tmpRunDir = launch.tmpRunDir;
      signal?.throwIfAborted();
      const child = spawnImpl(report.codexPath, args, options);
      run = this.#run = {
        child, generation: this.#generation + 1, pending: new Map(), dirty: false, draining: false,
        tmpRunDir, tmpCleaned: false,
        stderr: Buffer.alloc(0), parts: [], bytes: 0,
      };
      this.#generation = run.generation;
      const disconnect = () => this.#fail(run, 'INTERNAL_ERROR', 'disconnected');
      for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', disconnect);
      child.once('exit', disconnect);
      child.stdout.once('end', disconnect);
      child.stdout.on('data', (chunk) => this.#read(run, chunk));
      child.stderr.on('data', (chunk) => {
        if (run === this.#run && !run.dirty) {
          run.stderr = Buffer.from(Buffer.concat([run.stderr, chunk.subarray(-8192)]).subarray(-8192));
        }
      });
      const init = await this.request('initialize', {
        clientInfo: { name: 'sky-cu', version: pkg.version }, capabilities: { experimentalApi: true },
      }, 15000, { signal });
      if (init?.codexHome !== options.env.CODEX_HOME) throw new SkyCuError('RUNTIME_INCOMPATIBLE');
      this.notify('initialized');
      const start = await this.request('thread/start', {
        ephemeral: true, cwd: options.cwd, approvalPolicy: { granular: {
          mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false,
        } },
      }, 20000, { signal });
      if (start?.thread?.ephemeral !== true || typeof start.thread.id !== 'string' || !start.thread.id
        || start.modelProvider !== 'direct_disabled' || start.model !== 'direct-disabled') {
        throw new SkyCuError('RUNTIME_INCOMPATIBLE');
      }
      run.threadId = start.thread.id;
      const deadline = performance.now() + 15000;
      while (true) {
        const status = await this.request('mcpServerStatus/list', {}, 5000, { signal });
        const waiting = status?.data?.length === 0 || (status?.data?.length === 1
          && status.data[0]?.name === 'cua_repl' && !Object.keys(status.data[0].tools ?? {}).length);
        if (waiting && performance.now() < deadline) {
          await delay(100, undefined, { signal });
          continue;
        }
        validateCuaTools(status);
        if (run.dirty) throw new SkyCuError('RUNTIME_INCOMPATIBLE');
        return { threadId: run.threadId, generation: run.generation, tools: status.data[0].tools };
      }
    } catch (error) {
      if (run) await this.terminateProcessGroup({ force: signal?.aborted });
      else if (tmpRunDir) removeIsolatedRunDir(tmpRunDir);
      if (signal?.aborted) throw new SkyCuError('INTERNAL_ERROR');
      throw error instanceof SkyCuError ? error : new SkyCuError('RUNTIME_INCOMPATIBLE');
    } finally {
      this.#starting = false;
    }
  }

  cleanupIsolatedTmp(expectedGeneration) {
    const run = this.#run;
    if (this.busy || !run || run.generation !== expectedGeneration || run.exited !== true || !run.tmpRunDir || run.tmpCleaned) {
      return { cleaned: false, reason: 'not_eligible' };
    }
    run.tmpCleaned = true;
    try {
      return removeIsolatedRunDir(run.tmpRunDir);
    } catch {
      return { cleaned: false, reason: 'cleanup_failed' };
    }
  }

  #send(run, frame) {
    if (!run || run.dirty || run !== this.#run || !run.child.stdin.writable) throw new SkyCuError('INTERNAL_ERROR');
    run.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  notify(method, params) {
    if (method !== 'initialized') throw new SkyCuError('UNSUPPORTED_CAPABILITY');
    this.#send(this.#run, { method, params });
  }

  callTool(tool, args = {}, { timeoutMs, turnId, ...context } = {}) {
    const threadId = this.threadId;
    const params = { threadId, server: 'cua_repl', tool, arguments: args };
    if (turnId) params._meta = { 'x-codex-turn-metadata': { session_id: threadId, thread_id: threadId, turn_id: turnId } };
    return this.request('mcpServer/tool/call', params, timeoutMs, context);
  }

  request(method, params, timeoutMs = 30000, context = {}) {
    if (!requests.has(method)) throw new SkyCuError('UNSUPPORTED_CAPABILITY');
    const run = this.#run;
    const tool = method === 'mcpServer/tool/call' ? params?.tool : undefined;
    if (method === 'mcpServer/tool/call' && (!run?.threadId || params?.server !== 'cua_repl'
      || !RUNTIME_COMPAT_MATRIX.requiredCuaTools.includes(tool) || params.threadId !== run?.threadId)) {
      throw new SkyCuError('UNSUPPORTED_CAPABILITY');
    }
    if (!run || run.dirty || (run.draining && tool !== 'turn_ended')) throw new SkyCuError('INTERNAL_ERROR');
    if (run.active && tool) throw new SkyCuError('QUEUE_FULL');
    if (tool === 'js') {
      const native = params.arguments?.timeout_ms ?? timeoutMs;
      if (!Number.isSafeInteger(native) || native < 1) throw new SkyCuError('INVALID_PARAMS');
      params = { ...params, arguments: { ...params.arguments, timeout_ms: native } };
      timeoutMs = native + this.#options.timeoutSlackMs;
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new SkyCuError('INVALID_PARAMS');
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const deadline = performance.now() + timeoutMs;
      const { signal } = context;
      const abort = () => {
        if (tool === 'js' || tool === 'js_reset') run.draining = true;
        finish(new SkyCuError(signal?.aborted ? 'INTERNAL_ERROR' : 'TIMEOUT'));
      };
      const timer = setTimeout(abort, timeoutMs);
      function finish(error, result) {
        if (!run.pending.delete(id)) return;
        if (run.active?.id === id) run.active = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      }
      run.pending.set(id, { finish, deadline, abort });
      if (tool === 'js' || tool === 'js_reset') {
        run.active = { id, activeCall: context.activeCall, getPolicySnapshot: context.getPolicySnapshot };
      }
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.#send(run, { id, method, params });
      } catch {
        this.#fail(run, 'INTERNAL_ERROR', 'write_failed');
      }
    });
  }

  #read(run, chunk) {
    if (run !== this.#run || run.dirty) return;
    let start = 0;
    while (start < chunk.length && !run.dirty) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      run.bytes += part.length;
      if (run.bytes > this.#options.maxLineBytes) return this.#fail(run, 'RUNTIME_INCOMPATIBLE', 'frame_too_large');
      run.parts.push(part);
      if (newline < 0) return;
      const line = Buffer.concat(run.parts, run.bytes).toString('utf8');
      run.parts = [];
      run.bytes = 0;
      start = newline + 1;
      if (!line.trim()) continue;
      try {
        this.#receive(run, JSON.parse(line));
      } catch {
        return this.#fail(run, 'RUNTIME_INCOMPATIBLE', 'invalid_frame');
      }
    }
  }

  #receive(run, frame) {
    const { id, method, jsonrpc } = frame;
    if (typeof method === 'string' && /^(turn|item)\//.test(method)) {
      return this.#fail(run, 'RUNTIME_INCOMPATIBLE', 'unexpected_model_event');
    }
    if (jsonrpc !== undefined && jsonrpc !== '2.0') return this.#fail(run, 'RUNTIME_INCOMPATIBLE', 'invalid_version');
    if (method === undefined) {
      const entry = run.pending.get(id);
      if (!entry) return;
      if (performance.now() >= entry.deadline) return entry.abort();
      if (frame.error) return entry.finish(classifyToolError(frame.error));
      if (!Object.hasOwn(frame, 'result')) return this.#fail(run, 'INTERNAL_ERROR', 'invalid_response');
      return entry.finish(null, frame.result);
    }
    if (id === undefined) return;
    let result = { action: 'cancel' };
    if (method === 'mcpServer/elicitation/request') {
      const pending = run.pending.get(run.active?.id);
      if (pending && performance.now() >= pending.deadline) pending.abort();
      const active = run.active;
      result = handleElicitationRequest({
        request: { ...frame, generation: run.generation }, activeCall: active?.activeCall,
        getPolicySnapshot: active?.getPolicySnapshot,
        onAudit: (event) => this.emit('elicitation', event),
      });
    }
    this.#send(run, { id, result });
  }

  #fail(run, code, reason) {
    if (run !== this.#run || run.dirty) return;
    const error = new SkyCuError(code);
    this.terminateProcessGroup({ force: true, error });
    this.emit('fault', { error, reason });
  }

  terminateProcessGroup({ force = false, error = new SkyCuError('INTERNAL_ERROR') } = {}) {
    const run = this.#run;
    if (!run) return Promise.resolve(true);
    if (run.stopping) return run.stopping;
    run.dirty = true;
    for (const entry of run.pending.values()) entry.finish(error);
    run.parts = [];
    const { graceMs, killImpl } = this.#options;
    run.stopping = stopGroup(run.child.pid, force, graceMs, killImpl).then((exited) => {
      run.exited = exited;
      return exited;
    });
    run.child.stdin.end();
    return run.stopping;
  }
}
