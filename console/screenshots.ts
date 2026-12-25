// Screenshots a Midscene run left in <test-results>/<midsceneId>/records/screenshots: under project/midscene_run for a
// manual run (`pnpm test`, id === midsceneId), under runs/<id> for a console run. No report needed. A screenshot is a
// <sha256>.<image ext> regular file and nothing below the root is a symlink, the same checks as openReport in http.ts.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { timeline, type Shot, type Step } from './steps.ts';
import type { Run } from './store.ts';

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const FILE = /^[0-9a-f]{64}\.(jpe?g|png|webp)$/;
const TYPES: Record<string, string> = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const REF_PREFIX = './screenshots/';

// roots as main.ts builds them: [<state>/runs, <project>/midscene_run/report].
function runDir(roots: string[], run: Run, ...parts: string[]): string | undefined {
  const [runs, report] = roots;
  const { id, midsceneId } = run;
  if (!runs || !report || !midsceneId || !SLUG.test(id) || !SLUG.test(midsceneId)) return undefined;
  const manual = id === midsceneId;
  const root = manual ? dirname(report) : runs;
  const dir = join(root, manual ? '' : id, 'test-results', midsceneId, ...parts);
  try {
    return realpathSync(dir) === join(realpathSync(root), relative(root, dir)) ? dir : undefined;
  } catch {
    return undefined;
  }
}

const screenshotDir = (roots: string[], run: Run) => runDir(roots, run, 'records', 'screenshots');

// O_NOFOLLOW keeps the last part from turning into a symlink after the check; O_NONBLOCK keeps a FIFO from hanging the open.
function openFile(path: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) return fd;
  } catch {
    // Missing or unreadable: nothing to open.
  }
  if (fd !== undefined) closeSync(fd);
  return undefined;
}

// Earliest capturedAt per file from the .screenshot refs in records/*.json (storage 'file', path ./screenshots/<file>).
// A record that is not a regular file or not JSON orders nothing; its content is never logged.
function captureTimes(records: Map<string, unknown>): Map<string, number> {
  const times = new Map<string, number>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const ref = child as { storage?: unknown; path?: unknown; capturedAt?: unknown } | null;
      if (key === 'screenshot' && ref && ref.storage === 'file' && typeof ref.path === 'string' && Number.isFinite(ref.capturedAt) && ref.path.startsWith(REF_PREFIX)) {
        const file = ref.path.slice(REF_PREFIX.length);
        if (FILE.test(file)) times.set(file, Math.min(times.get(file) ?? Infinity, ref.capturedAt as number));
      }
      visit(child);
    }
  };
  for (const record of records.values()) {
    try { visit(record); } catch { /* excessively nested record */ }
  }
  return times;
}

// Names only, in capture order; a file no record names sorts by its mtime. Image bytes are never read here.
function images(dir: string | undefined, times: Map<string, number>) {
  if (!dir) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && FILE.test(entry.name))
      .flatMap(({ name }) => {
        const at = times.get(name);
        try {
          return [{ file: name, ...(at === undefined ? {} : { capturedAt: at }), order: at ?? lstatSync(join(dir, name)).mtimeMs }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.order - b.order || (a.file < b.file ? -1 : 1))
      .map(({ file, capturedAt }) => ({ file, ...(capturedAt === undefined ? {} : { capturedAt }) }));
  } catch {
    return [];
  }
}

// Read only JSON under this run. Summary references never supply an absolute path.
export function runArtifacts(roots: string[], run: Run) {
  const root = runDir(roots, run);
  const records = new Map<string, unknown>();
  let remaining = 32 * 1024 * 1024;
  const read = (file: unknown): unknown => {
    if (!root || typeof file !== 'string' || !file.endsWith('.json') || !/^[\w./-]+$/.test(file)
        || file.startsWith('/') || file.split('/').includes('..')) return;
    const path = join(root, file);
    let fd;
    try {
      if (realpathSync(path) !== join(realpathSync(root), file)) return;
      fd = openFile(path);
      if (fd === undefined) return;
      const size = fstatSync(fd).size;
      if (size > remaining) return;
      remaining -= size;
      return JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  const dir = runDir(roots, run, 'records');
  if (dir) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.json')) records.set(entry.name, read('records/' + entry.name));
      }
    } catch { /* incomplete run */ }
  }
  const screenshots = images(screenshotDir(roots, run), captureTimes(records));
  const steps = timeline(run, read, records);
  const evidence = flowEvidence(roots, run);
  return { screenshots, steps, frames: frames(screenshots, steps), ...(evidence ? { flowEvidence: evidence } : {}) };
}

// stepIndices point into the steps runArtifacts returns.
export type Frame = Shot & { stepIndices: number[] };

// Every capture a step or its tasks name, in time order; only consecutive repeats of one image merge, so A B A stays three
// frames. A listed image no step names stays a frame without steps; with no step captures the frames are the screenshots.
function frames(screenshots: Shot[], steps: Step[]): Frame[] {
  const listed = new Set(screenshots.map(shot => shot.file));
  const linked = steps.flatMap((step, index) => [step, ...step.tasks ?? []].flatMap(action => action.shots ?? [])
    .filter(shot => listed.has(shot.file)).map(shot => ({ ...shot, index })));
  const named = new Set(linked.map(shot => shot.file));
  // A capture without a time sorts right after the one before it in its own list.
  const keyed = (list: (Shot & { index?: number })[]) => {
    let key = -Infinity;
    return list.map(shot => ({ shot, key: key = shot.capturedAt ?? key }));
  };
  const events = [...keyed(linked), ...keyed(screenshots.filter(shot => !named.has(shot.file)))].sort((a, b) => a.key - b.key);
  const result: Frame[] = [];
  for (const { shot: { file, capturedAt, index } } of events) {
    const last = result.at(-1);
    if (last?.file !== file) {
      result.push({ file, ...(capturedAt === undefined ? {} : { capturedAt }), stepIndices: index === undefined ? [] : [index] });
      continue;
    }
    if (capturedAt !== undefined) last.capturedAt ??= capturedAt;
    if (index !== undefined && !last.stepIndices.includes(index)) last.stepIndices.push(index);
  }
  return result;
}

const LOG_LIMIT = 64 * 1024;
export type FlowEvidence = { scenario?: string; operation?: string; model?: string };

function runLog([root]: string[], run: Run, file: 'app-e2e/log.jsonl' | 'loading.jsonl') {
  if (!root || !SLUG.test(run.id) || run.id === run.midsceneId) return;
  const path = join(root, run.id, file);
  let fd: number | undefined;
  let text: string;
  try {
    if (realpathSync(path) !== join(realpathSync(root), run.id, file)) return;
    fd = openFile(path);
    if (fd === undefined || fstatSync(fd).size > LOG_LIMIT) return;
    text = readFileSync(fd, 'utf8');
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return text.split('\n').map(line => {
    try {
      return JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      return undefined;
    }
  });
}

// Keep the measurement, not the URL or any other log fields. The error text rounds seconds to one decimal.
export function loadingEvidence(roots: string[], run: Run) {
  const event = runLog(roots, run, 'loading.jsonl')?.find(line => line?.type === 'loading');
  if (!event) return;
  const { elapsedMs, limitMs } = event;
  if (typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0 &&
      typeof limitMs === 'number' && Number.isFinite(limitMs) && limitMs > 0) return { elapsedMs, limitMs };
}

// Only the failed scenario, the operation word before ':' in stoppedAt and, for chat, the model.
function flowEvidence(roots: string[], run: Run): FlowEvidence | undefined {
  if (!run.casePath.startsWith('cases/e2e/')) return;
  const failed = runLog(roots, run, 'app-e2e/log.jsonl')?.find(line => line?.result === 'fail');
  if (!failed) return;
  const { catalog, test, through, stoppedAt, model } = failed;
  const scenario = typeof catalog === 'string' && /^T\d{1,6}$/.test(catalog) ? catalog
    : typeof test === 'string' && /^[a-z0-9][\w-]{0,63}(?:\/[a-z0-9][\w-]{0,63})?$/i.test(test) ? test : undefined;
  const operation = typeof stoppedAt === 'string' ? /^([a-z][a-z0-9-]{0,23}):/.exec(stoppedAt)?.[1] : undefined;
  const chat = through === 'chat' || through === 'mixed' || operation === 'thread' || operation === 'see-chat';
  const name = chat && typeof model === 'string' && /^[\w .()+-]{1,64}$/.test(model) ? model : undefined;
  const found: FlowEvidence = {
    ...(scenario ? { scenario } : {}), ...(operation ? { operation } : {}), ...(name ? { model: name } : {}),
  };
  return Object.keys(found).length ? found : undefined;
}

export const screenshots = (roots: string[], run: Run) => runArtifacts(roots, run).screenshots;

// `file` is a bare name from screenshots(), never a path. The caller closes fd.
export function openScreenshot(roots: string[], run: Run, file: string): { fd: number; contentType: string } | undefined {
  const ext = FILE.exec(file)?.[1];
  const dir = screenshotDir(roots, run);
  if (!ext || !dir) return undefined;
  const fd = openFile(join(dir, file));
  return fd === undefined ? undefined : { fd, contentType: TYPES[ext] };
}

// The index needs a representative image only. Never open records or image data on this path.
export function screenshotMeta(roots: string[], run: Run): { count: number; firstFile?: string } {
  const dir = screenshotDir(roots, run);
  if (dir) {
    try {
      const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && FILE.test(entry.name));
      if (files.length) return { count: files.length, firstFile: files[0].name };
    } catch {
      // A missing or unreadable directory has no visible images.
    }
  }
  return { count: 0 };
}

export const screenshotCount = (roots: string[], run: Run) => screenshotMeta(roots, run).count;

const VIDEO = /^(?:page@)?[0-9a-f]{32}\.webm$/;

function videoDir([root]: string[], run: Run): string | undefined {
  if (!root || !SLUG.test(run.id) || !['passed', 'failed', 'error', 'interrupted'].includes(run.status)) return;
  if (run.casePath === 'cases/31-settings-api-keys-create-revoke.yaml') return;
  const dir = join(root, run.id, 'video');
  try {
    if (realpathSync(dir) !== join(realpathSync(root), run.id, 'video')) return;
    const marker = openFile(join(dir, '.complete'));
    if (marker === undefined) return;
    closeSync(marker);
    return dir;
  } catch {
    return;
  }
}

function videoFile(dir: string, file: string) {
  if (!VIDEO.test(file)) return;
  const fd = openFile(join(dir, file));
  if (fd === undefined) return;
  try {
    const { size, mtimeMs } = fstatSync(fd);
    if (size > 0) return { fd, size, mtimeMs };
  } catch {
    // A disappeared or unreadable file is unavailable.
  }
  closeSync(fd);
}

export function videos(roots: string[], run: Run): { file: string; size: number }[] {
  const dir = videoDir(roots, run);
  if (!dir) return [];
  try {
    return readdirSync(dir).flatMap((file) => {
      const item = videoFile(dir, file);
      if (!item) return [];
      closeSync(item.fd);
      return [{ file, size: item.size, mtimeMs: item.mtimeMs }];
    }).sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file))
      .map(({ file, size }) => ({ file, size }));
  } catch {
    return [];
  }
}

export function openVideo(roots: string[], run: Run, file: string): { fd: number; contentType: 'video/webm'; size: number } | undefined {
  const dir = videoDir(roots, run);
  const item = dir && videoFile(dir, file);
  if (item) return { fd: item.fd, contentType: 'video/webm', size: item.size };
}
