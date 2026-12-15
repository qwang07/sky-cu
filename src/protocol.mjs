import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const BundleIdSchema = z.string().min(3).max(255).regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/);
export const ShortIdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
export const AppAccessSchema = z.enum(['deny', 'read-only', 'interactive']);
export const ClientNameSchema = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/);
export const ClientPidSchema = z.number().int().min(1).max(0x7fffffff);
export const ClientMetadataSchema = z.object({
  clientName: ClientNameSchema.optional(),
  clientPid: ClientPidSchema.optional(),
}).strict();

const modifierOrder = ['ctrl', 'super', 'alt', 'shift'];
const namedKeys = new Set([
  'backspace', 'delete', 'down', 'end', 'enter', 'escape', 'home', 'insert',
  'left', 'pagedown', 'pageup', 'right', 'space', 'tab', 'up',
]);
const keyAliases = new Map([['esc', 'escape'], ['return', 'enter']]);

// Entries use the canonical modifier order so reordering or changing case cannot bypass the table.
export const FORBIDDEN_SHORTCUTS = Object.freeze([
  'super+q', 'super+tab', 'super+shift+tab', 'super+space', 'super+alt+space',
  'ctrl+space', 'ctrl+alt+space', 'ctrl+super+q', 'super+alt+escape',
  'super+shift+q', 'super+alt+q', 'ctrl+super+alt+q', 'ctrl+super+shift+q', 'super+alt+shift+q',
  'super+shift+3', 'super+shift+4', 'super+shift+5', 'super+alt+shift+escape', 'ctrl+alt+delete',
  'ctrl+super+power', 'ctrl+super+eject',
  'ctrl+super+alt+power', 'ctrl+super+alt+eject', 'ctrl+power', 'ctrl+eject',
  'super+alt+power', 'super+alt+eject', 'ctrl+left', 'ctrl+right', 'ctrl+up', 'ctrl+down',
]);
const forbiddenShortcuts = new Set(FORBIDDEN_SHORTCUTS);

export const KeySpecSchema = z.string().min(1).max(64).transform((value, ctx) => {
  const tokens = value.toLowerCase().split('+');
  const last = tokens.pop();
  const key = keyAliases.get(last) ?? last;
  const modifiers = new Set(tokens);
  const canonical = [...modifierOrder.filter((modifier) => modifiers.has(modifier)), key].join('+');

  if (modifiers.size !== tokens.length || tokens.some((modifier) => !modifierOrder.includes(modifier))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid key modifiers' });
    return z.NEVER;
  }
  if (forbiddenShortcuts.has(canonical)) {
    ctx.addIssue({
      code: 'custom', message: 'Forbidden system shortcut', params: { errorCode: 'FORBIDDEN_SHORTCUT' },
    });
    return z.NEVER;
  }
  if (!namedKeys.has(key) && !/^(?:[a-z0-9`,.\/;=\[\]\\'\-]|f(?:[1-9]|1[0-9]|2[0-4]))$/.test(key)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid key' });
    return z.NEVER;
  }
  return canonical;
});

const target = { app_id: BundleIdSchema };
const SnapshotIdSchema = z.string().trim().min(1).max(128);
const element = {
  snapshot_id: SnapshotIdSchema.optional(),
  element_index: z.number().int().nonnegative().optional(),
};
const coordinates = { x: z.number().optional(), y: z.number().optional() };
const verify = { verify: z.boolean().optional() };

function hasElementSnapshot(params) {
  return params.element_index === undefined || params.snapshot_id !== undefined;
}

const snapshotIssue = { path: ['snapshot_id'], message: 'An element index requires a nonempty snapshot ID' };

function hasExclusiveLocator({ element_index, snapshot_id, x, y }, allowUnlocated = false) {
  if (element_index !== undefined || snapshot_id !== undefined) {
    return element_index !== undefined && snapshot_id !== undefined && x === undefined && y === undefined;
  }
  return (x !== undefined && y !== undefined) || (allowUnlocated && x === undefined && y === undefined);
}

export const ToolSchemas = Object.freeze({
  list_apps: z.object({ include_denied: z.literal(false).optional() }).strict(),
  inspect_app: z.object({
    ...target,
    query: z.string().max(200).optional(),
    full: z.boolean().optional(),
    max_lines: z.number().int().min(1).max(2000).default(400),
  }).strict(),
  screenshot: z.object({ ...target, max_bytes: z.number().int().min(64 * 1024).max(5 * 1024 * 1024).optional() }).strict(),
  click: z.object({
    ...target, ...element, ...coordinates, ...verify,
    button: z.enum(['left', 'right', 'middle']).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
    modifier: z.enum(['shift', 'ctrl', 'alt', 'super']).optional(),
  }).strict().refine((params) => hasExclusiveLocator(params), {
    message: 'Supply either an element index with a snapshot ID or both coordinates',
  }),
  type_text: z.object({ ...target, ...element, ...verify, text: z.string().min(1).max(4000) })
    .strict().refine(hasElementSnapshot, snapshotIssue),
  press_key: z.object({ ...target, ...verify, key: KeySpecSchema }).strict(),
  scroll: z.object({
    ...target, ...element, ...coordinates,
    direction: z.enum(['up', 'down', 'left', 'right']),
    pages: z.number().positive().max(20).default(1),
  }).strict().refine((params) => hasExclusiveLocator(params, true), {
    message: 'Supply an element index with a snapshot ID, both coordinates, or no locator',
  }),
  wait_for: z.object({
    ...target,
    match: z.object({
      kind: z.enum(['text_contains', 'element_present', 'element_absent']),
      pattern: z.string().min(1).max(200),
    }).strict(),
    timeout_ms: z.number().int().min(500).max(30000).default(5000),
    interval_ms: z.number().int().min(350).max(2000).default(500),
  }).strict(),
  release: z.object({}).strict(),
  status: z.object({}).strict(),
});

export const ToolNameSchema = z.enum(Object.keys(ToolSchemas));

export const ReleaseResultSchema = z.object({
  protocolEnded: z.boolean(),
  processExited: z.boolean(),
  observation: z.enum(['clean', 'residual_detected', 'unknown']),
  ownershipVerified: z.boolean(),
  reason: ShortIdentifierSchema,
}).strict();

const rpcId = z.union([z.string().min(1).max(128), z.number().int().nonnegative()]);
const rpcFields = { id: rpcId, ...ClientMetadataSchema.shape };

export const ToolRpcSchema = z.object({
  ...rpcFields,
  method: z.literal('tool.call'),
  params: z.discriminatedUnion('tool', Object.entries(ToolSchemas).map(([tool, args]) => (
    z.object({ tool: z.literal(tool), args }).strict()
  ))),
}).strict();

function adminRequest(method, params = z.object({}).strict()) {
  return z.object({ ...rpcFields, method: z.literal(method), params }).strict();
}

export const AdminRpcSchema = z.discriminatedUnion('method', [
  adminRequest('admin.stop'),
  adminRequest('admin.status'),
  adminRequest('admin.policy.show'),
  adminRequest('admin.policy.set', z.object({
    ...target, access: AppAccessSchema, screenshot: z.boolean().optional(), force_reset: z.boolean().optional(),
  }).strict()),
  adminRequest('admin.policy.remove', z.object(target).strict()),
]);

export const ERROR_CLASSIFICATIONS = Object.freeze(Object.fromEntries([
  ['POLICY_DENIED'], ['POLICY_CORRUPT'], ['APPROVAL_REQUIRED'], ['APP_NOT_RUNNING'],
  ['INVALID_PARAMS'], ['FORBIDDEN_SHORTCUT'], ['UNSUPPORTED_CAPABILITY'],
  ['STALE_SNAPSHOT'], ['AMBIGUOUS_APP'], ['OUTCOME_UNKNOWN'], ['USER_INTERRUPTED', false, true],
  ['RUNTIME_INCOMPATIBLE'], ['RUNTIME_QUARANTINED'], ['AUDIT_UNAVAILABLE'],
  ['QUEUE_FULL', true], ['TIMEOUT', true], ['INTERNAL_ERROR'],
].map(([code, retryable = false, clearsQueue = false]) => [code, Object.freeze({ retryable, clearsQueue })])));

export const ErrorCodeSchema = z.enum(Object.keys(ERROR_CLASSIFICATIONS));

export class SkyCuError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'SkyCuError';
    this.code = ErrorCodeSchema.parse(code);
    Object.assign(this, ERROR_CLASSIFICATIONS[code]);
  }
}

function parseRequest(schema, value) {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (parsed.error.issues.some((issue) => issue.params?.errorCode === 'FORBIDDEN_SHORTCUT')) {
    throw new SkyCuError('FORBIDDEN_SHORTCUT');
  }
  if (schema === ToolRpcSchema && typeof value?.params?.tool === 'string'
    && !Object.hasOwn(ToolSchemas, value.params.tool) && value.method === 'tool.call') {
    throw new SkyCuError('UNSUPPORTED_CAPABILITY');
  }
  throw new SkyCuError('INVALID_PARAMS');
}

export function parseToolArgs(tool, args) {
  if (!Object.hasOwn(ToolSchemas, tool)) throw new SkyCuError('UNSUPPORTED_CAPABILITY');
  return parseRequest(ToolSchemas[tool], args);
}

export function parseDaemonRequest(channel, request) {
  if (channel === 'tool') return parseRequest(ToolRpcSchema, request);
  if (channel === 'admin') return parseRequest(AdminRpcSchema, request);
  throw new SkyCuError('INVALID_PARAMS');
}

export function createConnectionSessions() {
  const sessions = new WeakMap();
  return {
    bind(connection, metadata = {}) {
      const existing = sessions.get(connection);
      if (existing) return existing;
      const session = Object.freeze({ ...parseRequest(ClientMetadataSchema, metadata), sessionId: randomUUID() });
      sessions.set(connection, session);
      return session;
    },
    get(connection) {
      return sessions.get(connection);
    },
    unbind(connection) {
      return sessions.delete(connection);
    },
  };
}
