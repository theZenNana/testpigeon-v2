import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Run } from './store.ts';

// The harness only sees a fresh temporary directory. Import images and flushed tab videos, never its raw logs.
function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size > 0 && stat.size <= 64 * 1024 * 1024 && realpathSync(path) === path) return stat;
}

export function localMedia(run: Run, dir: string, tmp: string, keys: string[], clean: boolean): Run {
  if (!/^[0-9a-f]{32}$/.test(run.id)) throw new Error('ID local invalid');
  const root = join(dir, 'runs', run.id);
  mkdirSync(join(dir, 'runs'), { recursive: true, mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  const midsceneId = 'local-' + run.id;
  const results = join(root, 'test-results', midsceneId);
  const shots = join(results, 'records', 'screenshots');
  mkdirSync(shots, { recursive: true, mode: 0o700 });
  const steps = (run.steps ?? []).map((step, index) => {
    const key = step.status === 'failed' ? 'failure' : keys[index];
    const path = join(tmp, 'shots', key + '.png');
    const stat = regular(path);
    if (!stat) return step;
    const image = readFileSync(path);
    if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return step;
    const file = createHash('sha256').update(image).digest('hex') + '.png';
    writeFileSync(join(shots, file), image, { mode: 0o600 });
    const screenshot = { storage: 'file', path: './screenshots/' + file, capturedAt: stat.mtimeMs };
    return { ...step, uiContext: { screenshot } };
  });
  const summary = { projects: [{ cases: [{ steps }] }] };
  writeFileSync(join(results, 'summary.json'), JSON.stringify(summary), { mode: 0o600 });
  const videos = join(tmp, 'video');
  const dest = join(root, 'video');
  let count = 0;
  if (clean && existsSync(videos) && realpathSync(videos) === videos) {
    mkdirSync(dest, { mode: 0o700 });
    for (const name of readdirSync(videos)) {
      const path = join(videos, name);
      if (!/^(?:page@)?[a-f0-9]{32}\.webm$/.test(name)) continue;
      const stat = regular(path);
      if (!stat) continue;
      const bytes = readFileSync(path);
      if (bytes.subarray(0, 4).toString('hex') !== '1a45dfa3') continue;
      writeFileSync(join(dest, name), bytes, { mode: 0o600 });
      // The console sorts by mtime. Show the tabs in the order Chromium opened them.
      utimesSync(join(dest, name), stat.atime, stat.birthtime);
      count++;
    }
    if (count) writeFileSync(join(dest, '.complete'), '', { mode: 0o600 });
  }
  const expected = run.casePath.endsWith('/invitation-cold.ts') ? 3 : run.casePath.includes('/invitation-') ? 2 : 1;
  if (run.status === 'passed' && (count < expected || steps.length !== keys.length || steps.some(step => !('uiContext' in step)))) {
    return { ...run, midsceneId, status: 'error', error: 'Lipsesc capturi sau filmarea locală.' };
  }
  return { ...run, midsceneId };
}
