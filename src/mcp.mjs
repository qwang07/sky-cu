import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { DaemonClient, isDaemonListening } from './daemon-client.mjs';
import { resolvePaths } from './paths.mjs';
import { ClientNameSchema, parseToolArgs, SkyCuError, ToolSchemas } from './protocol.mjs';

const descriptions = {
  list_apps: 'List allowed, running applications only.',
  inspect_app: 'Read the accessibility state of an allowed, running app and return a snapshotId.',
  screenshot: 'Return an image in memory. Screenshot permission is checked independently. Sky may use a temporary JPEG.',
  click: 'Click in an interactive app. An element_index requires its current snapshot_id.',
  type_text: 'Type text in an interactive app. An element_index requires its current snapshot_id.',
  press_key: 'Press keys in an interactive app. Use ctrl, super (aliases cmd and command), alt, or shift, as in super+n. '
    + 'System shortcuts are blocked.',
  scroll: 'Scroll in an interactive app. An element_index requires its current snapshot_id.',
  batch: 'Run 1–20 steps in one app without rollback. Reuse snapshot_id only for static controls. '
    + 'No element_index after verify:true, scroll, inspect_app or screenshot. End with inspect_app for a new snapshot. '
    + 'A screenshot returns a native MCP image block.',
  wait_for: 'Wait for text or an accessibility element in an allowed, running app.',
  release: 'Release only the current session and report the observed desktop state.',
  status: 'Report the current session and executor status without starting the Sky runtime.',
};

const tools = Object.entries(ToolSchemas).map(([name, schema]) => ({
  name,
  description: descriptions[name],
  inputSchema: z.toJSONSchema(schema, { io: 'input' }),
}));

function daemonEntryPath() {
  const self = fileURLToPath(import.meta.url);
  return path.basename(self) === 'mcp.mjs'
    ? fileURLToPath(new URL('../bin/sky-cu.mjs', import.meta.url))
    : self;
}

export async function ensureDaemonRunning(paths, signal) {
  const deadline = performance.now() + 5000;
  if (await isDaemonListening(paths, 'tool', { signal })) return;
  signal?.throwIfAborted();
  const child = spawn(process.execPath, [daemonEntryPath(), 'daemon'], { detached: true, stdio: 'ignore' });
  let spawnFailed = false;
  child.once('error', () => { spawnFailed = true; });
  child.unref();

  // Another MCP process can win the daemon lock and become ready in place of this child.
  while (!spawnFailed && performance.now() < deadline) {
    await delay(50, undefined, { signal });
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining < 1) break;
    if (await isDaemonListening(paths, 'tool', { signal, timeoutMs: Math.min(remaining, 1000) })) return;
  }
  throw new SkyCuError(spawnFailed ? 'INTERNAL_ERROR' : 'TIMEOUT');
}

const jsonText = (value) => ({ type: 'text', text: JSON.stringify(value) });

export async function runMcp(paths = resolvePaths(), { transport = new StdioServerTransport(), client } = {}) {
  const server = new Server({ name: 'sky-cu', version: pkg.version }, { capabilities: { tools: {} } });
  const lifecycle = new AbortController();
  const closed = Promise.withResolvers();
  let connecting;

  async function connectDaemon() {
    if (client && !client.closed) return client;
    client = undefined;
    if (!connecting) {
      connecting = (async () => {
        const { signal } = lifecycle;
        const clientName = ClientNameSchema.safeParse(server.getClientVersion()?.name).data ?? 'mcp-client';
        await ensureDaemonRunning(paths, signal);
        signal.throwIfAborted();
        client = new DaemonClient({ paths, channel: 'tool', clientName, clientPid: process.pid });
        return client;
      })().finally(() => { connecting = undefined; });
    }
    return connecting;
  }

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      if (!server.getClientVersion() || params.task) throw new SkyCuError('INVALID_PARAMS');
      const { name } = params;
      const args = parseToolArgs(name, params.arguments ?? {});
      if (signal.aborted) throw new SkyCuError('TIMEOUT');
      if (name === 'release' && (!client || client.closed)) {
        return { content: [jsonText({
          protocolEnded: false, processExited: false, observation: 'unknown',
          ownershipVerified: true, reason: 'not_active_owner',
        })] };
      }
      const daemon = await connectDaemon();
      const result = await daemon.callTool(name, args, { signal });
      if (name === 'batch' && result.image) {
        const { image, ...rest } = result;
        return { content: [{ type: 'image', data: image.dataBase64, mimeType: image.mimeType }, jsonText(rest)] };
      }
      if (name !== 'screenshot') return { content: [jsonText(result)] };
      const { dataBase64, mimeType, appId, byteLength, disclosure } = result;
      return { content: [
        { type: 'image', data: dataBase64, mimeType },
        jsonText({ appId, byteLength, disclosure }),
      ] };
    } catch (cause) {
      const { code, message, retryable, clearsQueue } = cause instanceof SkyCuError
        ? cause : new SkyCuError('INTERNAL_ERROR');
      return { isError: true, content: [jsonText({
        error: { code, message: message === 'screenshot_too_large' ? message : code, retryable, clearsQueue },
      })] };
    }
  });

  function close() {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    client?.close();
    closed.resolve();
  }

  server.onclose = close;
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  process.stdin.once('error', close);
  process.stdout.once('error', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  try {
    await server.connect(transport);
    await closed.promise;
  } finally {
    close();
    await server.close();
    process.stdin.off('end', close);
    process.stdin.off('close', close);
    process.stdin.off('error', close);
    process.stdout.off('error', close);
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
  }
}
