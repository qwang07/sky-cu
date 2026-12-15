import { isDeepStrictEqual } from 'node:util';
import { evaluateElicitation } from '../policy.mjs';
import { BundleIdSchema } from '../protocol.mjs';

function decide(request, call, bundleId, getPolicySnapshot) {
  if (!call) return { reason: 'no_active_call' };
  if (!Number.isSafeInteger(call.childGeneration) || call.childGeneration < 1
    || request?.generation !== call.childGeneration) return { reason: 'generation_mismatch' };
  const params = request.params;
  if (!call.threadId || params?.threadId !== call.threadId) return { reason: 'thread_mismatch' };
  if (call.serverName !== 'cua_repl' || params.serverName !== call.serverName) return { reason: 'server_mismatch' };
  if (request.method !== 'mcpServer/elicitation/request' || !['form', 'openai/form'].includes(params.mode)
    || !isDeepStrictEqual(params.requestedSchema, { type: 'object', properties: {} })) {
    return { reason: 'unknown_form' };
  }
  if (!bundleId) return { reason: 'invalid_bundle_id' };
  try {
    return evaluateElicitation({
      policySnapshot: getPolicySnapshot(), expectedBundleId: call.expectedBundleId,
      elicitationBundleId: bundleId, tool: call.tool, requiredTools: call.requiredTools,
      policyVersionAtDispatch: call.policyVersionAtDispatch,
    });
  } catch {
    return { reason: 'policy_corrupt' };
  }
}

export function handleElicitationRequest({ request, activeCall, getPolicySnapshot, onAudit }) {
  const bundleId = BundleIdSchema.safeParse(request?.params?._meta?.tool_params?.app).data;
  const result = decide(request, activeCall, bundleId, getPolicySnapshot);
  const decision = result.action === 'accept' ? 'accept' : 'cancel';
  const event = { bundleId, decision, reason: result.reason ?? 'allowed', at: new Date().toISOString() };
  try {
    onAudit?.(event);
  } catch {
    return { action: 'cancel' };
  }
  return decision === 'accept' ? { action: 'accept', content: {} } : { action: 'cancel' };
}
