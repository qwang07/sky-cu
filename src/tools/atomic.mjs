import { z } from 'zod';
import { evaluateAccess, filterAllowedRunningApps } from '../policy.mjs';
import { analyzeBatch, parseToolArgs, SkyCuError } from '../protocol.mjs';
import { createSnapshots } from './snapshots.mjs';

const keyNames = {
  enter: 'Return', escape: 'Escape', backspace: 'BackSpace', tab: 'Tab', space: 'space',
  pageup: 'Page_Up', pagedown: 'Page_Down', delete: 'Delete', insert: 'Insert',
  home: 'Home', end: 'End', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
};

function skyKey(spec) {
  const parts = spec.split('+');
  const last = parts.pop();
  return [...parts, keyNames[last] ?? (/^f\d+$/.test(last) ? last.toUpperCase() : last)].join('+');
}

// Only this closed function and a JSON literal cross the REPL boundary. Keep the
// binding across observations: getApp itself takes a fresh AX snapshot on macOS.
async function runAtomic({ tool, args }) {
  const report = (value) => nodeRepl.write(JSON.stringify(value));
  const apps = await cua.listApps({ emit: false });
  if (tool === 'list_apps') return report({ apps });
  const id = args.app_id;
  const batch = tool === 'batch';
  const steps = batch ? args.steps : [{ ...args, action: tool }];
  const running = (list) => list.some((app) => app.id === id && app.isRunning === true);
  let wrote = false;
  function stopped() {
    delete globalThis.__skyCuBinding;
    if (wrote) throw new Error('app_exited');
    return report({ error: 'APP_NOT_RUNNING', zeroWrites: true });
  }
  if (!running(apps)) return stopped();
  const justBound = globalThis.__skyCuBinding?.id !== id;
  if (justBound && steps.some((step) => step.element_index !== undefined)) {
    return report({ error: 'STALE_SNAPSHOT', zeroWrites: true });
  }
  if (justBound) globalThis.__skyCuBinding = { id, app: await cua.getApp(id) };
  const { app } = globalThis.__skyCuBinding;
  const results = [];
  let remaining = 48000;
  let observations = steps.filter((step) => step.verify || step.action === 'inspect_app').length;
  function observe(item, key, text) {
    if (typeof text !== 'string') throw new Error('invalid_observation');
    // Reserve room for later observations even if an earlier tree is huge.
    observations--;
    const limit = Math.min(remaining - 1000 * observations, key === 'diff' ? 20000 : 48000);
    if (text.length > limit) {
      item.truncated = true;
      // Never cut a verification line through a typed segment before host redaction.
      text = text.slice(0, key === 'diff' ? Math.max(0, text.lastIndexOf('\n', limit)) : limit);
    }
    remaining -= text.length;
    item[key] = text.toWellFormed();
  }
  for (const [i, step] of steps.entries()) {
    const { action } = step;
    const item = { action };
    results.push(item);
    if (action === 'sleep') {
      await new Promise((r) => setTimeout(r, step.ms));
      if (steps.slice(i + 1).some((next) => next.action !== 'sleep')
        && !running(await cua.listApps({ emit: false }))) return stopped();
      continue;
    }
    if (action === 'inspect_app' || action === 'wait_for') {
      const disableDiffing = batch || Boolean(step.full) || justBound || Boolean(globalThis.__skyCuNeedsFullAx);
      const ax = await app.getAXState({ emit: false, disableDiffing });
      if (action === 'inspect_app' && disableDiffing) globalThis.__skyCuNeedsFullAx = false;
      if (!batch) return report({ ax });
      observe(item, 'ax', ax);
      continue;
    }
    if (action === 'screenshot') {
      const img = await app.getScreenshot({ emit: false });
      globalThis.__skyCuNeedsFullAx = true;
      await nodeRepl.emitImage(img);
      if (!batch) return;
      continue;
    }
    const target = step.element_index ?? (step.x === undefined ? undefined : [step.x, step.y]);
    wrote = true;
    switch (action) {
      case 'click':
        await app.click(target, { mouseButton: step.button, clickCount: step.clicks, key: step.modifier });
        break;
      case 'type_text':
        if (target !== undefined) await app.click(target);
        for (const part of step.text.split(/(\r\n?|\n|\t)/)) {
          if (!part) continue;
          if (part === '\t') await app.pressKey('Tab');
          else if (/^[\r\n]/.test(part)) await app.pressKey('Return');
          else if (/^[ -~]+$/.test(part)) await app.typeText(part);
          else await app.paste(part);
        }
        break;
      case 'press_key':
        await app.pressKey(step.key);
        break;
      case 'scroll':
        await app.scroll(target ?? 0, step.direction, step.pages);
        break;
      default:
        throw new Error('unsupported_tool');
    }
    const diff = step.verify ? await app.getAXState({ emit: false, disableDiffing: false }) : undefined;
    if (!batch) return report({ ok: true, diff });
    if (step.verify) observe(item, 'diff', diff);
  }
  return report({ ok: true, results });
}

function selectLines(ax, query, limit) {
  const lines = ax ? ax.split(/\r?\n/) : [];
  let selected = lines;
  if (query) {
    const needle = query.toLowerCase();
    const ancestors = [];
    const keep = new Set();
    let window;
    for (const [index, line] of lines.entries()) {
      const depth = line.search(/\S/);
      if (depth < 0) continue;
      if (/^\s*(?:\d+\s+)?Window:/i.test(line)) {
        window = index;
        ancestors.length = 0;
      }
      while (ancestors.length && ancestors.at(-1).depth >= depth) ancestors.pop();
      if (line.toLowerCase().includes(needle)) {
        if (window !== undefined) keep.add(window);
        for (const parent of ancestors) keep.add(parent.index);
        keep.add(index);
      }
      ancestors.push({ depth, index });
    }
    selected = lines.filter((_, i) => keep.has(i));
  }
  return {
    ax: selected.slice(0, limit).join('\n'), lineCount: Math.min(selected.length, limit),
    truncated: selected.length > limit,
  };
}

function matches(ax, { kind, pattern }) {
  if (kind === 'text_contains') return ax.includes(pattern);
  const found = ax.split(/\r?\n/).some((line) => /^\s*(?:\[\d+\]|\d+\b)/.test(line) && line.includes(pattern));
  return kind === 'element_present' ? found : !found;
}

function imageResult(content, appId, maxBytes = 4 * 1024 * 1024) {
  const images = content.filter((b) => b.type === 'image' || b.text?.startsWith('data:'));
  if (images.length !== 1) throw new SkyCuError('INTERNAL_ERROR');
  const block = images[0];
  let { data, mimeType } = block;
  if (block.type === 'text' || data?.startsWith('data:')) {
    const url = block.text ?? data;
    const header = /^data:(image\/[\w.+-]+);base64,/.exec(url);
    if (!header || (mimeType !== undefined && header[1] !== mimeType)) throw new SkyCuError('INTERNAL_ERROR');
    mimeType = header[1];
    data = url.slice(header[0].length);
  }
  if (typeof mimeType !== 'string' || mimeType.length > 128
    || !/^image\/[\w.+-]+$/.test(mimeType) || typeof data !== 'string' || !data) {
    throw new SkyCuError('INTERNAL_ERROR');
  }
  if (data.length > Math.ceil(maxBytes / 3) * 4) throw new SkyCuError('INVALID_PARAMS', 'screenshot_too_large');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxBytes) throw new SkyCuError('INVALID_PARAMS', 'screenshot_too_large');
  if (bytes.toString('base64') !== data) throw new SkyCuError('INTERNAL_ERROR');
  return { appId, mimeType, dataBase64: data, byteLength: bytes.length, disclosure: 'sky_runtime_may_write_tmp_jpeg' };
}

const preflight = z.object({
  error: z.enum(['APP_NOT_RUNNING', 'STALE_SNAPSHOT']), zeroWrites: z.literal(true),
}).strict();
const batchEnvelope = z.object({ ok: z.literal(true), results: z.array(z.unknown()).max(20) }).strict();
const actionResult = z.object({ action: z.string() }).strict();
const axResult = actionResult.extend({ ax: z.string().max(48000), truncated: z.literal(true).optional() });
const diffResult = actionResult.extend({ diff: z.string().max(20000), truncated: z.literal(true).optional() });

function readReport(content) {
  const block = content.findLast((item) => item.type === 'text' && !item.text.startsWith('data:'));
  const result = JSON.parse(block?.text);
  if (preflight.safeParse(result).success) {
    throw Object.assign(new SkyCuError(result.error), { zeroWrites: true });
  }
  return result;
}

function redactDiff(steps) {
  const segments = new Set();
  for (const step of steps) {
    if (step.action !== 'type_text') continue;
    for (const part of step.text.split(/[\r\n\t]+/)) {
      if (part.length > 1 && Array.from(part).length > 1) segments.add(part);
    }
  }
  // Each segment costs at least one native operation. Use one literal pass so
  // shorter inputs cannot rewrite an earlier replacement.
  if (!segments.size) return (diff) => diff;
  const pattern = [...segments].sort((a, b) => b.length - a.length).slice(0, 64)
    .map((part) => part.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(pattern, 'g');
  return (diff) => diff.replace(re, '[redacted]');
}

function boundBatch(output) {
  // Account for JSON escaping and UTF-8, including snapshot and image metadata.
  const limit = 64 * 1024;
  const size = () => Buffer.byteLength(JSON.stringify(output));
  if (size() <= limit) return;
  output.truncated = true;
  for (const item of output.results.toReversed()) {
    const key = item.ax !== undefined ? 'ax' : 'observedDiff';
    if (!item[key]) continue;
    const chars = Array.from(item[key]);
    item.truncated = true;
    item[key] = '';
    if (key === 'ax') item.lineCount = 0;
    if (size() > limit) continue;
    let low = 0;
    let high = chars.length;
    const setLength = (count) => {
      item[key] = chars.slice(0, count).join('');
      if (key === 'ax') item.lineCount = count ? item.ax.split('\n').length : 0;
    };
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      setLength(middle);
      if (size() <= limit) low = middle;
      else high = middle - 1;
    }
    setLength(low);
    return;
  }
}

function batchResult(content, args, analysis, binding, snapshots, beforeDelivery) {
  const { appId, runtimeGeneration: generation } = binding;
  const images = content.filter((block) => block.type === 'image');
  if (images.length > (analysis.hasScreenshot ? 1 : 0) || content.some((block) => {
    if (block.type === 'image') return typeof block.data !== 'string' || block.data.startsWith('data:');
    return block.type !== 'text' || typeof block.text !== 'string' || block.text.startsWith('data:');
  })) {
    throw new SkyCuError('INTERNAL_ERROR');
  }
  const raw = batchEnvelope.parse(readReport(content));
  if (raw.results.length !== args.steps.length) throw new SkyCuError('INTERNAL_ERROR');
  const redact = redactDiff(args.steps);
  let image;
  const results = args.steps.map((step, i) => {
    const { action } = step;
    const schema = action === 'inspect_app' ? axResult : step.verify ? diffResult : actionResult;
    const item = schema.parse(raw.results[i]);
    if (item.action !== action) throw new SkyCuError('INTERNAL_ERROR');
    if (action === 'screenshot') {
      image = imageResult(images, appId, step.max_bytes);
      const { mimeType, byteLength, disclosure } = image;
      return { action, mimeType, byteLength, disclosure };
    }
    if (action === 'inspect_app') {
      const selected = selectLines(item.ax, step.query, step.max_lines);
      return { action, ...selected, truncated: selected.truncated || Boolean(item.truncated) };
    }
    if (!step.verify) return { action };
    const selected = selectLines(redact(item.diff), undefined, 400);
    const truncated = item.truncated || selected.truncated || selected.ax.length > 16000;
    return { action, observedDiff: selected.ax.slice(0, 16000).toWellFormed(), ...(truncated && { truncated: true }) };
  });
  beforeDelivery?.();
  const output = { appId, results };
  if (results.some((item) => item.truncated)) output.truncated = true;
  if (results.at(-1).action === 'inspect_app') {
    output.snapshotId = snapshots.issue(binding).snapshotId;
    output.generation = generation;
  }
  boundBatch(output);
  if (image) output.image = image;
  return output;
}

export function createAtomicTools({ snapshots = createSnapshots() } = {}) {
  let imageInFlight = false;
  return {
    async execute({ tool, args: input, runtime, sessionId, policySnapshot, signal, timeoutMs, beforeDelivery }) {
      const args = parseToolArgs(tool, input);
      if (tool === 'status' || tool === 'release') throw new SkyCuError('UNSUPPORTED_CAPABILITY');
      const appId = args.app_id;
      const batch = tool === 'batch' ? analyzeBatch(args) : undefined;
      const hasScreenshot = batch?.hasScreenshot ?? tool === 'screenshot';
      const access = evaluateAccess({ policySnapshot, tool, appId, requiredTools: batch?.requiredTools });
      if (!access.allowed) throw new SkyCuError(access.errorCode);
      const generation = runtime.runtimeGeneration;
      const binding = { sessionId, appId, runtimeGeneration: generation };
      if (batch?.usesElementIndex || args.element_index !== undefined) {
        snapshots.validate({ ...binding, snapshotId: args.snapshot_id });
      }
      if (hasScreenshot && imageInFlight) throw new SkyCuError('QUEUE_FULL');
      if (appId) snapshots.invalidateSession(sessionId);
      if (hasScreenshot) imageInFlight = true;
      try {
        const payload = { tool, args };
        if (tool === 'press_key') args.key = skyKey(args.key);
        if (batch) {
          for (const step of args.steps) if (step.action === 'press_key') step.key = skyKey(step.key);
        }
        if (tool === 'wait_for') payload.args = { app_id: appId, full: true };
        const code = 'await (' + runAtomic.toString() + ')(\n' + JSON.stringify(payload) + '\n)';
        function validateResult({ content }) {
          if (batch) return batchResult(content, args, batch, binding, snapshots, beforeDelivery);
          beforeDelivery?.();
          if (tool === 'screenshot') {
            if (!content.some((b) => b.type === 'image' || b.text?.startsWith('data:'))) readReport(content);
            return imageResult(content, appId, args.max_bytes);
          }
          const result = readReport(content);
          if (tool === 'list_apps') return filterAllowedRunningApps(policySnapshot, result.apps);
          if (tool === 'inspect_app' || tool === 'wait_for') {
            if (typeof result.ax !== 'string') throw new SkyCuError('INTERNAL_ERROR');
            const wait = tool === 'wait_for';
            if (wait && !matches(result.ax, args.match)) return { matched: false, appId };
            const { snapshotId } = snapshots.issue(binding);
            return { appId, snapshotId, generation,
              ...(wait ? { matched: true } : selectLines(result.ax, args.query, args.max_lines)) };
          }
          if (result.ok !== true) throw new SkyCuError('OUTCOME_UNKNOWN');
          if (!args.verify) return { appId };
          let diff = result.diff;
          if (typeof diff !== 'string') throw new SkyCuError('OUTCOME_UNKNOWN');
          if (tool === 'type_text') {
            for (const part of new Set(args.text.split(/[\r\n\t]+/))) {
              if (part.length >= 2) diff = diff.replaceAll(part, '[redacted]');
            }
          }
          return { appId, observedDiff: selectLines(diff, undefined, 400).ax.slice(0, 16000) };
        }
        return await runtime.execute({ tool, appId, code, signal, timeoutMs, validateResult,
          ...(batch && { requiredTools: batch.requiredTools, stepCount: batch.stepCount, isWrite: batch.isWrite }) });
      } catch (error) {
        if (tool === 'type_text' || batch) {
          if (error instanceof SkyCuError && error.zeroWrites === true) throw error;
          const code = error instanceof SkyCuError ? error.code : batch ? 'INTERNAL_ERROR' : 'OUTCOME_UNKNOWN';
          throw new SkyCuError(code, code === 'INVALID_PARAMS' && error.message === 'screenshot_too_large'
            ? 'screenshot_too_large' : code, error?.nativeError);
        }
        throw error instanceof SkyCuError ? error : new SkyCuError('INTERNAL_ERROR', undefined, error?.nativeError);
      } finally {
        if (hasScreenshot) imageInFlight = false;
        if (runtime.runtimeGeneration !== generation) snapshots.invalidateAll();
      }
    },
  };
}
