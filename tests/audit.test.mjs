import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAuditLog, isToolAllowedWhenAuditDegraded } from '../src/audit.mjs';
import { ToolSchemas } from '../src/protocol.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-audit-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  return directory;
}

test('audit JSONL contains only allowed metadata, including within a release summary', (t) => {
  const directory = path.join(fixture(t), 'state');
  const auditLogPath = path.join(directory, 'audit.jsonl');
  const audit = createAuditLog(auditLogPath);
  const releaseSummary = {
    protocolEnded: true, processExited: true, observation: 'residual_detected', ownershipVerified: false,
    reason: 'cursor_visible',
  };
  const allowed = {
    ts: '2026-12-15T00:00:00.000Z', event: 'tool_finished', sessionId: 'session-a', clientName: 'Local Client',
    clientPid: 123, appId: 'com.apple.calculator', tool: 'release', policyVersion: 2, decision: 'allowed',
    reason: 'session_released', errorCode: 'OUTCOME_UNKNOWN', nativeError: 'SkyComputerUseError',
    durationMs: 2.5, releaseSummary,
  };
  const discarded = Object.fromEntries(['text', 'axTree', 'screenshot', 'rawError', 'stderr', 'prompt', 'windowTitle']
    .map((key) => [key, `private-${key}`]));
  assert.deepEqual(audit.record({ ...allowed, ...discarded, releaseSummary: { ...releaseSummary, ...discarded } }), { ok: true });
  assert.deepEqual(audit.record({ event: 'another_event', reason: { prompt: 'private-reason' },
    releaseSummary: { observation: { screenshot: 'private-observation' }, processExited: false } }), { ok: true });
  assert.equal(audit.degraded, false);

  const content = fs.readFileSync(auditLogPath, 'utf8');
  assert.ok(content.endsWith('\n'));
  assert.doesNotMatch(content, /private-|axTree|screenshot|rawError|stderr|prompt|windowTitle|"text"/);
  const [first, second] = content.trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(first, allowed);
  assert.deepEqual(second, { ts: second.ts, event: 'another_event', releaseSummary: { processExited: false } });
  assert.equal(new Date(second.ts).toISOString(), second.ts);
  assert.equal(fs.statSync(auditLogPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
});

test('audit write failure marks degradation and only release and status remain allowed', (t) => {
  const invalidDirectory = path.join(fixture(t), 'not-a-directory');
  fs.writeFileSync(invalidDirectory, 'untouched');
  const audit = createAuditLog(path.join(invalidDirectory, 'audit.jsonl'));
  assert.equal(audit.degraded, false);
  assert.deepEqual(audit.record({ event: 'dispatched', tool: 'click' }), { ok: false, errorCode: 'AUDIT_UNAVAILABLE' });
  assert.equal(audit.degraded, true);
  assert.equal(fs.readFileSync(invalidDirectory, 'utf8'), 'untouched');
  assert.deepEqual(Object.keys(ToolSchemas).filter(isToolAllowedWhenAuditDegraded), ['release', 'status']);
  assert.equal(isToolAllowedWhenAuditDegraded('batch_js'), false);
});

test('audit drops invalid identifiers and replaces forged timestamps before writing', (t) => {
  const auditLogPath = path.join(fixture(t), 'audit.jsonl');
  const audit = createAuditLog(auditLogPath);
  const invalidIdentifiers = ['password secret', '原生错误', 'token\nsecret', 'private-secret\n', '', 'a'.repeat(129)];
  const invalidTimestamps = [
    'private timestamp', '2026-12-15T00:00:00Z\n', '2026-12-15T00:00:00+00:00',
    '2026-12-15T00:00Z', '2026-12-15T00:00:00.1234567Z', '2026-02-30T00:00:00Z',
  ];
  for (const value of invalidIdentifiers) {
    assert.deepEqual(audit.record({ event: value, decision: value, reason: value, sessionId: value, nativeError: value,
      releaseSummary: { protocolEnded: true, reason: value } }), { ok: true });
  }
  for (const ts of invalidTimestamps) assert.deepEqual(audit.record({ ts }), { ok: true });
  const valid = { ts: '2026-12-15T00:00:00.123456Z', reason: 'release.done:_-1' };
  assert.deepEqual(audit.record(valid), { ok: true });

  const content = fs.readFileSync(auditLogPath, 'utf8');
  assert.doesNotMatch(content, /secret|private timestamp/);
  const records = content.trimEnd().split('\n').map(JSON.parse);
  assert.equal(records.length, invalidIdentifiers.length + invalidTimestamps.length + 1);
  for (const [index, record] of records.slice(0, -1).entries()) {
    assert.equal(new Date(record.ts).toISOString(), record.ts);
    const expected = { ts: record.ts };
    if (index < invalidIdentifiers.length) expected.releaseSummary = { protocolEnded: true };
    assert.deepEqual(record, expected);
  }
  assert.deepEqual(records.at(-1), valid);
});

test('an exposed file or symlink cannot redirect or receive audit data', (t) => {
  const directory = fixture(t);
  const target = path.join(directory, 'target.jsonl');
  fs.writeFileSync(target, 'original\n', { mode: 0o600 });
  const symlink = path.join(directory, 'link.jsonl');
  fs.symlinkSync(target, symlink);
  const linkAudit = createAuditLog(symlink);
  assert.deepEqual(linkAudit.record({ event: 'status' }), { ok: false, errorCode: 'AUDIT_UNAVAILABLE' });

  fs.chmodSync(target, 0o644);
  const exposedAudit = createAuditLog(target);
  assert.deepEqual(exposedAudit.record({ event: 'status' }), { ok: false, errorCode: 'AUDIT_UNAVAILABLE' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
  fs.chmodSync(target, 0o600);
  assert.deepEqual(exposedAudit.record({ event: 'status' }), { ok: true });
  assert.equal(exposedAudit.degraded, true);
});

test('B9 batch audit accepts only bounded integer counts and omits inputs and observations', (t) => {
  const file = path.join(fixture(t), 'audit.jsonl');
  const audit = createAuditLog(file);
  for (const stepCount of [1, 20, 0, 21, 1.5, '2']) {
    audit.record({ tool: 'batch', stepCount, steps: ['secret'], observedDiff: 'secret', image: 'secret' });
  }
  const bytes = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(bytes, /secret|steps|observedDiff|image/);
  assert.deepEqual(bytes.trim().split('\n').map((line) => JSON.parse(line).stepCount), [1, 20, undefined, undefined, undefined, undefined]);
});
