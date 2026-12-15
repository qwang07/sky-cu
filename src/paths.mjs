import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const runDirName = /^run-[0-9a-f-]{36}$/;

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
  const fd = fs.openSync(directory, directoryFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== process.getuid()) throw new Error('Private directory has a different owner');
    if ((stat.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

function checkDirectoryIdentity(stat, { dev, ino, uid }) {
  if (!stat.isDirectory() || stat.dev !== dev || stat.ino !== ino || (uid !== undefined && stat.uid !== uid)) {
    throw new Error('directory_identity_changed');
  }
}

export function verifyPrivateDir(dirPath, expectedIdentity) {
  const directory = path.resolve(dirPath);
  const fd = fs.openSync(directory, directoryFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error('directory_not_private');
    }
    if (expectedIdentity !== undefined) checkDirectoryIdentity(stat, expectedIdentity);
    const realPath = fs.realpathSync(directory);
    checkDirectoryIdentity(fs.lstatSync(realPath), stat);
    const { dev, ino, uid } = stat;
    return { dev, ino, uid, realPath };
  } finally {
    fs.closeSync(fd);
  }
}

export function createIsolatedRunTmpDir(baseTmpDir) {
  ensurePrivateDir(baseTmpDir);
  const base = verifyPrivateDir(baseTmpDir);
  const runPath = path.join(base.realPath, `run-${randomUUID()}`);
  fs.mkdirSync(runPath, { mode: 0o700 });
  const { dev, ino, uid } = verifyPrivateDir(runPath);
  return { path: runPath, dev, ino, uid, baseDev: base.dev, baseIno: base.ino };
}

function checkDirectoryPath(directory, identity) {
  // Node's fs mutations are path-based. Recheck the path close to each mutation.
  if (fs.realpathSync(directory) !== directory) throw new Error('directory_path_changed');
  const stat = fs.lstatSync(directory);
  checkDirectoryIdentity(stat, identity);
  if ((stat.mode & 0o7777) !== (identity.mode & 0o7777)) throw new Error('directory_mode_changed');
}

export function removeIsolatedRunDir(record, options = {}) {
  try {
    const { maxEntries = 2048, maxDepth = 16 } = options;
    if (![maxEntries, maxDepth].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
      throw new Error('invalid_limits');
    }
    if (typeof record?.path !== 'string' || !runDirName.test(path.basename(record.path))
      || ![record.dev, record.ino, record.uid, record.baseDev, record.baseIno].every(Number.isInteger)) {
      throw new Error('invalid_record');
    }
    const basePath = path.dirname(record.path);
    const baseIdentity = { dev: record.baseDev, ino: record.baseIno, uid: record.uid };
    const parent = verifyPrivateDir(basePath, baseIdentity);
    if (record.path !== path.join(parent.realPath, path.basename(record.path))) {
      throw new Error('directory_path_changed');
    }
    verifyPrivateDir(record.path, record);

    let entriesSeen = 0;
    function emptyDirectory(directory, identity, depth) {
      checkDirectoryPath(directory, identity);
      const entries = fs.opendirSync(directory);
      try {
        for (let entry; (entry = entries.readSync()) !== null;) {
          if (++entriesSeen > maxEntries) throw new Error('entry_limit');
          if (depth >= maxDepth) throw new Error('depth_limit');
          const entryPath = path.join(directory, entry.name);
          const stat = fs.lstatSync(entryPath);
          if (stat.uid !== record.uid) throw new Error('entry_owner_changed');
          checkDirectoryPath(directory, identity);
          if (!stat.isDirectory()) {
            fs.unlinkSync(entryPath);
            continue;
          }

          if (stat.dev !== record.dev) throw new Error('entry_device_changed');
          const fd = fs.openSync(entryPath, directoryFlags);
          try {
            checkDirectoryIdentity(fs.fstatSync(fd), stat);
            emptyDirectory(entryPath, stat, depth + 1);
            checkDirectoryPath(entryPath, stat);
            fs.rmdirSync(entryPath);
          } finally {
            fs.closeSync(fd);
          }
        }
      } finally {
        entries.closeSync();
      }
    }

    emptyDirectory(record.path, { ...record, mode: 0o700 }, 0);
    verifyPrivateDir(basePath, baseIdentity);
    verifyPrivateDir(record.path, record);
    fs.rmdirSync(record.path);
    return { cleaned: true, reason: 'cleaned' };
  } catch (error) {
    return { cleaned: false, reason: error?.code ?? error?.message ?? 'cleanup_failed' };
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
