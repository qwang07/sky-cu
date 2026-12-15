import { evaluateAccess, filterAllowedRunningApps } from '../policy.mjs';
import { parseToolArgs, SkyCuError } from '../protocol.mjs';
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
  if (!apps.some((app) => app.id === id && app.isRunning === true)) {
    delete globalThis.__skyCuBinding;
    return report({ error: 'APP_NOT_RUNNING' });
  }
  const justBound = globalThis.__skyCuBinding?.id !== id;
  if (justBound) {
    globalThis.__skyCuBinding = { id, app: await cua.getApp(id) };
  }
  const { app } = globalThis.__skyCuBinding;
  const target = args.element_index ?? (args.x === undefined ? undefined : [args.x, args.y]);
  switch (tool) {
    case 'inspect_app':
    case 'wait_for': {
      const disableDiffing = Boolean(args.full) || justBound || Boolean(globalThis.__skyCuNeedsFullAx);
      const ax = await app.getAXState({ emit: false, disableDiffing });
      if (tool === 'inspect_app' && disableDiffing) globalThis.__skyCuNeedsFullAx = false;
      return report({ ax });
    }
    case 'screenshot': {
      const img = await app.getScreenshot({ emit: false });
      globalThis.__skyCuNeedsFullAx = true;
      await nodeRepl.emitImage(img);
      return;
    }
    case 'click':
      await app.click(target, { mouseButton: args.button, clickCount: args.clicks, key: args.modifier });
      break;
    case 'type_text':
      if (target !== undefined) await app.click(target);
      for (const part of args.text.split(/(\r\n?|\n|\t)/)) {
        if (!part) continue;
        if (part === '\t') await app.pressKey('Tab');
        else if (/^[\r\n]/.test(part)) await app.pressKey('Return');
        else if (/^[ -~]+$/.test(part)) await app.typeText(part);
        else await app.paste(part);
      }
      break;
    case 'press_key':
      await app.pressKey(args.key);
      break;
    case 'scroll':
      // Default to the root AX element without requiring screenshot access.
      await app.scroll(target ?? 0, args.direction, args.pages);
      break;
    default:
      throw new Error('unsupported_tool');
  }
  const diff = args.verify ? await app.getAXState({ emit: false, disableDiffing: false }) : undefined;
  return report({ ok: true, diff });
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
  if (!images.length && JSON.parse(content.at(-1)?.text).error === 'APP_NOT_RUNNING') {
    throw new SkyCuError('APP_NOT_RUNNING');
  }
  if (images.length !== 1) throw new SkyCuError('INTERNAL_ERROR');
  const block = images[0];
  let { data, mimeType } = block;
  if (block.type === 'text' || data?.startsWith('data:')) {
    const url = block.text ?? data;
    const header = /^data:(image\/[\w.+-]+);base64,/.exec(url);
    if (!header) throw new SkyCuError('INTERNAL_ERROR');
    mimeType = header[1];
    data = url.slice(header[0].length);
  }
  if (!/^image\/[\w.+-]+$/.test(mimeType) || typeof data !== 'string' || !data) {
    throw new SkyCuError('INTERNAL_ERROR');
  }
  if (data.length > Math.ceil(maxBytes / 3) * 4) throw new SkyCuError('INVALID_PARAMS', 'screenshot_too_large');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxBytes) throw new SkyCuError('INVALID_PARAMS', 'screenshot_too_large');
  if (bytes.toString('base64') !== data) throw new SkyCuError('INTERNAL_ERROR');
  return { appId, mimeType, dataBase64: data, byteLength: bytes.length, disclosure: 'sky_runtime_may_write_tmp_jpeg' };
}

export function createAtomicTools({ snapshots = createSnapshots() } = {}) {
  let imageInFlight = false;
  return {
    async execute({ tool, args: input, runtime, sessionId, policySnapshot, signal, timeoutMs }) {
      const args = parseToolArgs(tool, input);
      if (tool === 'status' || tool === 'release') throw new SkyCuError('UNSUPPORTED_CAPABILITY');
      const appId = args.app_id;
      const access = evaluateAccess({ policySnapshot, tool, appId });
      if (!access.allowed) throw new SkyCuError(access.errorCode);
      const generation = runtime.runtimeGeneration;
      const binding = { sessionId, appId, runtimeGeneration: generation };
      if (args.element_index !== undefined) snapshots.validate({ ...binding, snapshotId: args.snapshot_id });
      if (tool === 'screenshot' && imageInFlight) throw new SkyCuError('QUEUE_FULL');
      if (appId) snapshots.invalidateSession(sessionId);
      if (tool === 'screenshot') imageInFlight = true;
      try {
        const payload = { tool, args };
        if (tool === 'press_key') args.key = skyKey(args.key);
        if (tool === 'wait_for') payload.args = { app_id: appId, full: true };
        const code = 'await (' + runAtomic.toString() + ')(\n' + JSON.stringify(payload) + '\n)';
        const { content } = await runtime.execute({ tool, appId, code, signal, timeoutMs });
        if (tool === 'screenshot') return imageResult(content, appId, args.max_bytes);
        const result = JSON.parse(content.at(-1)?.text);
        if (result.error === 'APP_NOT_RUNNING') throw new SkyCuError('APP_NOT_RUNNING');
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
      } catch (error) {
        if (tool === 'type_text') throw new SkyCuError(error instanceof SkyCuError ? error.code : 'OUTCOME_UNKNOWN');
        throw error instanceof SkyCuError ? error : new SkyCuError('INTERNAL_ERROR');
      } finally {
        if (tool === 'screenshot') imageInFlight = false;
        if (runtime.runtimeGeneration !== generation) snapshots.invalidateAll();
      }
    },
  };
}
