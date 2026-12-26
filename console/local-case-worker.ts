// Runs one local case of the pack in a process of its own: node --import tsx console/local-case-worker.ts cases/local/<slug>.ts
// TMPDIR is private to the run and takes steps.json, shots/ and video/. MSQA_HASH is the version the console queued.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { localCase, shotKey, type LocalReport } from './local-cases.ts';
import type { LocalStep } from './pack.ts';

const { TMPDIR: tmp, MSQA_HASH: hash } = process.env;
const path = process.argv[2];
const it = localCase(path);
if (!tmp || !it) throw new Error(`the pack declares no local case ${path}`);
// The console keeps the pack it loaded at its start, and this process has just read it again.
if (it.hash !== hash) throw new Error(`${path} changed since the console loaded the pack; restart the console`);

const shots = join(tmp, 'shots');
mkdirSync(shots, { mode: 0o700 });
const size = { width: 1440, height: 900 };
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: size, recordVideo: { dir: join(tmp, 'video'), size }, serviceWorkers: 'block' });
const page = await context.newPage();

const report: LocalReport = { steps: [], done: false };
// Written whole at every change, so a run that is killed still shows how far it got.
const save = () => {
  writeFileSync(join(tmp, 'steps.json.part'), JSON.stringify(report), { mode: 0o600 });
  renameSync(join(tmp, 'steps.json.part'), join(tmp, 'steps.json'));
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 4000);
const photographFailure = () => page.screenshot({ path: join(shots, 'failure.png'), timeout: 5000 }).catch(() => {});

const step: LocalStep = async (name, action) => {
  const entry: LocalReport['steps'][number] = { name: String(name), status: 'failed' };
  const key = shotKey(report.steps.push(entry) - 1);
  save();
  try {
    await action();
    await page.screenshot({ path: join(shots, `${key}.png`) });
    entry.status = 'passed';
  } catch (error) {
    entry.error = message(error);
    await photographFailure();
    throw error;
  } finally {
    save();
  }
};

save();
try {
  await it.run(page, step);
} catch (error) {
  report.error = message(error);
  // An error between the steps gets a step of its own, which shows its screenshot.
  if (!report.steps.some(({ status }) => status === 'failed')) {
    await photographFailure();
    report.steps.push({ name: 'În afara pașilor', status: 'failed', error: report.error });
  }
}
// The film is whole only once its context is closed.
await context.close();
await browser.close();
report.done = true;
save();
// A server the pack left open must not hold the process until the time limit.
process.exit(report.error === undefined ? 0 : 1);
