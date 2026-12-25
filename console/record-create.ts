// A new browser case recorded live: the run holds the target while perform drives the browser, and its YAML lands in
// cases/ only after every step passed and the run is still running. Anything else leaves a failed run and no case.
import { createHash, randomBytes } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { askNames, askRecorded } from './rattle.ts';
import { redact, redactFull } from './result.ts';
import { site } from './site.ts';
import type { Run, Store } from './store.ts';

const NAMES = { slug: 'slug: lowercase letters, digits and -, at most 100 characters', title: 'title: one line of 1-120 characters, without ${' };
const ENDS = { steps: 'not every step passed', yaml: 'the recording returned no YAML', stopped: 'the run is no longer running' };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// midscene.config.ts would load .env over the target, and a symlinked cases/ would publish outside the project.
function checkRoot(root: string, casePath: string): void {
  if (lstatSync(join(root, '.env'), { throwIfNoEntry: false })) throw new Error('.env exists in the Midscene project; move it away first');
  if (!lstatSync(join(root, 'cases'), { throwIfNoEntry: false })?.isDirectory()) throw new Error('cases/ is not a real directory');
  if (lstatSync(join(root, casePath), { throwIfNoEntry: false })) throw new Error(`${casePath} already exists`);
}

/** perform fills run.steps, commit and the rest, and returns the YAML only when the recording succeeded. */
export async function createRecording(store: Store, root: string, dir: string, slug: string, title: string,
  perform: (run: Run, runDir: string) => Promise<string>): Promise<Run> {
  const wrong = askNames(slug, title);
  if (wrong) throw new Error(NAMES[wrong]);
  // Both reach the history, the case file name and the YAML; the messages never quote what would be masked.
  if (redactFull(slug) !== slug) throw new Error('slug: holds a secret shape or a home path');
  if (redactFull(title) !== title) throw new Error('title: holds a secret shape or a home path');
  const casePath = `cases/${slug}.yaml`;
  checkRoot(root, casePath);
  const id = randomBytes(16).toString('hex');
  const startedAt = new Date().toISOString();
  const run: Run = {
    id, midsceneId: 'live-' + id, recording: true, casePath, title, status: 'running',
    target: site.testUrl, queuedAt: startedAt, startedAt, verifyDb: true,
  };
  // Throws while another run holds the target; nothing of this recording exists yet.
  store.beginRecording(run);
  const file = join(root, casePath);
  let published: number | undefined;
  const ended = () => {
    const endedAt = new Date().toISOString();
    return { endedAt, durationMs: Date.parse(endedAt) - Date.parse(startedAt) };
  };
  try {
    const runDir = join(dir, 'runs', id);
    mkdirSync(join(dir, 'runs'), { recursive: true, mode: 0o700 });
    mkdirSync(runDir, { mode: 0o700 });
    const yaml = await perform(run, runDir);
    const flaw = askRecorded({ steps: run.steps ?? [], yaml, status: store.get(id)?.status });
    if (flaw) throw new Error(ENDS[flaw]);
    checkRoot(root, casePath);
    // Written whole under a git-ignored name, then hard-linked: the case appears complete or not at all, never over a file.
    const temp = join(root, 'cases', `.${slug}.${id}.bak-tmp`);
    writeFileSync(temp, yaml, { flag: 'wx' });
    try {
      linkSync(temp, file);
      published = statSync(temp).ino;
    } finally {
      unlinkSync(temp);
    }
    store.finish({ ...run, status: 'passed', hash: createHash('sha256').update(yaml).digest('hex'), ...ended() });
    const saved = store.get(id);
    if (saved?.status !== 'passed') throw new Error(`the run ended ${saved?.status ?? 'missing'}, not passed`);
    return saved;
  } catch (error) {
    // Remove only the file this call linked; a run interrupted meanwhile keeps its own verdict in the history.
    if (published !== undefined && statSync(file, { throwIfNoEntry: false })?.ino === published) unlinkSync(file);
    store.finish({ ...run, status: 'failed', ...ended(), error: redact(message(error)) });
    throw error;
  }
}
