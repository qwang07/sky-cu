import assert from 'node:assert/strict';
import test from 'node:test';
import { handleElicitationRequest } from '../src/codex/elicitation.mjs';

const app = 'com.apple.calculator';
const policy = { status: 'ready', version: 3, apps: { [app]: { access: 'interactive' } } };

function fixture() {
  const events = [];
  return {
    request: {
      id: 0, generation: 2, method: 'mcpServer/elicitation/request',
      params: {
        mode: 'form', threadId: 'thread', turnId: null, serverName: 'cua_repl',
        requestedSchema: { type: 'object', properties: {} }, message: 'private ' + app,
        _meta: { tool_params: { app }, tool_params_display: [{ value: app }], persist: ['always'] },
      },
    },
    activeCall: {
      childGeneration: 2, threadId: 'thread', serverName: 'cua_repl', expectedBundleId: app,
      tool: 'click', policyVersionAtDispatch: 3,
    },
    getPolicySnapshot: () => policy,
    onAudit: (event) => events.push(event),
    events,
  };
}

test('known forms allow exactly once with null or omitted turnId', () => {
  for (const mode of ['form', 'openai/form']) {
    const options = fixture();
    options.request.params.mode = mode;
    if (mode === 'openai/form') delete options.request.params.turnId;
    assert.deepEqual(handleElicitationRequest(options), { action: 'accept', content: {} });
    const [event] = options.events;
    assert.equal(event.decision, 'accept');
    assert.equal(event.bundleId, app);
    assert.equal(new Date(event.at).toISOString(), event.at);
    assert.deepEqual(Object.keys(event).sort(), ['at', 'bundleId', 'decision', 'reason']);
  }
});

test('unbound, late, malformed, ambiguous or unauthorized requests cancel with sanitized audit', () => {
  for (const mutate of [
    (o) => { o.activeCall = null; },
    (o) => { o.request.generation++; },
    (o) => { delete o.request.generation; },
    (o) => { o.request.params.serverName = 'other'; },
    (o) => { o.request.params.threadId = 'other'; },
    (o) => { o.request.params.mode = 'url'; },
    (o) => { o.request.params.requestedSchema.properties.password = {}; },
    (o) => { o.request.params.requestedSchema.extra = true; },
    (o) => { o.request.params._meta.tool_params.app = 'com.apple.TextEdit'; },
    (o) => { o.request.params._meta.tool_params.app = 'private display'; },
    (o) => { delete o.request.params._meta.tool_params; },
    (o) => { o.getPolicySnapshot = () => ({ ...policy, status: 'corrupt' }); },
    (o) => { o.getPolicySnapshot = () => ({ ...policy, version: 4 }); },
    (o) => { o.getPolicySnapshot = () => ({ ...policy, apps: { [app]: { access: 'read-only' } } }); },
    (o) => { o.getPolicySnapshot = () => { throw new Error('private'); }; },
  ]) {
    const options = fixture();
    mutate(options);
    assert.deepEqual(handleElicitationRequest(options), { action: 'cancel' });
    assert.equal(options.events.length, 1);
    assert.equal(options.events[0].decision, 'cancel');
    assert.ok(options.events[0].reason);
    assert.doesNotMatch(JSON.stringify(options.events), /private|password|always/);
  }
});

test('batch permissions come only from the active call, never the elicitation request', () => {
  const options = fixture();
  options.activeCall.tool = 'batch';
  options.getPolicySnapshot = () => ({ ...policy, apps: { [app]: { access: 'read-only' } } });
  options.request.params.requiredTools = ['inspect_app'];
  options.request.params._meta.tool_params.requiredTools = ['inspect_app'];
  for (const requiredTools of [undefined, [], ['inspect_app', 'click'], ['screenshot']]) {
    options.activeCall.requiredTools = requiredTools;
    assert.equal(handleElicitationRequest(options).action, 'cancel');
  }
  options.activeCall.requiredTools = ['inspect_app'];
  assert.equal(handleElicitationRequest(options).action, 'accept');
});
