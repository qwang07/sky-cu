#!/usr/bin/env node
/**
 * Build the self-contained Sky CU plugin package for Claude Code, Codex, and Antigravity.
 *
 * The package bundles the CLI and MCP server with esbuild into `dist/sky-cu.mjs`,
 * so hosts installing from git never need `npm install`. No top-level `bin/` directory
 * is emitted to stay compatible with hosted plugin validators.
 *
 * Usage:
 *   node scripts/build-plugin.mjs --out <dir> [--marketplace qwang07]
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CLI_DIR = 'dist';
export const CLI_PATH = `${CLI_DIR}/sky-cu.mjs`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const DESCRIPTION = 'Local-first macOS Codex Sky Computer Use bridge over MCP — fail-closed per-app policy intersection, 11 structured tools (including restricted batch), in-memory native screenshots, ownership-verified release cleanup, and redacted audit logging.';
const KEYWORDS = ['macos', 'computer-use', 'sky', 'codex', 'mcp', 'gui-automation', 'accessibility'];
const AUTHOR = { name: 'qwang07', url: 'https://github.com/qwang07' };
const HOMEPAGE = 'https://github.com/qwang07/sky-cu#readme';
const REPOSITORY = 'https://github.com/qwang07/sky-cu';
const PROMPTS = [
  'Check sky-cu status and list allowed running macOS apps',
  'Inspect an authorized macOS app with sky-cu',
  'Run a structured sky-cu batch sequence and release the session',
];

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

function codexLauncher(marketplace, name, version) {
  const script = [
    "import { homedir } from 'node:os';",
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    'const [marketplace, plugin, version, ...args] = process.argv.slice(1);',
    "const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');",
    `const cli = join(codexHome, 'plugins', 'cache', marketplace, plugin, version, '${CLI_DIR}', 'sky-cu.mjs');`,
    'const { runCli } = await import(pathToFileURL(cli).href);',
    'await runCli(args);',
  ].join('\n');
  return ['--input-type=module', '--eval', script, '--', marketplace, name, version, 'mcp'];
}

export async function buildPlugin(destination, { marketplace = 'qwang07' } = {}) {
  const out = path.resolve(destination);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, CLI_DIR), { recursive: true });

  await build({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, 'bin', 'sky-cu.mjs')],
    outfile: path.join(out, CLI_PATH),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'none',
    banner: { js: "import { createRequire as __skyCuCreateRequire } from 'node:module'; const require = __skyCuCreateRequire(import.meta.url);" },
    logLevel: 'warning',
  });
  fs.chmodSync(path.join(out, CLI_PATH), 0o755);

  const { name, version, license } = pkg;
  writeJson(path.join(out, 'package.json'), {
    name,
    version,
    private: true,
    type: 'module',
    license: license ?? 'MIT',
  });

  fs.cpSync(path.join(ROOT, 'skills'), path.join(out, 'skills'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(out, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(out, 'README.md'));

  // Antigravity root manifest & MCP launcher.
  const antigravity = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  writeJson(path.join(out, 'plugin.json'), { ...antigravity, version });
  fs.copyFileSync(path.join(ROOT, 'mcp_config.json'), path.join(out, 'mcp_config.json'));

  const shared = {
    name,
    version,
    description: DESCRIPTION,
    author: AUTHOR,
    homepage: HOMEPAGE,
    repository: REPOSITORY,
    license: license ?? 'MIT',
    keywords: KEYWORDS,
  };

  writeJson(path.join(out, '.claude-plugin', 'plugin.json'), {
    ...shared,
    mcpServers: {
      'sky-cu': {
        command: 'node',
        args: [`\${CLAUDE_PLUGIN_ROOT}/${CLI_PATH}`, 'mcp'],
      },
    },
  });

  writeJson(path.join(out, '.codex-plugin', 'plugin.json'), {
    ...shared,
    skills: './skills/',
    mcpServers: {
      'sky-cu': {
        type: 'stdio',
        command: 'node',
        args: codexLauncher(marketplace, name, version),
        env_vars: ['CODEX_HOME', 'SKY_CU_HOME', 'SKY_CU_CONFIG_DIR', 'SKY_CU_STATE_DIR', 'SKY_CU_CACHE_DIR'],
      },
    },
    interface: {
      displayName: 'Sky CU',
      shortDescription: 'Safe macOS Codex Sky Computer Use MCP bridge',
      longDescription:
        'Exposes 11 structured macOS desktop control tools (including restricted batch) over MCP with fail-closed per-app policy intersection, in-memory native screenshots, ownership-verified release cleanup, and redacted JSONL audit logging. Requires macOS, Node.js 22.5+, and Codex CLI.',
      developerName: 'qwang07',
      category: 'Developer Tools',
      capabilities: ['Read', 'Write'],
      websiteURL: HOMEPAGE,
      defaultPrompt: PROMPTS,
    },
  });

  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      marketplace: { type: 'string', default: 'qwang07' },
    },
  });
  if (!values.out) {
    process.stderr.write('Usage: node scripts/build-plugin.mjs --out <dir> [--marketplace qwang07]\n');
    process.exit(1);
  }
  const dest = await buildPlugin(values.out, { marketplace: values.marketplace });
  process.stdout.write(`Built sky-cu plugin package at ${dest}\n`);
}
