import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateAccess, evaluateElicitation, filterAllowedRunningApps, loadPolicy,
  removePolicyApp, setPolicyApp, showPolicy, writePolicyAtomic,
} from '../src/policy.mjs';

const denied = 'com.example.denied';
const readOnly = 'com.apple.TextEdit';
const readWithImage = 'com.example.reader';
const interactive = 'com.apple.calculator';
const interactiveNoImage = 'com.example.editor';
const unconfigured = 'com.example.unconfigured';
const policy = {
  version: 1,
  apps: {
    [denied]: { access: 'deny', screenshot: true },
    [readOnly]: { access: 'read-only' },
    [readWithImage]: { access: 'read-only', screenshot: true },
    [interactive]: { access: 'interactive' },
    [interactiveNoImage]: { access: 'interactive', screenshot: false },
  },
};

const allTools = ['list_apps', 'inspect_app', 'screenshot', 'click', 'type_text', 'press_key', 'scroll',
  'wait_for', 'release', 'status'];

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-cu-policy-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  return path.join(directory, 'policy.json');
}

test('a missing policy grants no application access', (t) => {
  const policyPath = fixture(t);
  const policySnapshot = loadPolicy(policyPath);
  assert.equal(policySnapshot.status, 'missing');
  assert.deepEqual(showPolicy(policySnapshot), { version: 1, apps: {} });
  for (const tool of allTools) {
    const access = evaluateAccess({ policySnapshot, tool, appId: interactive });
    if (['list_apps', 'release', 'status'].includes(tool)) {
      assert.deepEqual(access, { allowed: true });
    } else {
      assert.deepEqual(access, { allowed: false, errorCode: 'POLICY_DENIED', reason: 'not_configured' });
    }
  }
  assert.deepEqual(filterAllowedRunningApps(policySnapshot, [{ id: interactive, isRunning: true }]), []);
  assert.equal(loadPolicy(path.join(path.dirname(policyPath), 'missing-parent', 'policy.json')).status, 'missing');
});

test('corrupt policy contents fail closed while allowing release', (t) => {
  const policyPath = fixture(t);
  const corrupt = [
    '{invalid',
    '{"version":2,"apps":{}}',
    '{"version":1,"apps":{},"allow-all":true}',
    '{"version":1,"apps":[]}',
    '{"version":1,"apps":{"TextEdit":{"access":"interactive"}}}',
    '{"version":1,"apps":{"com.apple.*":{"access":"interactive"}}}',
    '{"version":1,"apps":{"__proto__":{"access":"interactive"}}}',
    '{"version":1,"apps":{"com.apple.TextEdit":{"access":"allow"}}}',
    '{"version":1,"apps":{"com.apple.TextEdit":{"access":"read-only","screenshot":1}}}',
    '{"version":1,"apps":{"com.apple.TextEdit":{"access":"read-only","unknown":false}}}',
  ];
  for (const contents of corrupt) {
    fs.writeFileSync(policyPath, contents, { mode: 0o600 });
    const policySnapshot = loadPolicy(policyPath);
    assert.equal(policySnapshot.status, 'corrupt', contents);
    assert.equal(policySnapshot.fingerprint, createHash('sha256').update(contents).digest('hex'));
    for (const tool of allTools) {
      const access = evaluateAccess({ policySnapshot, tool, appId: interactive, skyPolicyDecision: 'allowed',
        elicitationApproved: true });
      if (tool === 'release') {
        assert.deepEqual(access, { allowed: true });
      } else {
        assert.deepEqual(access, { allowed: false, errorCode: 'POLICY_CORRUPT', reason: 'policy_corrupt' }, tool);
      }
    }
    assert.deepEqual(evaluateAccess({ policySnapshot, tool: 'release', skyPolicyDecision: 'denied',
      elicitationApproved: false }), { allowed: true });
    assert.deepEqual(filterAllowedRunningApps(policySnapshot, [{ id: interactive, isRunning: true }]), []);
    assert.equal(showPolicy(policySnapshot), undefined);
  }
});

test('a policy with unsafe permissions, a symlink or a non-file location fails closed', (t) => {
  const policyPath = fixture(t);
  writePolicyAtomic(policyPath, policy);
  for (const mode of [0o644, 0o666, 0o700, 0o200, 0o000]) {
    fs.chmodSync(policyPath, mode);
    const policySnapshot = loadPolicy(policyPath);
    assert.equal(evaluateAccess({ policySnapshot, tool: 'status' }).errorCode, 'POLICY_CORRUPT');
  }
  fs.chmodSync(policyPath, 0o400);
  assert.equal(loadPolicy(policyPath).status, 'ready');

  const link = path.join(path.dirname(policyPath), 'alias.json');
  fs.symlinkSync(policyPath, link);
  assert.equal(loadPolicy(link).status, 'corrupt');
  fs.symlinkSync(path.join(path.dirname(policyPath), 'missing'), `${link}.missing`);
  assert.equal(loadPolicy(`${link}.missing`).status, 'corrupt');
  assert.equal(loadPolicy(path.dirname(policyPath)).status, 'corrupt');
});

test('policy loading rejects a symlink, writable or foreign-owned parent directory', (t) => {
  const root = path.dirname(fixture(t));
  const parent = path.join(root, 'config');
  const policyPath = path.join(parent, 'policy.json');
  writePolicyAtomic(policyPath, policy);
  fs.chmodSync(parent, 0o755);
  assert.equal(loadPolicy(policyPath).status, 'ready');
  for (const mode of [0o720, 0o702]) {
    fs.chmodSync(parent, mode);
    assert.equal(loadPolicy(policyPath).status, 'corrupt');
    assert.equal(loadPolicy(path.join(parent, 'absent.json')).status, 'corrupt');
  }
  fs.chmodSync(parent, 0o700);

  const alias = path.join(root, 'link');
  fs.symlinkSync(parent, alias, 'dir');
  assert.equal(loadPolicy(path.join(alias, 'policy.json')).status, 'corrupt');
  fs.symlinkSync(path.join(root, 'absent'), `${alias}-dangling`, 'dir');
  assert.equal(loadPolicy(path.join(`${alias}-dangling`, 'policy.json')).status, 'corrupt');

  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = lstatSync(file, options);
    if (file === parent) stat.uid = process.getuid() + 1;
    return stat;
  });
  assert.equal(loadPolicy(policyPath).status, 'corrupt');
});

test('the local permission matrix intersects app access, screenshots, Sky policy and elicitation', (t) => {
  const policyPath = fixture(t);
  writePolicyAtomic(policyPath, policy);
  const policySnapshot = loadPolicy(policyPath);
  const appIds = [denied, readOnly, readWithImage, interactive, interactiveNoImage, unconfigured, 'com.apple.textedit'];
  const matrix = {
    inspect_app: [false, true, true, true, true, false, false],
    wait_for: [false, true, true, true, true, false, false],
    screenshot: [false, false, true, true, false, false, false],
    click: [false, false, false, true, true, false, false],
    type_text: [false, false, false, true, true, false, false],
    press_key: [false, false, false, true, true, false, false],
    scroll: [false, false, false, true, true, false, false],
  };
  for (const [tool, expected] of Object.entries(matrix)) {
    assert.deepEqual(appIds.map((appId) => evaluateAccess({ policySnapshot, tool, appId }).allowed), expected, tool);
  }
  const input = { policySnapshot, tool: 'click', appId: interactive };
  assert.equal(evaluateAccess({ ...input, skyPolicyDecision: 'allowed', elicitationApproved: true }).allowed, true);
  for (const skyPolicyDecision of ['denied', 'forbidden', 'other']) {
    assert.equal(evaluateAccess({ ...input, skyPolicyDecision, elicitationApproved: true }).errorCode, 'POLICY_DENIED');
  }
  assert.equal(evaluateAccess({ ...input, elicitationApproved: false }).errorCode, 'APPROVAL_REQUIRED');
  assert.equal(evaluateAccess({ ...input, appId: readOnly, skyPolicyDecision: 'allowed',
    elicitationApproved: true }).errorCode, 'POLICY_DENIED');
  for (const tool of ['batch_js', 'js', '__proto__', 'toString']) {
    assert.equal(evaluateAccess({ ...input, tool }).errorCode, 'UNSUPPORTED_CAPABILITY');
  }
});

test('running apps are filtered by exact bundle ID and projected onto public fields', (t) => {
  const policyPath = fixture(t);
  writePolicyAtomic(policyPath, policy);
  const policySnapshot = loadPolicy(policyPath);
  assert.deepEqual(filterAllowedRunningApps(policySnapshot, [
    { id: readOnly, isRunning: true, displayName: 'TextEdit', useCount: 10, lastUsedDate: 'sensitive', windowTitle: 'private' },
    { id: interactive, isRunning: false, name: 'Calculator' },
    { id: interactiveNoImage, isRunning: 1 },
    { id: denied, isRunning: true },
    { id: unconfigured, isRunning: true },
    { id: 'TextEdit', isRunning: true },
    { id: unconfigured, bundleId: interactive, isRunning: true },
    { bundleId: interactive, isRunning: true, name: 'Calculator', useCount: 5 },
    null,
  ]), [
    { id: readOnly, displayName: 'TextEdit', isRunning: true },
    { bundleId: interactive, name: 'Calculator', isRunning: true },
  ]);
});

test('an elicitation can only approve the dispatched app and policy version once', (t) => {
  const policyPath = fixture(t);
  writePolicyAtomic(policyPath, policy);
  const dispatched = loadPolicy(policyPath);
  const input = {
    policySnapshot: dispatched, tool: 'click', expectedBundleId: interactive,
    elicitationBundleId: interactive, policyVersionAtDispatch: dispatched.version,
  };
  assert.deepEqual(evaluateElicitation(input), { action: 'accept', content: {} });
  assert.deepEqual(evaluateElicitation({ ...input, elicitationBundleId: readOnly }),
    { action: 'cancel', reason: 'bundle_id_mismatch' });
  assert.equal(evaluateElicitation({ ...input, tool: 'list_apps' }).action, 'cancel');
  assert.equal(evaluateElicitation({ ...input, tool: 'js' }).action, 'cancel');

  const sameContents = loadPolicy(policyPath);
  assert.equal(sameContents.version, dispatched.version + 1);
  assert.equal(sameContents.fingerprint, dispatched.fingerprint);
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: sameContents }),
    { action: 'cancel', reason: 'policy_version_changed' });

  writePolicyAtomic(policyPath, removePolicyApp(policy, interactive));
  const revoked = loadPolicy(policyPath);
  assert.equal(revoked.version, sameContents.version + 1);
  assert.notEqual(revoked.fingerprint, dispatched.fingerprint);
  assert.equal(evaluateElicitation({ ...input, policySnapshot: revoked }).action, 'cancel');
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: revoked, policyVersionAtDispatch: revoked.version }),
    { action: 'cancel', reason: 'not_configured' });

  fs.writeFileSync(policyPath, '{');
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: loadPolicy(policyPath) }),
    { action: 'cancel', reason: 'policy_corrupt' });
});

test('elicitation rejects missing or invalid policy versions even when both values match', (t) => {
  const policyPath = fixture(t);
  writePolicyAtomic(policyPath, policy);
  const dispatched = loadPolicy(policyPath);
  const input = { tool: 'click', expectedBundleId: interactive, elicitationBundleId: interactive };
  const { version, ...unversioned } = dispatched;
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: dispatched }),
    { action: 'cancel', reason: 'policy_version_changed' });
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: unversioned, policyVersionAtDispatch: version }),
    { action: 'cancel', reason: 'policy_corrupt' });
  assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: unversioned }),
    { action: 'cancel', reason: 'policy_corrupt' });
  for (const invalid of [0, -1, 1.5, Infinity, String(version), null]) {
    assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: { ...dispatched, version: invalid },
      policyVersionAtDispatch: invalid }), { action: 'cancel', reason: 'policy_corrupt' });
    assert.deepEqual(evaluateElicitation({ ...input, policySnapshot: dispatched, policyVersionAtDispatch: invalid }),
      { action: 'cancel', reason: 'policy_version_changed' });
  }
});

test('policy set and remove are pure, and atomic writes replace a 0600 policy file', (t) => {
  const policyPath = fixture(t);
  const created = setPolicyApp(policy, unconfigured, { access: 'read-only', screenshot: true });
  assert.equal(policy.apps[unconfigured], undefined);
  const updated = removePolicyApp(created, interactive);
  assert.equal(created.apps[interactive].access, 'interactive');
  assert.equal(updated.apps[interactive], undefined);
  assert.throws(() => setPolicyApp(policy, '*', { access: 'interactive' }));
  assert.throws(() => removePolicyApp(policy, 'TextEdit'));

  writePolicyAtomic(policyPath, created);
  const first = fs.statSync(policyPath);
  assert.equal(first.mode & 0o777, 0o600);
  assert.throws(() => writePolicyAtomic(policyPath, { ...updated, extra: true }));
  assert.equal(fs.statSync(policyPath).ino, first.ino);
  writePolicyAtomic(policyPath, updated);
  const second = fs.statSync(policyPath);
  assert.notEqual(second.ino, first.ino);
  assert.equal(second.mode & 0o777, 0o600);
  assert.deepEqual(showPolicy(loadPolicy(policyPath)), updated);
  assert.deepEqual(fs.readdirSync(path.dirname(policyPath)), ['policy.json']);
});

test('batch evaluates every required permission before Sky and elicitation, rejecting invalid lists', () => {
  const policySnapshot = { ...policy, status: 'ready' };
  const check = (appId, requiredTools, extra) => evaluateAccess({ policySnapshot, tool: 'batch', appId, requiredTools, ...extra });
  for (const tools of [undefined, null, [], 'click', [null], ['click', 'sleep'], ['batch'], ['status'],
    ['wait_for'], ['list_apps'], ['release'], ['js'], Array(1)]) assert.equal(check(interactive, tools).allowed, false);
  assert.equal(check(unconfigured, ['inspect_app']).reason, 'not_configured');
  assert.equal(check(denied, ['inspect_app']).reason, 'app_denied');
  assert.equal(check(readOnly, ['inspect_app', 'scroll']).reason, 'interactive_required');
  assert.equal(check(interactiveNoImage, ['press_key', 'screenshot'], { elicitationApproved: false }).reason, 'screenshot_denied');
  assert.equal(check(readWithImage, ['screenshot', 'inspect_app']).allowed, true);
  assert.equal(check(interactive, ['type_text'], { skyPolicyDecision: 'denied' }).reason, 'sky_policy_denied');
  assert.equal(check(interactive, ['click'], { elicitationApproved: false }).errorCode, 'APPROVAL_REQUIRED');
});
