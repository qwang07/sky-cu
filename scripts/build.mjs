import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outfile = 'dist/sky-cu.mjs';
await build({
  absWorkingDir: root,
  entryPoints: ['bin/sky-cu.mjs'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});

const output = new URL(`../${outfile}`, import.meta.url);
fs.chmodSync(output, 0o755);
process.stdout.write(`${outfile} ${fs.statSync(output).size} bytes\n`);
