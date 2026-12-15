#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';

export { runCli };

const entry = process.argv[1];
const isDirect = Boolean(entry) && (() => {
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isDirect) {
  process.exitCode = await runCli(process.argv.slice(2));
}
