import { randomBytes } from 'node:crypto';
import { SkyCuError } from '../protocol.mjs';

export function createSnapshots() {
  const current = new Map();
  let sequence = 0;
  return {
    issue({ sessionId, appId, runtimeGeneration }) {
      const snapshotId = `snap-${++sequence}-${randomBytes(8).toString('hex')}`;
      const snapshot = Object.freeze({ snapshotId, sessionId, appId, runtimeGeneration, createdAt: Date.now() });
      current.set(sessionId, snapshot);
      return snapshot;
    },
    validate({ snapshotId, sessionId, appId, runtimeGeneration }) {
      const snapshot = current.get(sessionId);
      if (!snapshot || snapshot.snapshotId !== snapshotId || snapshot.appId !== appId
        || snapshot.runtimeGeneration !== runtimeGeneration) throw new SkyCuError('STALE_SNAPSHOT');
      return snapshot;
    },
    invalidateSession(sessionId) { current.delete(sessionId); },
    invalidateAll() { current.clear(); },
  };
}
