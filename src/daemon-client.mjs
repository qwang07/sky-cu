import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { resolvePaths, verifySocketPathSafety } from './paths.mjs';
import { ErrorCodeSchema, SkyCuError } from './protocol.mjs';

export function daemonSocketPath(paths, channel) {
  return channel === 'admin' ? path.join(paths.runtimeDir, 'admin.sock') : paths.socketPath;
}

export async function isDaemonListening(paths, channel, { signal, timeoutMs = 1000 } = {}) {
  signal?.throwIfAborted();
  const file = daemonSocketPath(paths, channel);
  let socket;
  try {
    verifySocketPathSafety(file);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    socket = net.connect(file);
    socket.setTimeout(timeoutMs, () => socket.destroy(new SkyCuError('TIMEOUT')));
    await once(socket, 'connect', { signal });
    verifySocketPathSafety(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return false;
    throw error;
  } finally {
    socket?.destroy();
  }
}

export class DaemonClient {
  #channel;
  #metadata;
  #path;
  #socket;
  #pending = new Map();
  #nextId = 1;
  #closed = false;
  #buffer = '';

  constructor({ paths = resolvePaths(), channel = 'tool', clientName, clientPid = process.pid } = {}) {
    if (!['admin', 'tool'].includes(channel)) throw new SkyCuError('INVALID_PARAMS');
    this.#channel = channel;
    this.#metadata = { clientName, clientPid };
    this.#path = daemonSocketPath(paths, channel);
  }

  get closed() { return this.#closed; }

  #frame(id, method, params) {
    return JSON.stringify({ id, method, params, ...this.#metadata }) + '\n';
  }

  #connect() {
    if (this.#closed) throw new SkyCuError('INTERNAL_ERROR');
    verifySocketPathSafety(this.#path);
    if (this.#socket) return;
    const socket = this.#socket = net.connect(this.#path);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.#buffer += chunk;
      let end;
      while ((end = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        try {
          const { id, result, error } = JSON.parse(line);
          const request = this.#pending.get(id);
          if (!request) continue;
          if (performance.now() >= request.deadline) request.abort();
          else if (error) {
            const code = ErrorCodeSchema.parse(error.code);
            request.finish(new SkyCuError(code, error.message === 'screenshot_too_large' ? error.message : code));
          } else request.finish(null, result);
        } catch {
          return this.close();
        }
      }
      if (this.#buffer.length > 32 * 1024 * 1024) this.close();
    });
    for (const event of ['error', 'end', 'close']) socket.once(event, () => this.close());
  }

  async #call(channel, method, params, { signal, timeoutMs = 60000 } = {}) {
    if (channel !== this.#channel || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new SkyCuError('INVALID_PARAMS');
    }
    if (signal?.aborted) throw new SkyCuError('TIMEOUT');
    const deadline = performance.now() + timeoutMs;
    const id = this.#nextId++;
    const line = this.#frame(id, method, params);
    this.#connect();
    const uncertain = channel === 'tool' && ['click', 'press_key', 'type_text', 'scroll'].includes(params.tool);
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => {
        if (channel === 'tool' && this.#socket.writable) {
          this.#socket.write(this.#frame(this.#nextId++, 'tool.cancel', { requestId: id }));
        }
        finish(new SkyCuError(uncertain ? 'OUTCOME_UNKNOWN' : 'TIMEOUT'));
      };
      const timer = setTimeout(abort, Math.ceil(deadline - performance.now()));
      this.#pending.set(id, { finish, abort, deadline, uncertain });
      signal?.addEventListener('abort', abort, { once: true });
      this.#socket.write(line);
    });
  }

  callTool(tool, args = {}, options) {
    return this.#call('tool', 'tool.call', { tool, args }, options);
  }

  callAdmin(method, params = {}, options) {
    return this.#call('admin', method, params, options);
  }

  close() {
    this.#closed = true;
    this.#socket?.destroy();
    this.#buffer = '';
    for (const { finish, uncertain } of this.#pending.values()) {
      finish(new SkyCuError(uncertain ? 'OUTCOME_UNKNOWN' : 'INTERNAL_ERROR'));
    }
  }
}
