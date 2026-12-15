import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolvePaths(env = process.env, homedir = os.homedir(), platform = process.platform) {
  const home = env.SKY_CU_HOME;
  const configDir = path.resolve(env.SKY_CU_CONFIG_DIR || (home ? path.join(home, 'config')
    : path.join(homedir, '.config', 'sky-cu')));
  const stateDir = path.resolve(env.SKY_CU_STATE_DIR || (home ? path.join(home, 'state')
    : path.join(homedir, '.local', 'state', 'sky-cu')));
  const cacheDir = path.resolve(env.SKY_CU_CACHE_DIR || (home ? path.join(home, 'cache')
    : path.join(homedir, platform === 'darwin' ? 'Library/Caches' : '.cache', 'sky-cu')));
  const runtimeDir = path.join(stateDir, 'runtime');

  return {
    configDir,
    policyPath: path.join(configDir, 'policy.json'),
    stateDir,
    auditLogPath: path.join(stateDir, 'audit.jsonl'),
    runtimeDir,
    socketPath: path.join(runtimeDir, 'daemon.sock'),
    lockPath: path.join(runtimeDir, 'daemon.lock'),
    cacheDir,
    isolatedCodexHome: path.join(cacheDir, 'codex-home'),
    isolatedWorkDir: path.join(cacheDir, 'work'),
  };
}

export function ensurePrivateDir(dirPath) {
  const directory = path.resolve(dirPath);
  const { root } = path.parse(directory);
  let ancestor = root;
  for (const segment of directory.slice(root.length).split(path.sep)) {
    ancestor = path.join(ancestor, segment);
    const stat = fs.lstatSync(ancestor, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isSymbolicLink()) continue;

    // macOS exposes its system temporary directories through these top-level aliases.
    const systemAlias = process.platform === 'darwin' && (ancestor === '/var' || ancestor === '/tmp')
      && fs.realpathSync(ancestor) === `/private${ancestor}`;
    if (!systemAlias) throw new Error('Private directory path must not contain a symlink');
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== process.getuid()) throw new Error('Private directory has a different owner');
    if ((stat.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

export function verifySocketPathSafety(socketPath) {
  const socket = path.resolve(socketPath);
  const uid = process.getuid();
  const parent = fs.lstatSync(path.dirname(socket));
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o700) {
    throw new Error('Socket parent must be an owned 0700 directory');
  }
  const stat = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (stat && (!stat.isSocket() || stat.uid !== uid)) {
    throw new Error('Existing socket path must be an owned Unix socket');
  }
  if (stat && (stat.mode & 0o077) !== 0) {
    throw new Error('Existing Unix socket must be private to its owner');
  }
}
