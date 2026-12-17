import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir, resolvePaths } from './paths.mjs';
import {
  BundleIdSchema, ClientNameSchema, ClientPidSchema, ErrorCodeSchema, ReleaseResultSchema, ShortIdentifierSchema,
  ToolNameSchema,
} from './protocol.mjs';

const auditFields = {
  ts: z.iso.datetime().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/),
  event: ShortIdentifierSchema,
  sessionId: ShortIdentifierSchema,
  clientName: ClientNameSchema,
  clientPid: ClientPidSchema,
  appId: BundleIdSchema,
  tool: ToolNameSchema,
  stepCount: z.number().int().min(1).max(20),
  policyVersion: z.number().int().nonnegative(),
  decision: ShortIdentifierSchema,
  reason: ShortIdentifierSchema,
  errorCode: ErrorCodeSchema,
  nativeError: ShortIdentifierSchema,
  durationMs: z.number().nonnegative(),
};

function pickFields(entry, fields) {
  const result = {};
  if (!entry || typeof entry !== 'object') return result;
  for (const [key, schema] of Object.entries(fields)) {
    if (!Object.hasOwn(entry, key)) continue;
    const parsed = schema.safeParse(entry[key]);
    if (parsed.success) result[key] = parsed.data;
  }
  return result;
}

function sanitizeEntry(entry) {
  const clean = { ts: new Date().toISOString(), ...pickFields(entry, auditFields) };
  const release = entry && Object.hasOwn(entry, 'releaseSummary')
    ? pickFields(entry.releaseSummary, ReleaseResultSchema.shape) : {};
  if (Object.keys(release).length) clean.releaseSummary = release;
  return clean;
}

const appendFlags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
  | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function appendAuditLine(auditLogPath, line) {
  ensurePrivateDir(path.dirname(auditLogPath));
  const fd = fs.openSync(auditLogPath, appendFlags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (mode & ~0o600) !== 0) {
      throw new Error('Audit log must be an owned regular file private to its owner');
    }
    if (mode !== 0o600) fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function isToolAllowedWhenAuditDegraded(tool) {
  return tool === 'release' || tool === 'status';
}

export function createAuditLog(auditLogPath = resolvePaths().auditLogPath) {
  let degraded = false;
  return {
    get degraded() {
      return degraded;
    },
    record(entry) {
      try {
        appendAuditLine(auditLogPath, `${JSON.stringify(sanitizeEntry(entry))}\n`);
        return { ok: true };
      } catch {
        // Keep the failure visible for the lifetime of this audit log instance.
        degraded = true;
        return { ok: false, errorCode: 'AUDIT_UNAVAILABLE' };
      }
    },
  };
}
