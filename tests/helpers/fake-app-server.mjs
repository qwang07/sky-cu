import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const scriptPath = fileURLToPath(import.meta.url);
const includeJsonRpc = process.env.FAKE_INCLUDE_JSONRPC === '1';
const send = (message) => {
  const frame = includeJsonRpc ? { jsonrpc: '2.0', ...message } : message;
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

function reply(id, result) {
  send({ id, result });
}

function error(id, code, message) {
  send({ id, error: { code, message } });
}

function notify(method, params) {
  send({ method, params });
}

function textResult(text, isError = false) {
  return { isError, content: [{ type: 'text', text }] };
}

function toolInfo(name, properties, required = []) {
  return { name, inputSchema: {
    type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
  } };
}

function discoveryResult() {
  const nonempty = { type: 'string', minLength: 1 };
  const turnEnded = toolInfo('turn_ended', {
    hook_event_name: nonempty, session_id: nonempty, turn_id: nonempty,
  }, ['hook_event_name', 'session_id', 'turn_id']);
  turnEnded.annotations = { idempotentHint: true };
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const js = toolInfo('js', {
    code: { type: 'string' },
    title: { ...nonempty, maxLength: 80 },
    timeout_ms: { type: 'integer', minimum: 1 },
  }, ['code']);
  const jsReset = toolInfo('js_reset', {});
  js.annotations = annotations;
  jsReset.annotations = annotations;
  return {
    data: [{ name: 'cua_repl', tools: { turn_ended: turnEnded, js, js_reset: jsReset },
      resources: [], resourceTemplates: [], authStatus: 'unsupported' }],
    nextCursor: null,
  };
}

function makeThreadId() {
  const time = Date.now().toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

function operationFor(script) {
  // Recognize fixture operations by name. The fake never evaluates the script.
  if (script.startsWith('await (async function runAtomic(')) {
    const { tool, args } = JSON.parse(script.split('\n').at(-2));
    return { tool, appId: args.app_id, steps: args.steps };
  }
  if (/\b(?:listApps|list_apps)\s*\(/.test(script)) return 'listApps';
  if (/\b(?:getScreenshot|get_screenshot)\s*\(/.test(script)) return 'getScreenshot';
  return 'getAppState';
}

function toolResult(operation, config) {
  const bundleId = config.bundleId ?? 'com.apple.calculator';
  const name = config.appName ?? 'Calculator';
  if (operation.tool) {
    const apps = config.listApps ?? [{ id: bundleId, displayName: name, isRunning: true }];
    const output = (value) => textResult(JSON.stringify(value));
    if (operation.tool === 'list_apps') return output({ apps });
    if (!apps.some((app) => app.id === operation.appId && app.isRunning === true)) {
      return output({ error: 'APP_NOT_RUNNING', zeroWrites: true });
    }
    if (operation.tool === 'batch') {
      const results = operation.steps.map(({ action, verify }) => ({
        action, ...(verify && { diff: config.diff ?? 'AX diff' }),
        ...(action === 'inspect_app' && { ax: config.getAppState ?? '0 Window: Calculator' }),
      }));
      const result = config.batchText === undefined ? output({ ok: true, results }) : textResult(config.batchText);
      if (results.some((item) => item.action === 'screenshot') || config.extraImage) {
        result.content.unshift(...toolResult('getScreenshot', config).content);
      }
      return result;
    }
    if (operation.tool === 'screenshot') return toolResult('getScreenshot', config);
    if (['inspect_app', 'wait_for'].includes(operation.tool)) {
      return output({ ax: config.getAppState ?? '0 Window: Calculator\n1 Button: 5' });
    }
    return output({ ok: true, diff: config.diff ?? 'AX diff' });
  }
  let result;
  if (operation === 'getScreenshot') {
    result = { isError: false, content: [{
      type: 'image', mimeType: 'image/jpeg', data: config.imageBytes ? Buffer.alloc(config.imageBytes).toString('base64') : config.getScreenshot ?? '/9j/2Q==',
    }] };
  } else {
    const fixture = operation === 'listApps'
      ? config.listApps ?? [{ id: bundleId, displayName: name, isRunning: true }]
      : config.getAppState ?? '0 Window: Calculator\n1 Button: 5';
    result = textResult(typeof fixture === 'string' ? fixture : JSON.stringify(fixture));
  }
  return { ...result, _meta: {
    'codex/nodeReplExecutionDurationMs': 1,
    'codex/toolSurface': { app: bundleId, kind: 'computerUse' },
  } };
}

function elicitationParams(threadId, operation, config) {
  const bundleId = config.elicitationBundleId ?? config.bundleId ?? 'com.apple.calculator';
  const name = config.appName ?? 'Calculator';
  const toolName = {
    listApps: 'list_apps', getScreenshot: 'get_screenshot', getAppState: 'get_app_state',
  }[operation];
  return {
    threadId,
    ...(config.omitTurnId ? {} : { turnId: null }),
    serverName: 'cua_repl',
    environmentId: null,
    mode: 'form',
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      connector_id: 'computer-use',
      connector_name: 'Computer Use',
      persist: ['session', 'always'],
      riskLevel: 'low',
      tool_name: toolName,
      tool_params: { app: bundleId },
      tool_params_display: [{ display_name: 'App', name: 'app', value: name }],
    },
    message: `Allow Computer Use to use "${name}"?`,
    requestedSchema: config.requestedSchema ?? { type: 'object', properties: {} },
  };
}

function runServer(config, mode) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map();
  let nextElicitationId = 0;
  let phase = 'new';
  let threadId;
  let showIntro = true;

  function replyWithToolOutput(id, operation) {
    const result = toolResult(operation, config);
    if (showIntro) {
      result.content.unshift({ type: 'text', text: config.introText ?? 'Fake Computer Use runtime documentation' });
      showIntro = false;
    }
    return reply(id, result);
  }

  function callTool(id, params) {
    if (!threadId || params.threadId !== threadId || params.server !== 'cua_repl') {
      return error(id, -32602, 'Unknown thread or MCP server');
    }
    if (params.tool === 'turn_ended') return reply(id, textResult('{}'));
    if (params.tool === 'js_reset') {
      showIntro = true;
      if (config.resetDelay) return setTimeout(() => reply(id, textResult('js kernel reset')), config.resetDelay);
      return reply(id, textResult('js kernel reset'));
    }
    if (params.tool !== 'js' || typeof params.arguments?.code !== 'string') {
      return error(id, -32602, 'Unknown tool or invalid tool arguments');
    }

    const operation = operationFor(params.arguments.code);
    const currentMode = config.modeByTool?.[operation.tool] ?? mode;
    if (operation.tool === 'batch' && config.stepLog) {
      for (const { action } of operation.steps) {
        if (action === 'sleep') break;
        appendFileSync(config.stepLog, action + '\n');
        if (currentMode === 'require_elicitation') break; // Pause before the second action.
      }
    }
    switch (currentMode) {
      case 'normal':
        if (operation.steps) {
          const ms = operation.steps.reduce((sum, step) => sum + (step.ms ?? 0), config.delayMs ?? 0);
          if (config.notifySleep) process.stderr.write('sleeping');
          return setTimeout(() => replyWithToolOutput(id, operation), ms);
        }
        if (config.delayMs) return setTimeout(() => replyWithToolOutput(id, operation), config.delayMs);
        return replyWithToolOutput(id, operation);
      case 'require_elicitation': {
        const elicitationId = nextElicitationId++;
        pending.set(elicitationId, { id, operation });
        return send({ id: elicitationId, method: 'mcpServer/elicitation/request',
          params: elicitationParams(threadId, operation, config) });
      }
      case 'unexpected_model_event': {
        const turnId = 'fake-model-turn';
        if (config.modelEvent === 'item/started') {
          notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'fake-item', text: '' } });
        } else {
          notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
        }
        return replyWithToolOutput(id, operation);
      }
      case 'oversized_frame':
      case 'hang_and_late_write':
        if (config.lateWritePath) {
          // Keep the worker in this process group to reproduce a descendant surviving a parent-only kill.
          spawn(process.execPath, [scriptPath, '--late-write-worker', config.lateWritePath,
            String(config.lateWriteDelayMs ?? 1500)], { stdio: 'ignore', env: {} }).unref();
          if (config.notifyWorker) process.stderr.write('worker_started');
        }
        if (currentMode === 'oversized_frame') process.stdout.write('x'.repeat(65536));
        return;
      case 'user_interrupted':
        return reply(id, textResult(config.interruption === 'userIntervened'
          ? 'userIntervened: The user intervened during computer use.'
          : "This application session has been explicitly stopped by the user for this turn. Stop your work and send a final message noting they stopped the session and you're ready to continue if they want you to. Computer Use can be used again in the next assistant turn.", true));
      case 'crash_mid_call':
        process.exit(1);
        break;
      case 'rpc_error':
        return error(id, -32000, 'The native operation was not approved');
      default:
        return error(id, -32603, 'Unknown fake mode');
    }
  }

  input.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return error(null, -32700, 'Parse error');
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || (message.jsonrpc !== undefined && message.jsonrpc !== '2.0')) {
      return error(null, -32600, 'Invalid Request');
    }
    const { id, method, params = {} } = message;
    if (method === undefined && pending.has(id)) {
      const request = pending.get(id);
      pending.delete(id);
      if (config.elicitationReplyPath) {
        appendFileSync(config.elicitationReplyPath, `${JSON.stringify(message)}\n`, { mode: 0o600 });
      }
      if (message.result?.action === 'accept') return replyWithToolOutput(request.id, request.operation);
      return reply(request.id, textResult(`Computer Use was not approved to use ${config.appName ?? 'Calculator'}`, true));
    }
    if (method === 'initialized' && id === undefined) {
      if (phase === 'initializing') phase = 'ready';
      return;
    }
    if (id === undefined || method === undefined) return;
    if (method === config.hangAt) {
      process.stderr.write(method);
      return;
    }

    switch (method) {
      case 'initialize':
        if (phase !== 'new') return error(id, -32600, 'Already initialized');
        phase = 'initializing';
        return reply(id, {
          userAgent: 'sky-cu-fake/0.177.4',
          codexHome: config.codexHome ?? (process.env.CODEX_HOME ? realpathSync(process.env.CODEX_HOME) : '/fake/codex-home'),
          platformFamily: 'unix', platformOs: 'macos',
        });
      case 'thread/start': {
        if (phase !== 'ready') return error(id, -32600, 'Send initialized before starting a thread');
        threadId = makeThreadId();
        const thread = { id: threadId, ephemeral: params.ephemeral ?? true };
        reply(id, {
          thread, model: 'direct-disabled', modelProvider: 'direct_disabled',
          cwd: params.cwd ?? '/fake/work', approvalPolicy: params.approvalPolicy ?? 'never',
        });
        notify('remoteControl/status/changed', { status: 'disabled' });
        notify('thread/started', { thread });
        notify('mcpServer/startupStatus/updated', { server: 'cua_repl', status: 'starting' });
        return notify('mcpServer/startupStatus/updated', { server: 'cua_repl', status: 'ready', durationMs: 1 });
      }
      case 'mcpServerStatus/list':
        if (!threadId) return error(id, -32600, 'Start a thread before discovering tools');
        return reply(id, discoveryResult());
      case 'mcpServer/tool/call':
        return callTool(id, params);
      default:
        return error(id, -32601, 'Method not found');
    }
  });
}

// Launch with node <script> --mode <mode> --config <JSON>, or use FAKE_APP_SERVER_MODE and
// FAKE_APP_SERVER_CONFIG. Fixture fields can override tool output and inject protocol failures.
// Set FAKE_INCLUDE_JSONRPC=1 to add the optional version field to outgoing frames.
if (process.argv[2] === '--late-write-worker') {
  const [, , , markerPath, delay] = process.argv;
  setTimeout(() => appendFileSync(markerPath, 'LATE_WRITE\n', { mode: 0o600 }), Number(delay));
} else {
  const { values } = parseArgs({
    options: { mode: { type: 'string' }, config: { type: 'string' } },
    strict: false,
  });
  const config = JSON.parse(values.config ?? process.env.FAKE_APP_SERVER_CONFIG ?? '{}');
  const mode = values.mode ?? process.env.FAKE_APP_SERVER_MODE ?? config.mode ?? 'normal';
  runServer(config, mode);
}
