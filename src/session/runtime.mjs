import { randomUUID } from 'node:crypto';
import { createAuditLog, isToolAllowedWhenAuditDegraded } from '../audit.mjs';
import { classifyToolError, CodexAppServerClient } from '../codex/app-server.mjs';
import { resolvePaths } from '../paths.mjs';
import { evaluateAccess, loadPolicy } from '../policy.mjs';
import { BundleIdSchema, RequiredToolsSchema, SkyCuError, ToolNameSchema, writeTools } from '../protocol.mjs';
import { executeProtocolRelease } from '../release.mjs';

const transitions = {
  NEW: ['STARTING', 'RELEASING'],
  STARTING: ['READY', 'DRAINING'],
  READY: ['EXECUTING', 'DRAINING', 'RELEASING'],
  EXECUTING: ['READY', 'DRAINING'],
  DRAINING: ['RELEASING'],
  RELEASING: ['CLOSED', 'QUARANTINED'],
  CLOSED: [],
  QUARANTINED: [],
};

let nextGeneration = 0;

function currentPolicy() {
  const { policyPath } = resolvePaths();
  let previous;
  return () => {
    const snapshot = loadPolicy(policyPath);
    if (snapshot.fingerprint !== previous?.fingerprint || snapshot.status !== previous?.status) previous = snapshot;
    return previous;
  };
}

function checkResult(result, blocked) {
  const error = result?.isError || result?.error ? classifyToolError(result) : null;
  if (error && error.code !== 'INTERNAL_ERROR') throw error;
  if (blocked) throw new SkyCuError('APPROVAL_REQUIRED', undefined, error?.nativeError);
  if (error || result?.isError !== false || !Array.isArray(result.content)) {
    throw new SkyCuError('INTERNAL_ERROR', undefined, error?.nativeError);
  }
}

export class SessionRuntime {
  #state = 'NEW';
  #client;
  #auditLog;
  #getPolicySnapshot;
  #onSessionTerminated;
  #releaseOptions;
  #sessionId = randomUUID();
  #turnId = randomUUID();
  #threadId;
  #childGeneration;
  #generation = 0;
  #touched = new Set();
  #starting;
  #release;
  #controller;
  #blocked = false;
  #auditFailed = false;

  constructor({
    client = new CodexAppServerClient(), auditLog = createAuditLog(), getPolicySnapshot = currentPolicy(),
    observeFn, terminateProcessGroup, onSessionTerminated,
  } = {}) {
    this.#client = client;
    this.#auditLog = auditLog;
    this.#getPolicySnapshot = getPolicySnapshot;
    this.#onSessionTerminated = onSessionTerminated;
    this.#releaseOptions = { observeFn, terminateProcessGroup };
  }

  get state() { return this.#state; }
  get runtimeGeneration() { return this.#generation; }
  get threadId() { return this.#threadId; }

  #record(event, fields = {}) {
    try {
      const result = this.#auditLog.record({ event, sessionId: this.#sessionId, ...fields });
      if (result?.ok === false) this.#auditFailed = true;
    } catch {
      this.#auditFailed = true;
    }
  }

  #transition(next) {
    if (!transitions[this.#state].includes(next)) throw new SkyCuError('INTERNAL_ERROR');
    this.#state = next;
    this.#record('state', { decision: next });
  }

  #require(state) {
    if (this.#state === state) return;
    const code = this.#state === 'QUARANTINED' ? 'RUNTIME_QUARANTINED'
      : this.#state === 'EXECUTING' ? 'QUEUE_FULL' : 'INTERNAL_ERROR';
    this.#record('rejected', { errorCode: code, reason: this.#state });
    throw new SkyCuError(code);
  }

  #onFault = ({ error, reason }) => {
    this.#record('runtime_fault', { errorCode: error.code, reason });
    // An executing call handles its own rejection, including write uncertainty.
    if (this.#state === 'READY') {
      this.#transition('DRAINING');
      this.release(reason);
    }
  };

  #onElicitation = ({ bundleId, decision, reason, at }) => {
    if (decision === 'cancel') this.#blocked = true;
    this.#record('elicitation', { appId: bundleId, decision, reason, ts: at });
    if (this.#auditFailed || this.#auditLog.degraded) {
      this.#blocked = true;
      throw new SkyCuError('AUDIT_UNAVAILABLE');
    }
  };

  async start() {
    const previousGeneration = this.#client.generation;
    this.#require('NEW');
    if (this.#client.busy) throw new SkyCuError('RUNTIME_QUARANTINED');
    this.#transition('STARTING');
    this.#client.on('fault', this.#onFault);
    this.#client.on('elicitation', this.#onElicitation);
    try {
      this.#controller = new AbortController();
      this.#starting = this.#client.start({ signal: this.#controller.signal });
      const { threadId, generation } = await this.#starting;
      this.#childGeneration = generation;
      this.#threadId = threadId;
      this.#generation = ++nextGeneration;
      if (this.#state !== 'STARTING' || this.#client.dirty) throw new SkyCuError('INTERNAL_ERROR');
      this.#transition('READY');
      return { threadId, runtimeGeneration: this.#generation };
    } catch (cause) {
      if (this.#client.generation > previousGeneration) {
        this.#childGeneration ??= this.#client.generation;
        this.#threadId ??= this.#client.threadId;
      }
      const error = cause instanceof SkyCuError ? cause : new SkyCuError('RUNTIME_INCOMPATIBLE');
      this.#record('start_failed', { errorCode: error.code });
      await this.release('start_failed');
      throw error;
    } finally {
      this.#controller = undefined;
    }
  }

  reset({ signal, timeoutMs } = {}) {
    return this.#execute({ tool: 'js_reset', signal, timeoutMs }, true);
  }

  // Internal entry point for trusted tool adapters. Never forward user-provided JS from daemon RPC.
  execute(options) {
    return this.#execute(options, false);
  }

  async #execute({
    tool, appId, code, title, isWrite = writeTools.includes(tool), timeoutMs = 30000, signal,
    requiredTools, stepCount, validateResult,
  }, reset) {
    this.#require('READY');
    const started = performance.now();
    const batch = tool === 'batch';
    let dispatched = false;
    let validating = false;
    let fields = {};
    try {
      if (batch) {
        const parsed = RequiredToolsSchema.safeParse(requiredTools);
        if (!parsed.success || typeof validateResult !== 'function'
          || isWrite !== parsed.data.some((name) => writeTools.includes(name))
          || (stepCount !== undefined && (!Number.isInteger(stepCount) || stepCount < 1 || stepCount > 20))) {
          throw new SkyCuError('INVALID_PARAMS');
        }
        requiredTools = Object.freeze(parsed.data);
      }
      if (!reset && (!ToolNameSchema.safeParse(tool).success || ['release', 'status'].includes(tool)
        || typeof code !== 'string' || (!batch && isWrite !== writeTools.includes(tool))
        || (validateResult !== undefined && typeof validateResult !== 'function'))) {
        throw new SkyCuError('INVALID_PARAMS');
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483000
        || signal?.aborted) throw new SkyCuError('INVALID_PARAMS');
      if (this.#childGeneration !== this.#client.generation || this.#client.dirty) {
        this.#transition('DRAINING');
        await this.release('child_changed');
        throw new SkyCuError('INTERNAL_ERROR');
      }
      const policySnapshot = reset ? undefined : this.#getPolicySnapshot();
      fields = reset ? { reason: 'js_reset' } : {
        tool, appId: BundleIdSchema.safeParse(appId).data, policyVersion: policySnapshot?.version,
        ...(batch && stepCount !== undefined && { stepCount }),
      };
      this.#record('execute', fields);
      if ((this.#auditFailed || this.#auditLog.degraded) && !isToolAllowedWhenAuditDegraded(tool)) {
        throw new SkyCuError('AUDIT_UNAVAILABLE');
      }
      if (!reset) {
        const access = evaluateAccess({ policySnapshot, tool, appId, requiredTools });
        if (!access.allowed) throw new SkyCuError(access.errorCode);
      }
      this.#blocked = false;
      this.#controller = new AbortController();
      const cancel = this.#controller.signal;
      const callSignal = signal ? AbortSignal.any([signal, cancel]) : cancel;
      this.#transition('EXECUTING');
      if (this.#auditFailed || this.#auditLog.degraded) throw new SkyCuError('AUDIT_UNAVAILABLE');
      if (fields.appId) this.#touched.add(fields.appId);
      const activeCall = reset ? undefined : Object.freeze({
        childGeneration: this.#client.generation, threadId: this.#threadId, serverName: 'cua_repl',
        expectedBundleId: appId, tool, policyVersionAtDispatch: policySnapshot.version,
        ...(batch && { requiredTools }),
      });
      // An aborted REPL can still wake up from sleep and write during the release hook.
      const stopBatch = () => this.#client.terminateProcessGroup({ force: true });
      if (batch) callSignal.addEventListener('abort', stopBatch, { once: true });
      let result;
      try {
        dispatched = true;
        result = await this.#client.callTool(reset ? 'js_reset' : 'js',
          reset ? {} : { code, title, timeout_ms: timeoutMs }, {
            signal: callSignal, turnId: this.#turnId, timeoutMs, activeCall, getPolicySnapshot: this.#getPolicySnapshot,
          });
      } finally {
        if (batch) callSignal.removeEventListener('abort', stopBatch);
      }
      checkResult(result, this.#blocked);
      if (callSignal.aborted || this.#client.dirty) throw new SkyCuError('INTERNAL_ERROR');
      if (validateResult) {
        validating = true;
        result = await validateResult(result);
        validating = false;
        if (callSignal.aborted || this.#client.dirty) throw new SkyCuError('INTERNAL_ERROR');
      }
      if (reset) this.#generation = ++nextGeneration;
      this.#transition('READY');
      this.#record('executed', { ...fields, durationMs: performance.now() - started });
      return result;
    } catch (cause) {
      let error = cause instanceof SkyCuError ? cause : new SkyCuError('INTERNAL_ERROR', undefined, cause?.nativeError);
      if (batch && dispatched && error.code === 'TIMEOUT' && !this.#client.dirty) {
        this.#client.terminateProcessGroup({ force: true });
      }
      const interrupted = error.code === 'USER_INTERRUPTED';
      const zeroWrites = validating && error.zeroWrites === true
        && ['APP_NOT_RUNNING', 'STALE_SNAPSHOT'].includes(error.code);
      const uncertain = batch && isWrite && dispatched && !interrupted && !zeroWrites;
      const drain = dispatched && (uncertain || this.#client.dirty || (!zeroWrites && error.code !== 'APPROVAL_REQUIRED'));
      if (uncertain || (drain && isWrite && ['TIMEOUT', 'INTERNAL_ERROR'].includes(error.code))) {
        error = new SkyCuError('OUTCOME_UNKNOWN', undefined, error.nativeError);
      }
      this.#record('execution_failed', {
        ...fields, errorCode: error.code, nativeError: error.nativeError, durationMs: performance.now() - started,
      });
      if (drain) {
        if (this.#state === 'EXECUTING') this.#transition('DRAINING');
        if (interrupted) {
          const failed = () => this.#record('callback_failed', { errorCode: 'INTERNAL_ERROR' });
          try {
            Promise.resolve(this.#onSessionTerminated?.(error)).catch(failed);
          } catch {
            failed();
          }
        }
        await this.release(error.code);
      } else if (this.#state === 'EXECUTING') {
        this.#transition('READY');
      }
      throw error;
    } finally {
      this.#controller = undefined;
    }
  }

  release(reason = 'Stop') {
    if (this.#release) return this.#release;
    if (this.#state === 'EXECUTING' || this.#state === 'STARTING') this.#transition('DRAINING');
    const draining = this.#state === 'DRAINING';
    if (!draining) this.#transition('RELEASING');
    this.#release = Promise.resolve().then(async () => {
      if (this.#starting) await this.#starting.catch(() => {});
      if (draining) this.#transition('RELEASING');
      const ownsChild = this.#childGeneration !== undefined && this.#childGeneration === this.#client.generation;
      const result = await executeProtocolRelease({
        client: ownsChild ? this.#client : undefined, threadId: this.#threadId, turnId: this.#turnId,
        touchedApps: [...this.#touched],
        reason, timeoutMs: draining ? 100 : 1000, ...this.#releaseOptions,
        terminateProcessGroup: ownsChild ? this.#releaseOptions.terminateProcessGroup : () => true,
      });
      if (ownsChild && result.processExited === true) {
        let cleanupFailed;
        try {
          const cleanup = this.#client.cleanupIsolatedTmp?.(this.#childGeneration);
          cleanupFailed = cleanup?.cleaned === false && cleanup.reason !== 'not_eligible';
        } catch {
          cleanupFailed = true;
        }
        if (cleanupFailed) this.#record('tmp_cleanup_failed', { reason: 'cleanup_failed' });
      }
      this.#client.off('fault', this.#onFault);
      this.#client.off('elicitation', this.#onElicitation);
      this.#record('release', { releaseSummary: result });
      this.#transition(result.processExited ? 'CLOSED' : 'QUARANTINED');
      return result;
    });
    if (draining) {
      this.#generation = ++nextGeneration;
      this.#controller?.abort();
    }
    return this.#release;
  }
}
