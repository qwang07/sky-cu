import { observeSkyResiduals } from './platform/macos/observe.mjs';
import { ReleaseResultSchema, ShortIdentifierSchema } from './protocol.mjs';

async function bounded(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      operation(),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function executeProtocolRelease({
  client, threadId, turnId, touchedApps = [], reason = 'Stop', observeFn = observeSkyResiduals,
  terminateProcessGroup = () => client.terminateProcessGroup(), timeoutMs = 1000, observeTimeoutMs = 9000,
}) {
  const generation = client?.generation;
  const sameChild = () => client?.generation === generation && (!client?.threadId || client.threadId === threadId);
  let protocolEnded = false;
  if (threadId && turnId && client && !client.dirty && sameChild()) {
    const ack = await bounded(() => client.callTool('turn_ended', {
      hook_event_name: ShortIdentifierSchema.safeParse(reason).data ?? 'Stop', session_id: threadId, turn_id: turnId,
    }, { timeoutMs }), timeoutMs);
    protocolEnded = ack?.isError === false;
  }
  const processExited = sameChild() && await bounded(terminateProcessGroup, 2000) === true;
  // Neither touchedApps nor a visible cursor proves ownership of shared desktop state.
  const observed = await bounded(() => observeFn({ touchedApps }), observeTimeoutMs);
  const result = ReleaseResultSchema.safeParse({
    protocolEnded, processExited, observation: observed?.observation,
    ownershipVerified: observed?.ownershipVerified, reason: observed?.reason,
  });
  return result.success ? result.data : ReleaseResultSchema.parse({
    protocolEnded, processExited, observation: 'unknown', ownershipVerified: false, reason: 'observation_failed',
  });
}
