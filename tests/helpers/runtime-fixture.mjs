import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAppServerClient } from '../../src/codex/app-server.mjs';
import { resolvePaths } from '../../src/paths.mjs';

const script = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

export function fakeClient(t, mode = 'normal', config = {}, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-d2-'));
  const env = {
    SKY_CU_HOME: root, HOME: root, USER: 'fixture', PATH: '/bin', LANG: 'C', LC_ALL: 'C',
    OPENAI_API_KEY: 'never-pass', ANTHROPIC_API_KEY: 'never-pass', WECOM_EXAMPLE: 'never-pass',
    NODE_OPTIONS: 'never-pass', CODEX_HOME: '/ambient',
  };
  const paths = resolvePaths(env);
  const launches = [];
  const frames = [];
  const signals = [];
  const stalled = Promise.withResolvers();
  const client = new CodexAppServerClient({
    env, timeoutSlackMs: 80,
    inspectRuntime: async () => ({
      compatible: true, paths, codexPath: '/fake/codex',
      cuaRepl: {
        command: '/fake/node_repl', enabled_tools: ['js_add_node_module_dir'],
        startup_timeout_sec: 120, omit_tools_from: ['code_mode', 'deferred'],
        tools: { js: { output_token_limit: 25000 } },
        env: {
          HOME: '/ambient', CODEX_HOME: '/ambient', CUA_REPL_ENABLED_SURFACES: 'browser',
          NODE_REPL_UNTRUSTED_ENV_ALLOWLIST: 'HOME', NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: '1000',
        },
      },
    }),
    spawnImpl(command, args, spawnOptions) {
      const childEnv = { ...spawnOptions.env };
      if (config.jsonrpc) childEnv.FAKE_INCLUDE_JSONRPC = '1';
      const child = spawn(process.execPath, [script, '--mode', mode, '--config', JSON.stringify(config)],
        { ...spawnOptions, env: childEnv });
      launches.push({ command, args, ...spawnOptions, child });
      if (config.hangAt) child.stderr.once('data', (chunk) => stalled.resolve(chunk.toString()));
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (line) => {
        frames.push(JSON.parse(line));
        return write(line);
      };
      return child;
    },
    killImpl(pid, signal) {
      signals.push({ pid, signal });
      return process.kill(pid, signal);
    },
    ...options,
  });
  t.after(async () => {
    await client.terminateProcessGroup();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { client, launches, paths, root, signals, frames, stalled: stalled.promise };
}
