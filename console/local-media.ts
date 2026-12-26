import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { askLacksMedia, askMedia, askMediaId, askShotNames, MEDIA_HEAD, type MediaFacts } from './rattle-result.ts';
import { sortFilms } from './screenshots.ts';
import type { Run } from './store.ts';

// The harness only sees a fresh temporary directory. Import images and flushed tab videos, never its raw logs.
// Open once with O_NOFOLLOW | O_NONBLOCK and read header + body from the same descriptor to eliminate TOCTOU races.
function media(kind: MediaFacts['kind'], isClean: boolean, folder: string, name: string) {
  const path = join(folder, name);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      askMedia({ kind, isClean, name, isFile: false, size: 0, isReal: false, head: new Uint8Array() });
      return undefined;
    }
    const stat = fstatSync(fd);
    const isFile = stat.isFile();
    const isReal = isFile && realpathSync(path) === path;
    const headBuf = Buffer.alloc(MEDIA_HEAD);
    const headLen = isFile ? readSync(fd, headBuf, 0, MEDIA_HEAD, 0) : 0;
    const head = headBuf.subarray(0, headLen);
    if (!askMedia({ kind, isClean, name, isFile, size: stat.size, isReal, head })) return undefined;
    // Rattle already verified 0 < stat.size <= 64 MiB and matching magic bytes in head.
    const bytes = Buffer.allocUnsafe(stat.size);
    const copied = Math.min(headLen, stat.size);
    head.copy(bytes, 0, 0, copied);
    let offset = copied;
    while (offset < stat.size) {
      const read = readSync(fd, bytes, offset, stat.size - offset, offset);
      if (read === 0) return undefined;
      offset += read;
    }
    const probe = Buffer.allocUnsafe(1);
    if (readSync(fd, probe, 0, 1, offset) !== 0) return undefined;
    const after = fstatSync(fd);
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) return undefined;
    return { stat: after, bytes };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function localMedia(run: Run, dir: string, tmp: string, keys: string[], clean: boolean): Run {
  if (!askMediaId(run.id)) throw new Error('ID local invalid');
  const root = join(dir, 'runs', run.id);
  mkdirSync(join(dir, 'runs'), { recursive: true, mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  const midsceneId = 'local-' + run.id;
  const results = join(root, 'test-results', midsceneId);
  const shots = join(results, 'records', 'screenshots');
  mkdirSync(shots, { recursive: true, mode: 0o700 });
  const names = askShotNames((run.steps ?? []).map((step) => step.status), keys.length);
  const steps = (run.steps ?? []).map((step, index) => {
    const key = { Failure: 'failure', Own: keys[index], Missing: undefined }[names[index]];
    const shot = key === undefined ? undefined : media('Shot', clean, join(tmp, 'shots'), key + '.png');
    if (!shot) return step;
    const file = createHash('sha256').update(shot.bytes).digest('hex') + '.png';
    writeFileSync(join(shots, file), shot.bytes, { mode: 0o600 });
    const screenshot = { storage: 'file', path: './screenshots/' + file, capturedAt: shot.stat.mtimeMs };
    return { ...step, uiContext: { screenshot } };
  });
  const summary = { projects: [{ cases: [{ steps }] }] };
  writeFileSync(join(results, 'summary.json'), JSON.stringify(summary), { mode: 0o600 });
  const videos = join(tmp, 'video');
  const dest = join(root, 'video');
  let films = 0;
  if (existsSync(videos) && realpathSync(videos) === videos) {
    // Placed by their times alone; media() then checks and reads one film at a time, up to 64 MiB each.
    const tabs = sortFilms(readdirSync(videos).map((file) => {
      const { size, mtimeMs, birthtimeMs } = lstatSync(join(videos, file));
      return { file, size, mtimeMs, birthtimeMs };
    }));
    const now = Date.now();
    for (const [at, { file }] of tabs.entries()) {
      const film = media('Film', clean, videos, file);
      if (!film) continue;
      mkdirSync(dest, { recursive: true, mode: 0o700 });
      writeFileSync(join(dest, file), film.bytes, { mode: 0o600 });
      // sortFilms keeps this order: created in turn and, for copies made within one tick of the clock, last modified first.
      // Never before the copy was created, which some file systems would take for an earlier creation.
      utimesSync(join(dest, file), film.stat.atime, new Date(now + (tabs.length - at) * 1000));
      films++;
    }
    if (films) writeFileSync(join(dest, '.complete'), '', { mode: 0o600 });
  }
  if (askLacksMedia({ path: run.casePath, status: run.status, films, keys: keys.length, haveShots: steps.map((step) => 'uiContext' in step) })) {
    return { ...run, midsceneId, status: 'error', error: 'Lipsesc capturi sau filmarea locală.' };
  }
  return { ...run, midsceneId };
}
