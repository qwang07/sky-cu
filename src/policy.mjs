import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir } from './paths.mjs';
import { AppAccessSchema, BundleIdSchema, RequiredToolsSchema, ToolNameSchema, writeTools } from './protocol.mjs';

export const AppPolicySchema = z.object({
  access: AppAccessSchema,
  screenshot: z.boolean().optional(),
}).strict();

// Zod skips __proto__ when parsing records. An invalid app key must corrupt the whole policy.
const appsSchema = z.unknown().refine((apps) => (
  apps === null || typeof apps !== 'object' || !Object.hasOwn(apps, '__proto__')
), 'Invalid app identifier').pipe(z.record(BundleIdSchema, AppPolicySchema));

export const PolicySchema = z.object({
  version: z.literal(1),
  apps: appsSchema,
}).strict();

const emptyApps = Object.freeze({});
const globalTools = new Set(['list_apps', 'release', 'status']);
const privateReadFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
let policyVersion = 0;

function fingerprint(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readPolicyBytes(policyPath) {
  let fd;
  try {
    fd = fs.openSync(policyPath, privateReadFlags);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1
      || (mode & ~0o600) !== 0 || !(mode & 0o400)) {
      throw new Error('Policy must be an owned regular file readable only by its owner');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function loadPolicy(policyPath) {
  const version = ++policyVersion;
  let bytes;
  try {
    const parent = fs.lstatSync(path.dirname(policyPath), { throwIfNoEntry: false });
    if (parent && (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022) !== 0)) {
      throw new Error('Policy parent must be an owned directory writable only by its owner');
    }
    bytes = readPolicyBytes(policyPath);
    if (!bytes) {
      return Object.freeze({ status: 'missing', version, fingerprint: fingerprint('\0missing'), apps: emptyApps });
    }
    const { apps } = PolicySchema.parse(JSON.parse(bytes.toString('utf8')));
    for (const rule of Object.values(apps)) Object.freeze(rule);
    return Object.freeze({ status: 'ready', version, fingerprint: fingerprint(bytes), apps: Object.freeze(apps) });
  } catch {
    return Object.freeze({
      status: 'corrupt', version, fingerprint: fingerprint(bytes ?? '\0unreadable'), apps: emptyApps,
    });
  }
}

function isValidSnapshot(snapshot) {
  return (snapshot?.status === 'ready' || snapshot?.status === 'missing')
    && Number.isInteger(snapshot.version) && snapshot.version >= 1 && Boolean(snapshot.apps);
}

function denied(errorCode, reason) {
  return { allowed: false, errorCode, reason };
}

function findAppRule(snapshot, appId) {
  if (!BundleIdSchema.safeParse(appId).success || !Object.hasOwn(snapshot.apps, appId)) return undefined;
  const rule = snapshot.apps[appId];
  return rule?.access === 'read-only' || rule?.access === 'interactive' || rule?.access === 'deny' ? rule : undefined;
}

export function evaluateAccess({ policySnapshot, tool, appId, requiredTools, skyPolicyDecision, elicitationApproved }) {
  if (!isValidSnapshot(policySnapshot)) {
    if (tool === 'release') return { allowed: true };
    return denied('POLICY_CORRUPT', 'policy_corrupt');
  }
  if (!ToolNameSchema.safeParse(tool).success) return denied('UNSUPPORTED_CAPABILITY', 'unsupported_tool');

  if (!globalTools.has(tool)) {
    const actions = tool === 'batch' ? RequiredToolsSchema.safeParse(requiredTools).data : [tool];
    if (!actions) return denied('POLICY_DENIED', 'invalid_required_tools');
    const rule = findAppRule(policySnapshot, appId);
    if (!rule) return denied('POLICY_DENIED', 'not_configured');
    if (rule.access === 'deny') return denied('POLICY_DENIED', 'app_denied');
    for (const action of actions) {
      if (writeTools.includes(action) && rule.access !== 'interactive') {
        return denied('POLICY_DENIED', 'interactive_required');
      }
      if (action === 'screenshot' && (rule.screenshot ?? (rule.access === 'interactive')) !== true) {
        return denied('POLICY_DENIED', 'screenshot_denied');
      }
    }
  }
  if (skyPolicyDecision !== undefined && skyPolicyDecision !== 'allowed') {
    return denied('POLICY_DENIED', 'sky_policy_denied');
  }
  // Undefined means no elicitation is required. False means it is still pending or was refused.
  if (elicitationApproved !== undefined && elicitationApproved !== true) {
    return denied('APPROVAL_REQUIRED', 'approval_required');
  }
  return { allowed: true };
}

export function filterAllowedRunningApps(policySnapshot, rawApps) {
  if (!isValidSnapshot(policySnapshot) || !Array.isArray(rawApps)) return [];
  return rawApps.flatMap((app) => {
    if (app?.isRunning !== true) return [];
    const { id, bundleId, displayName, name } = app;
    if (id !== undefined && bundleId !== undefined && id !== bundleId) return [];
    const rule = findAppRule(policySnapshot, id === undefined ? bundleId : id);
    if (!rule || rule.access === 'deny') return [];
    return [{ ...(id !== undefined ? { id } : { bundleId }),
      ...(typeof displayName === 'string' ? { displayName } : typeof name === 'string' ? { name } : {}),
      isRunning: true }];
  });
}

export function evaluateElicitation({
  policySnapshot, expectedBundleId, elicitationBundleId, tool, requiredTools, policyVersionAtDispatch,
}) {
  if (!isValidSnapshot(policySnapshot)) return { action: 'cancel', reason: 'policy_corrupt' };
  if (!Number.isInteger(policyVersionAtDispatch) || policyVersionAtDispatch < 1
    || policySnapshot.version !== policyVersionAtDispatch) {
    return { action: 'cancel', reason: 'policy_version_changed' };
  }
  if (!BundleIdSchema.safeParse(expectedBundleId).success || elicitationBundleId !== expectedBundleId) {
    return { action: 'cancel', reason: 'bundle_id_mismatch' };
  }
  if (globalTools.has(tool)) return { action: 'cancel', reason: 'unexpected_elicitation' };
  const access = evaluateAccess({ policySnapshot, tool, requiredTools, appId: expectedBundleId });
  if (!access.allowed) return { action: 'cancel', reason: access.reason };
  return { action: 'accept', content: {} };
}

export function showPolicy(policySnapshot) {
  if (!isValidSnapshot(policySnapshot)) return undefined;
  return PolicySchema.parse({ version: 1, apps: policySnapshot.apps });
}

export function setPolicyApp(policy, appId, rule) {
  const next = PolicySchema.parse(policy);
  next.apps[BundleIdSchema.parse(appId)] = AppPolicySchema.parse(rule);
  return next;
}

export function removePolicyApp(policy, appId) {
  const next = PolicySchema.parse(policy);
  delete next.apps[BundleIdSchema.parse(appId)];
  return next;
}

export function writePolicyAtomic(policyPath, policy) {
  const bytes = `${JSON.stringify(PolicySchema.parse(policy), null, 2)}\n`;
  const directory = path.dirname(path.resolve(policyPath));
  ensurePrivateDir(directory);
  const temporary = path.join(directory, `.policy-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, path.resolve(policyPath));
    replaced = true;
  } finally {
    if (!replaced) fs.unlinkSync(temporary);
  }
}
