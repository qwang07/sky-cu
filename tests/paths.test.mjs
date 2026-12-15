import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createIsolatedRunTmpDir, ensurePrivateDir, removeIsolatedRunDir, resolvePaths, verifyPrivateDir, verifySocketPathSafety,
} from '../src/paths.mjs';

test('defaults stay inside the sky-cu config, state and platform cache directories', () => {
  const home = '/example/home';
  const paths = resolvePaths({}, home, 'darwin');
  assert.deepEqual(paths, {
    configDir: `${home}/.config/sky-cu`,
    policyPath: `${home}/.config/sky-cu/policy.json`,
    stateDir: `${home}/.local/state/sky-cu`,
    auditLogPath: `${home}/.local/state/sky-cu/audit.jsonl`,
    runtimeDir: `${home}/.local/state/sky-cu/runtime`,
    socketPath: `${home}/.local/state/sky-cu/runtime/daemon.sock`,
    lockPath: `${home}/.local/state/sky-cu/runtime/daemon.lock`,
    cacheDir: `${home}/Library/Caches/sky-cu`,
    isolatedCodexHome: `${home}/Library/Caches/sky-cu/codex-home`,
    isolatedWorkDir: `${home}/Library/Caches/sky-cu/work`,
  });
  assert.equal(resolvePaths({}, home, 'linux').cacheDir, `${home}/.cache/sky-cu`);
  assert.ok(Object.values(paths).every((value) => !value.split('/').includes('codex-cu-bridge')));
});

test('individual overrides take precedence over SKY_CU_HOME', () => {
  const paths = resolvePaths({ SKY_CU_HOME: '/isolated' }, '/example/home', 'darwin');
  assert.equal(paths.policyPath, '/isolated/config/policy.json');
  assert.equal(paths.auditLogPath, '/isolated/state/audit.jsonl');
  assert.equal(paths.isolatedCodexHome, '/isolated/cache/codex-home');
  const overrides = resolvePaths({
    SKY_CU_HOME: '/isolated', SKY_CU_CONFIG_DIR: '/config', SKY_CU_STATE_DIR: '/state', SKY_CU_CACHE_DIR: '/cache',
  });
  assert.equal(overrides.policyPath, '/config/policy.json');
  assert.equal(overrides.socketPath, '/state/runtime/daemon.sock');
  assert.equal(overrides.isolatedWorkDir, '/cache/work');
});

test('private directories are owned and forced to 0700, and symlinks are rejected', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const directory = path.join(root, 'nested', 'state');
  ensurePrivateDir(directory);
  assert.equal(fs.lstatSync(directory).uid, process.getuid());
  assert.equal(fs.lstatSync(directory).mode & 0o777, 0o700);
  fs.chmodSync(directory, 0o755);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(directory, alias, 'dir');
  assert.throws(() => ensurePrivateDir(alias));
  assert.equal(fs.lstatSync(directory).mode & 0o777, 0o755);
  ensurePrivateDir(directory);
  assert.equal(fs.lstatSync(directory).mode & 0o777, 0o700);
});

test('private directory verification is read-only and checks the expected identity', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const directory = path.join(root, 'private');
  assert.throws(() => verifyPrivateDir(directory), { code: 'ENOENT' });
  assert.equal(fs.existsSync(directory), false);
  ensurePrivateDir(directory);
  const { dev, ino, uid } = fs.statSync(directory);
  const expected = { dev, ino, uid, realPath: fs.realpathSync(directory) };
  assert.deepEqual(verifyPrivateDir(directory, { dev, ino }), expected);
  assert.deepEqual(verifyPrivateDir(directory, expected), expected);
  for (const key of ['dev', 'ino', 'uid']) {
    assert.throws(() => verifyPrivateDir(directory, { ...expected, [key]: expected[key] + 1 }), /identity/);
  }
  const alias = path.join(root, 'alias');
  fs.symlinkSync(directory, alias, 'dir');
  assert.throws(() => verifyPrivateDir(alias + path.sep));
  fs.chmodSync(directory, 0o750);
  assert.throws(() => verifyPrivateDir(directory), /private/);
  assert.equal(fs.statSync(directory).mode & 0o7777, 0o750);
});

test('A3: isolated cleanup unlinks file and directory symlinks without following them', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-run-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const base = path.join(root, 'tmp');
  const run = createIsolatedRunTmpDir(base);
  const { dev, ino, uid } = fs.statSync(run.path);
  const { dev: baseDev, ino: baseIno } = fs.statSync(base);
  assert.deepEqual(run, { path: fs.realpathSync(run.path), dev, ino, uid, baseDev, baseIno });
  assert.equal(path.dirname(run.path), fs.realpathSync(base));
  assert.match(path.basename(run.path), /^run-[0-9a-f-]{36}$/);
  assert.equal(fs.statSync(run.path).mode & 0o7777, 0o700);

  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const sentinel = path.join(outside, 'sentinel');
  fs.writeFileSync(sentinel, 'keep');
  fs.symlinkSync(outside, path.join(run.path, 'dir-link'), 'dir');
  const nested = path.join(run.path, 'nested');
  fs.mkdirSync(nested);
  fs.symlinkSync(sentinel, path.join(nested, 'file-link'), 'file');
  fs.writeFileSync(path.join(nested, 'owned'), 'delete');

  assert.deepEqual(removeIsolatedRunDir(run), { cleaned: true, reason: 'cleaned' });
  assert.equal(fs.existsSync(run.path), false);
  assert.deepEqual(fs.readdirSync(outside), ['sentinel']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

test('A3: cleanup rejects an incomplete record, a wrong name and a replaced parent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-run-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const run = createIsolatedRunTmpDir(path.join(root, 'tmp'));
  assert.equal(removeIsolatedRunDir({ ...run, ino: undefined }).cleaned, false);
  assert.equal(removeIsolatedRunDir({ ...run, path: path.join(run.path, 'nested') }).cleaned, false);
  const base = path.dirname(run.path);
  const noncanonical = `${base}/../${path.basename(base)}/${path.basename(run.path)}`;
  assert.equal(removeIsolatedRunDir({ ...run, path: noncanonical }).cleaned, false);
  const movedBase = base + '-moved';
  fs.renameSync(base, movedBase);
  const movedRun = path.join(movedBase, path.basename(run.path));
  ensurePrivateDir(base);
  fs.renameSync(movedRun, run.path);
  assert.deepEqual(removeIsolatedRunDir(run), { cleaned: false, reason: 'directory_identity_changed' });
  assert.equal(fs.existsSync(run.path), true);
});

test('A3: entry and depth limits stop cleanup with the run directory still present', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-run-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const base = path.join(root, 'tmp');
  const byEntries = createIsolatedRunTmpDir(base);
  for (const name of ['one', 'two', 'three']) fs.writeFileSync(path.join(byEntries.path, name), 'test');
  assert.deepEqual(removeIsolatedRunDir(byEntries, { maxEntries: 1 }), { cleaned: false, reason: 'entry_limit' });
  assert.equal(fs.readdirSync(byEntries.path).length, 2);

  const byDepth = createIsolatedRunTmpDir(base);
  const nested = path.join(byDepth.path, 'one', 'two');
  fs.mkdirSync(nested, { recursive: true });
  assert.deepEqual(removeIsolatedRunDir(byDepth, { maxDepth: 1 }), { cleaned: false, reason: 'depth_limit' });
  assert.equal(fs.existsSync(nested), true);
});

test('A3: cleanup stops when the run directory mode changes between entries', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-run-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const run = createIsolatedRunTmpDir(path.join(root, 'tmp'));
  for (const name of ['one', 'two']) fs.writeFileSync(path.join(run.path, name), 'test');
  const unlinkSync = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    unlinkSync(file);
    if (path.dirname(file) === run.path) fs.chmodSync(run.path, 0o750);
  });

  assert.deepEqual(removeIsolatedRunDir(run), { cleaned: false, reason: 'directory_mode_changed' });
  assert.equal(fs.readdirSync(run.path).length, 1);
  assert.equal(fs.statSync(run.path).mode & 0o7777, 0o750);
});

test('socket safety rejects a public or symlink parent and a hijacked socket name', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-socket-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const runtime = path.join(root, 'runtime');
  const socket = path.join(runtime, 'daemon.sock');
  assert.throws(() => verifySocketPathSafety(socket));
  ensurePrivateDir(runtime);
  assert.doesNotThrow(() => verifySocketPathSafety(socket));
  fs.chmodSync(runtime, 0o755);
  assert.throws(() => verifySocketPathSafety(socket), /0700/);
  ensurePrivateDir(runtime);

  const alias = path.join(root, 'alias');
  fs.symlinkSync(runtime, alias, 'dir');
  assert.throws(() => verifySocketPathSafety(path.join(alias, 'daemon.sock')), /0700/);
  fs.writeFileSync(path.join(runtime, 'regular.sock'), '');
  assert.throws(() => verifySocketPathSafety(path.join(runtime, 'regular.sock')), /Unix socket/);
  fs.symlinkSync(path.join(root, 'missing'), socket);
  assert.throws(() => verifySocketPathSafety(socket), /Unix socket/);
});

test('private directory creation rejects symlink ancestors inside the system temp directory', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-ancestor-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const realParent = path.join(root, 'real-parent');
  const existing = path.join(realParent, 'existing');
  assert.doesNotThrow(() => ensurePrivateDir(existing));
  fs.chmodSync(existing, 0o755);

  const alias = path.join(root, 'sym-parent');
  fs.symlinkSync(realParent, alias, 'dir');
  assert.throws(() => ensurePrivateDir(path.join(alias, 'nested')), /symlink/);
  assert.throws(() => ensurePrivateDir(path.join(alias, 'existing')), /symlink/);
  assert.equal(fs.existsSync(path.join(realParent, 'nested')), false);
  assert.equal(fs.statSync(existing).mode & 0o777, 0o755);
});

test('an owned Unix socket must have private permissions', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-sock-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const socket = path.join(directory, 'daemon.sock');
  const lstatSync = fs.lstatSync;
  const stat = { isSocket: () => true, uid: process.getuid(), mode: fs.constants.S_IFSOCK | 0o600 };
  t.mock.method(fs, 'lstatSync', (file, options) => {
    return file === socket ? stat : lstatSync(file, options);
  });

  assert.doesNotThrow(() => verifySocketPathSafety(socket));
  for (const mode of [0o666, 0o640, 0o601]) {
    stat.mode = fs.constants.S_IFSOCK | mode;
    assert.throws(() => verifySocketPathSafety(socket), /private/);
  }
  stat.mode = fs.constants.S_IFSOCK | 0o600;
  stat.uid += 1;
  assert.throws(() => verifySocketPathSafety(socket), /owned Unix socket/);
});
