import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdminRpcSchema, BundleIdSchema, createConnectionSessions, ERROR_CLASSIFICATIONS, FORBIDDEN_SHORTCUTS,
  parseDaemonRequest, parseToolArgs, ReleaseResultSchema, SkyCuError, ToolRpcSchema, ToolSchemas,
} from '../src/protocol.mjs';

const target = { app_id: 'com.apple.TextEdit' };
const match = { kind: 'text_contains', pattern: '待检查' };
const valid = {
  list_apps: {},
  inspect_app: target,
  screenshot: { ...target, max_bytes: 64 * 1024 },
  click: { ...target, x: 0, y: -1.5, button: 'middle', clicks: 3, modifier: 'super', verify: false },
  type_text: { ...target, text: '测试', element_index: 0, snapshot_id: 'snapshot' },
  press_key: { ...target, key: 'shift+super+a' },
  scroll: { ...target, direction: 'up' },
  wait_for: { ...target, match },
  release: {},
  status: {},
};

const invalid = {
  list_apps: [{ include_denied: true }, { app_id: target.app_id }],
  inspect_app: [{ max_lines: 0 }, { max_lines: 2001 }, { max_lines: 1.5 }, { query: 'a'.repeat(201) }, { full: 1 }],
  screenshot: [{ max_bytes: 65535 }, { max_bytes: 5 * 1024 * 1024 + 1 }, { max_bytes: 65536.5 }],
  click: [
    { y: undefined }, { x: undefined }, { element_index: 0, snapshot_id: 'snapshot' },
    { element_index: -1, snapshot_id: 'snapshot' }, { button: 'other' }, { clicks: 4 },
    { modifier: 'super+shift' }, { x: Infinity },
  ],
  type_text: [{ text: '' }, { text: 'a'.repeat(4001) }, { element_index: -1 }, { verify: 'true' }],
  press_key: [{ key: 'super++a' }, { key: 'shift+shift+a' }, { key: 'cmd+a' }, { key: 'f25' }, { key: ' super+a' }],
  scroll: [{ direction: 'diagonal' }, { pages: 0 }, { pages: 20.01 }, { element_index: 0 }],
  wait_for: [
    { interval_ms: 349 }, { interval_ms: 2001 }, { interval_ms: 500.5 }, { timeout_ms: 499 }, { timeout_ms: 30001 },
    { match: { kind: 'regex', pattern: 'a' } }, { match: { ...match, pattern: '' } },
    { match: { ...match, pattern: 'a'.repeat(201) } }, { match: { ...match, extra: true } },
  ],
  release: [{ session_id: 'other' }, { sessionId: 'other' }, { app_id: target.app_id }],
  status: [{ session_id: 'other' }, { sessionId: 'other' }],
};

test('all ten tool contracts accept valid input and reject invalid or unknown fields', () => {
  assert.deepEqual(Object.keys(ToolSchemas), Object.keys(valid));
  for (const [tool, params] of Object.entries(valid)) {
    const schema = ToolSchemas[tool];
    assert.ok(schema.safeParse(params).success, tool);
    for (const override of invalid[tool]) {
      assert.equal(schema.safeParse({ ...params, ...override }).success, false, `${tool} ${JSON.stringify(override)}`);
    }
    for (const key of ['batch_js', 'code', 'eval', 'extra']) {
      assert.equal(schema.safeParse({ ...params, [key]: 'ignored?' }).success, false, `${tool} ${key}`);
    }
    if (Object.hasOwn(params, 'app_id')) {
      for (const app_id of ['TextEdit', '*', 'com.apple.*', '/Applications/TextEdit.app', 'com.apple.TextEdit\n']) {
        assert.equal(schema.safeParse({ ...params, app_id }).success, false, `${tool} ${app_id}`);
      }
    }
  }

  assert.ok(BundleIdSchema.safeParse('io.example.my-app').success);
  assert.ok(BundleIdSchema.safeParse(`a.${'b'.repeat(253)}`).success);
  assert.equal(BundleIdSchema.safeParse(`a.${'b'.repeat(254)}`).success, false);
  assert.ok(ToolSchemas.list_apps.safeParse({ include_denied: false }).success);
  assert.equal(parseToolArgs('inspect_app', target).max_lines, 400);
  assert.equal(parseToolArgs('scroll', valid.scroll).pages, 1);
  assert.equal(parseToolArgs('scroll', { ...valid.scroll, pages: 0.5 }).pages, 0.5);
  assert.equal(parseToolArgs('wait_for', valid.wait_for).timeout_ms, 5000);
  assert.equal(parseToolArgs('wait_for', valid.wait_for).interval_ms, 500);
  assert.equal(parseToolArgs('wait_for', { ...valid.wait_for, interval_ms: 350 }).interval_ms, 350);
  for (const tool of ['batch_js', 'js', '__proto__', 'constructor']) {
    assert.throws(() => parseToolArgs(tool, {}), { code: 'UNSUPPORTED_CAPABILITY' });
  }
});

test('element operations require a bounded nonempty snapshot ID', () => {
  const indexed = {
    click: { ...target, element_index: 0 },
    type_text: { ...target, text: 'hello', element_index: 0 },
    scroll: { ...target, direction: 'down', element_index: 0 },
  };
  for (const [tool, args] of Object.entries(indexed)) {
    assert.throws(() => parseToolArgs(tool, args), { code: 'INVALID_PARAMS' });
    for (const snapshot_id of ['', ' \t\n', 'a'.repeat(129)]) {
      assert.throws(() => parseToolArgs(tool, { ...args, snapshot_id }), { code: 'INVALID_PARAMS' });
    }
    const snapshotId = 'a'.repeat(128);
    assert.equal(parseToolArgs(tool, { ...args, snapshot_id: ` ${snapshotId} ` }).snapshot_id, snapshotId);
  }
  assert.throws(() => parseToolArgs('click', { ...target, x: 0, y: 0, snapshot_id: '' }), { code: 'INVALID_PARAMS' });
});

test('click and scroll allow only complete, mutually exclusive locators', () => {
  const fields = Object.entries({ x: 0, y: 0, element_index: 0, snapshot_id: 'current' });
  for (let mask = 0; mask < 2 ** fields.length; mask++) {
    const locator = Object.fromEntries(fields.filter((_, index) => mask & (1 << index)));
    const keys = Object.keys(locator).join(',');
    const complete = keys === 'x,y' || keys === 'element_index,snapshot_id';
    assert.equal(ToolSchemas.click.safeParse({ ...target, ...locator }).success, complete, keys);
    assert.equal(ToolSchemas.scroll.safeParse({ ...valid.scroll, ...locator }).success,
      complete || keys === '', keys);
  }
});

test('system shortcuts are rejected even with alternate modifier order or casing', () => {
  const addedShortcuts = ['alt+super+q', 'alt+CTRL+super+Q', 'shift+ctrl+super+q',
    'shift+super+3', 'super+shift+4', 'SHIFT+SUPER+5'];
  for (const key of [...FORBIDDEN_SHORTCUTS, ...addedShortcuts, 'ALT+Super+Esc', 'shift+super+q', 'super+ctrl+q']) {
    assert.throws(() => parseToolArgs('press_key', { ...target, key }), { code: 'FORBIDDEN_SHORTCUT' });
  }
  assert.equal(parseToolArgs('press_key', valid.press_key).key, 'super+shift+a');
  assert.equal(parseToolArgs('press_key', { ...target, key: 'Return' }).key, 'enter');
  assert.equal(parseToolArgs('press_key', { ...target, key: 'f12' }).key, 'f12');
});

test('daemon validates the tool and admin channels independently', () => {
  const request = {
    id: 1, method: 'tool.call', clientName: 'Local Client-1', clientPid: 42,
    params: { tool: 'status', args: {} },
  };
  assert.deepEqual(parseDaemonRequest('tool', request), request);
  assert.throws(() => parseDaemonRequest('admin', request), { code: 'INVALID_PARAMS' });
  assert.equal(ToolRpcSchema.safeParse({ ...request, clientName: 'line\nfeed' }).success, false);
  assert.equal(ToolRpcSchema.safeParse({ ...request, clientName: 'a'.repeat(81) }).success, false);
  assert.equal(ToolRpcSchema.safeParse({ ...request, clientPid: 0 }).success, false);
  assert.equal(ToolRpcSchema.safeParse({ ...request, sessionId: 'other' }).success, false);
  assert.equal(ToolRpcSchema.safeParse({ ...request, params: { ...request.params, session_id: 'other' } }).success, false);
  assert.equal(ToolRpcSchema.safeParse({ ...request, params: { tool: 'batch_js', args: {} } }).success, false);
  assert.throws(() => parseDaemonRequest('tool', { ...request, params: { tool: 'batch_js', args: {} } }),
    { code: 'UNSUPPORTED_CAPABILITY' });
  assert.throws(() => parseDaemonRequest('tool', {
    ...request, params: { tool: 'press_key', args: { ...target, key: 'super+q' } },
  }), { code: 'FORBIDDEN_SHORTCUT' });

  const adminCalls = {
    'admin.stop': {}, 'admin.status': {}, 'admin.policy.show': {},
    'admin.policy.set': { ...target, access: 'read-only', screenshot: true }, 'admin.policy.remove': target,
  };
  for (const [method, params] of Object.entries(adminCalls)) {
    const adminRequest = { id: 'admin-1', method, params };
    assert.deepEqual(parseDaemonRequest('admin', adminRequest), adminRequest);
    assert.throws(() => parseDaemonRequest('tool', adminRequest), { code: 'INVALID_PARAMS' });
    assert.equal(AdminRpcSchema.safeParse({ ...adminRequest, params: { ...params, session_id: 'other' } }).success, false);
  }
  assert.equal(AdminRpcSchema.safeParse({ id: 2, method: 'admin.policy.unknown', params: {} }).success, false);
});

test('session ownership comes from the connection even when diagnostic metadata matches', () => {
  const sessions = createConnectionSessions();
  const a = {};
  const b = {};
  const metadata = { clientName: 'same client', clientPid: 123 };
  const first = sessions.bind(a, metadata);
  const second = sessions.bind(b, metadata);
  assert.equal(sessions.get(a), first);
  assert.equal(sessions.bind(a, { clientPid: 456 }), first);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.throws(() => sessions.bind({}, { ...metadata, sessionId: first.sessionId }), { code: 'INVALID_PARAMS' });
  assert.equal(sessions.get(first.sessionId), undefined);
  assert.equal(sessions.unbind(a), true);
  assert.equal(sessions.get(a), undefined);
  assert.equal(sessions.get(b), second);
  assert.notEqual(sessions.bind(a).sessionId, first.sessionId);
});

test('structured error codes expose their retry and queue behavior', () => {
  for (const [code, classification] of Object.entries(ERROR_CLASSIFICATIONS)) {
    const error = new SkyCuError(code);
    assert.ok(error instanceof Error);
    assert.equal(error.code, code);
    assert.equal(error.retryable, classification.retryable);
    assert.equal(error.clearsQueue, classification.clearsQueue);
  }
  assert.equal(new SkyCuError('OUTCOME_UNKNOWN').retryable, false);
  const interruption = new SkyCuError('USER_INTERRUPTED');
  assert.equal(interruption.retryable, false);
  assert.equal(interruption.clearsQueue, true);
  assert.equal(new SkyCuError('QUEUE_FULL').retryable, true);
  assert.throws(() => new SkyCuError('UNKNOWN'));
});

test('release results distinguish clean, residual and unknown observations', () => {
  const summary = { protocolEnded: true, processExited: true, ownershipVerified: false, reason: 'observed' };
  for (const observation of ['clean', 'residual_detected', 'unknown']) {
    assert.deepEqual(ReleaseResultSchema.parse({ ...summary, observation }), { ...summary, observation });
  }
  for (const override of [{ observation: 'done' }, { reason: undefined }, { processExited: 'true' }, { extra: true },
    ...['', 'raw error', 'raw\nerror', 'trailing-newline\n', 'a'.repeat(129)].map((reason) => ({ reason }))]) {
    assert.equal(ReleaseResultSchema.safeParse({ ...summary, observation: 'unknown', ...override }).success, false);
  }
});
