import assert from 'node:assert/strict';
import test from 'node:test';
import { parseToolArgs } from '../src/protocol.mjs';
import { createSnapshots } from '../src/tools/snapshots.mjs';

const binding = { sessionId: 'A', appId: 'test.app', runtimeGeneration: 1 };
const stale = { code: 'STALE_SNAPSHOT' };

test('only the most recent immutable observation per session validates all four fields', () => {
  const snapshots = createSnapshots();
  const first = snapshots.issue(binding);
  assert.ok(Object.isFrozen(first));
  assert.ok(first.createdAt <= Date.now());
  assert.equal(snapshots.validate(first), first);
  parseToolArgs('click', { app_id: binding.appId, snapshot_id: first.snapshotId, element_index: 0 });
  for (const changed of [{ snapshotId: '' }, { sessionId: 'B' }, { appId: 'test.other' }, { runtimeGeneration: 2 }]) {
    assert.throws(() => snapshots.validate({ ...first, ...changed }), stale);
  }
  const second = snapshots.issue(binding);
  assert.notEqual(first.snapshotId, second.snapshotId);
  assert.throws(() => snapshots.validate(first), stale);
  assert.equal(snapshots.validate(second), second);
});

test('disconnect only invalidates its session, reset or shutdown invalidates all', () => {
  const snapshots = createSnapshots();
  const a = snapshots.issue(binding);
  const b = snapshots.issue({ ...binding, sessionId: 'B' });
  snapshots.invalidateSession('A');
  assert.throws(() => snapshots.validate(a), stale);
  assert.equal(snapshots.validate(b), b);
  const next = snapshots.issue(binding);
  snapshots.invalidateAll();
  for (const old of [next, b]) assert.throws(() => snapshots.validate(old), stale);
});
