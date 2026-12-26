// Screenshots a Midscene run left in <test-results>/<midsceneId>/records/screenshots: under project/midscene_run for a
// manual run (`pnpm test`, id === midsceneId), under runs/<id> for a console run. No report needed. A screenshot is a
// <sha256>.<image ext> regular file and nothing below the root is a symlink, the same checks as openReport in http.ts.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { askBudget, askFileNames, askFrames, askRecordPath, askScreenshots, isTime } from './rattle-timeline.ts';
import { timeline, type Shot, type Step } from './steps.ts';
import type { Run } from './store.ts';

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TYPES = { Jpeg: 'image/jpeg', Png: 'image/png', Webp: 'image/webp' };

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

/** The regular files of a directory, by name; none when it is missing or unreadable. */
function filesIn(dir: string | undefined): string[] {
  if (!dir) return [];
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The JSON of a record; undefined when it is broken. Its content is never logged. */
function parsed(fd: number): unknown {
  try {
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch {
    return undefined;
  }
}

// Every .screenshot ref to a file in records/*.json, with its time.
function captures(records: Map<string, unknown>): { path: string; at: number }[] {
  const found: { path: string; at: number }[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const ref = child as { storage?: unknown; path?: unknown; capturedAt?: unknown } | null;
      if (key === 'screenshot' && ref?.storage === 'file' && typeof ref.path === 'string' && isTime(ref.capturedAt)) found.push({ path: ref.path, at: ref.capturedAt });
      visit(child);
    }
  };
  for (const record of records.values()) {
    try { visit(record); } catch { /* excessively nested record */ }
  }
  return found;
}

function modified(path: string): number | undefined {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

// Names only, in capture order. Image bytes are never read here.
const images = (dir: string | undefined, taken: ReturnType<typeof captures>): Shot[] =>
  dir === undefined ? [] : askScreenshots(filesIn(dir).map((name) => ({ name, modified: modified(join(dir, name)) })), taken);

// Read only JSON under this run. Summary references never supply an absolute path.
export function runArtifacts(roots: string[], run: Run) {
  const root = runDir(roots, run);
  const records = new Map<string, unknown>();
  let used = 0;
  const read = (file: unknown): unknown => {
    if (!root || typeof file !== 'string' || !askRecordPath(file)) return;
    const path = join(root, file);
    let fd;
    try {
      if (realpathSync(path) !== join(realpathSync(root), file)) return;
      fd = openFile(path);
    } catch {
      return;
    }
    if (fd === undefined) return;
    try {
      const total = askBudget(used, fstatSync(fd).size);
      if (total === undefined) return;
      used = total;
      return parsed(fd);
    } finally {
      closeSync(fd);
    }
  };
  for (const name of filesIn(runDir(roots, run, 'records'))) {
    if (name.endsWith('.json')) records.set(name, read('records/' + name));
  }
  const screenshots = images(screenshotDir(roots, run), captures(records));
  const steps = timeline(run, read, records);
  const evidence = flowEvidence(roots, run);
  return { screenshots, steps, frames: frames(screenshots, steps), ...(evidence ? { flowEvidence: evidence } : {}) };
}

// stepIndices point into the steps runArtifacts returns.
export type Frame = Shot & { stepIndices: number[] };

// The captures of each step and then of its tasks, in the order of the steps.
const frames = (screenshots: Shot[], steps: Step[]): Frame[] => askFrames(screenshots, steps.flatMap((step, index) =>
  [step, ...step.tasks ?? []].flatMap(action => action.shots ?? []).map(shot => ({ ...shot, step: index }))));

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
  const [kind] = askFileNames([file]);
  const dir = screenshotDir(roots, run);
  if (!kind || !dir) return undefined;
  const fd = openFile(join(dir, file));
  return fd === undefined ? undefined : { fd, contentType: TYPES[kind] };
}

// The index needs a representative image only. Never open records or image data on this path.
export function screenshotMeta(roots: string[], run: Run): { count: number; firstFile?: string } {
  const names = filesIn(screenshotDir(roots, run));
  const kinds = askFileNames(names);
  const files = names.filter((_, at) => kinds[at]);
  return files.length ? { count: files.length, firstFile: files[0] } : { count: 0 };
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
    const { size, mtimeMs, birthtimeMs } = fstatSync(fd);
    if (size > 0) return { fd, size, mtimeMs, birthtimeMs };
  } catch {
    // A disappeared or unreadable file is unavailable.
  }
  closeSync(fd);
}

type Film = { file: string; size: number; mtimeMs: number; birthtimeMs: number };
/** The main session first: its film is created first and, as teardowns run last registered first, closed last. Not every
 * file system keeps the time of creation; when one film lacks it none is placed by it, or the order would change with the pairs. */
export function sortFilms<T extends Film>(films: readonly T[]): T[] {
  const byBirth = films.every((film) => film.birthtimeMs > 0);
  return [...films].sort((a, b) => (byBirth && a.birthtimeMs - b.birthtimeMs)
    || b.mtimeMs - a.mtimeMs || b.size - a.size || a.file.localeCompare(b.file));
}

export function videos(roots: string[], run: Run): { file: string; size: number }[] {
  const dir = videoDir(roots, run);
  if (!dir) return [];
  try {
    return sortFilms(readdirSync(dir).flatMap((file) => {
      const item = videoFile(dir, file);
      if (!item) return [];
      closeSync(item.fd);
      return [{ file, size: item.size, mtimeMs: item.mtimeMs, birthtimeMs: item.birthtimeMs }];
    })).map(({ file, size }) => ({ file, size }));
  } catch {
    return [];
  }
}

export function openVideo(roots: string[], run: Run, file: string): { fd: number; contentType: 'video/webm'; size: number } | undefined {
  const dir = videoDir(roots, run);
  const item = dir && videoFile(dir, file);
  if (item) return { fd: item.fd, contentType: 'video/webm', size: item.size };
}

const execFileAsync = promisify(execFile);
const VIDEO_MP4 = /^(?:page@)?[0-9a-f]{32}\.mp4$/;
const MP4_TIMEOUT_MS = 120_000;
const mp4InFlight = new Map<string, Promise<Mp4Ready>>();

export type Mp4Ready = 'ok' | 'missing' | 'unavailable' | 'failed';

function mp4Source(roots: string[], run: Run, file: string): { dir: string; webmPath: string; destPath: string } | undefined {
  if (!VIDEO_MP4.test(file)) return;
  const dir = videoDir(roots, run);
  if (!dir) return;
  const webmName = file.slice(0, -4) + '.webm';
  const source = videoFile(dir, webmName);
  if (!source) return;
  closeSync(source.fd);
  return { dir, webmPath: join(dir, webmName), destPath: join(dir, file) };
}

function existingMp4(destPath: string): 'ok' | 'absent' | 'refused' | 'failed' {
  try {
    const stat = lstatSync(destPath);
    if (!stat.isFile()) return 'refused';
    return stat.size > 0 ? 'ok' : 'absent';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'failed';
  }
}

async function transcodeToMp4(
  webmPath: string,
  dir: string,
  file: string,
  destPath: string,
  options?: { ffmpeg?: string; timeoutMs?: number },
): Promise<Mp4Ready> {
  const tmpPath = join(dir, `.${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp.mp4`);
  try {
    // H.264 Main / yuv420p / CFR / faststart for broad mobile and messenger (e.g. WhatsApp) playback.
    await execFileAsync(options?.ffmpeg ?? 'ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', webmPath,
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-profile:v', 'main', '-level:v', '4.0',
      '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '23',
      '-r', '25', '-movflags', '+faststart', '-f', 'mp4',
      tmpPath,
    ], { timeout: options?.timeoutMs ?? MP4_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    const stat = lstatSync(tmpPath);
    if (!stat.isFile() || stat.size <= 0) return 'failed';
    chmodSync(tmpPath, 0o600);
    if (existingMp4(destPath) === 'refused') return 'missing';
    renameSync(tmpPath, destPath);
    return 'ok';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'unavailable' : 'failed';
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of the temporary transcode file.
    }
  }
}

export async function prepareVideoMp4(
  roots: string[],
  run: Run,
  file: string,
  options?: { ffmpeg?: string; timeoutMs?: number },
): Promise<Mp4Ready> {
  const source = mp4Source(roots, run, file);
  if (!source) return 'missing';
  const current = existingMp4(source.destPath);
  if (current === 'ok') return 'ok';
  if (current === 'refused') return 'missing';
  if (current === 'failed') return 'failed';
  const running = mp4InFlight.get(source.destPath);
  if (running) return running;
  const work = transcodeToMp4(source.webmPath, source.dir, file, source.destPath, options)
    .finally(() => { mp4InFlight.delete(source.destPath); });
  mp4InFlight.set(source.destPath, work);
  return work;
}

export function openVideoMp4(roots: string[], run: Run, file: string): { fd: number; contentType: 'video/mp4'; size: number } | undefined {
  const source = mp4Source(roots, run, file);
  if (!source) return;
  const fd = openFile(source.destPath);
  if (fd === undefined) return;
  try {
    const { size } = fstatSync(fd);
    if (size > 0) return { fd, contentType: 'video/mp4', size };
  } catch {
    // A disappeared or unreadable file is unavailable.
  }
  closeSync(fd);
}
