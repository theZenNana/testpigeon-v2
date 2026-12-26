// The local cases a pack declares in localTests, next to the fixed ones of invitations.ts. Their code never runs in the console:
// each run is a child process, local-case-worker.ts, under the limit rattle/rules/11-local gave the case.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Schema from 'effect/Schema';
import type { CatalogEntry } from './catalog.ts';
import { isInvitation, LOCAL } from './invitations.ts';
import { localMedia } from './local-media.ts';
import { loadPack, PACK, type PackLocalCase } from './pack.ts';
import { askIsLocalCasePath, askLocalCaseVerdict, askValidateLocalCase } from './rattle-local.ts';
import { redact } from './result.ts';
import { UnsweptError, type ChildOutcome, type runChild } from './runner.ts';
import type { Run } from './store.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Tests replace the worker with one that starts no browser.
export const io = { worker: fileURLToPath(new URL('./local-case-worker.ts', import.meta.url)) };

export interface LocalCase {
  path: string;
  title: string;
  tags: string[];
  timeoutMs: number;
  hash: string;
  run: PackLocalCase['run'];
}

const FLAWS = {
  BadSlug: 'the slug takes 1-100 lowercase letters, digits and -, and does not start with -',
  BadTimeout: 'timeoutMs is out of range',
  BadTag: 'a tag is blank, too long or names an empty zone or group',
  DuplicateZone: 'two tags name a zone',
  ReservedZone: 'the zone is reserved',
};

/** The declared cases by path, or a throw at the first one that is refused. */
export function readLocalCases(tests: readonly PackLocalCase[]): Map<string, LocalCase> {
  const cases = new Map<string, LocalCase>();
  for (const { slug, title, tags = [], timeoutMs, revision = '', run } of tests) {
    const refuse = (why: string) => new Error(`localTests ${JSON.stringify(slug)}: ${why}`);
    // A pack may be plain JavaScript, so its types are checked here.
    if (typeof title !== 'string' || !title.trim() || typeof revision !== 'string' || typeof run !== 'function')
      throw refuse('needs a title and a run function, and a revision is a text');
    const check = askValidateLocalCase(slug, timeoutMs, tags);
    if (check.rejected) throw refuse(FLAWS[check.rejected]);
    const path = `cases/local/${slug}.ts`;
    if (!askIsLocalCasePath(path)) throw refuse(`${path} is not the path of a local case`);
    if (isInvitation(path)) throw refuse(`${path} is a built-in scenario`);
    if (cases.has(path)) throw refuse('the slug is declared twice');
    const hash = createHash('sha256')
      .update([path, title, JSON.stringify(check.tags), check.timeoutMs, revision, run.toString()].join('\0')).digest('hex');
    cases.set(path, { path, title, tags: check.tags, timeoutMs: check.timeoutMs, hash, run });
  }
  return cases;
}

const declared = readLocalCases((await loadPack()).localTests ?? []);
export const localCase = (path: string): LocalCase | undefined => declared.get(path);
/** A built-in scenario or a case of the pack: it runs on the local target, without a model. */
export const isLocalCase = (path: string): boolean => isInvitation(path) || declared.has(path);
export const localCases = (): CatalogEntry[] =>
  [...declared.values()].map(({ path, title, tags, hash }) => ({ path, title, tags: [...tags], hash }));

/** What the worker writes in TMPDIR/steps.json. A step is failed until it ends well; done comes last, after the film is whole. */
const Report = Schema.Struct({
  steps: Schema.Array(Schema.Struct({
    name: Schema.String, status: Schema.Literals(['passed', 'failed']), error: Schema.optionalKey(Schema.String),
  })),
  error: Schema.optionalKey(Schema.String),
  done: Schema.Boolean,
});
export type LocalReport = { steps: { name: string; status: 'passed' | 'failed'; error?: string }[]; error?: string; done: boolean };
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report));
/** The screenshot of a step, by its place: a report never names a file. */
export const shotKey = (index: number) => `step-${index + 1}`;

// Pack code shares the process that writes it, so it is read like any foreign file: no link, no device, at most 1 MiB.
function readReport(tmp: string): typeof Report.Type | undefined {
  const file = join(tmp, 'steps.json');
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('steps.json is not a report');
    return decodeReport(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function result(run: Run, outcome: ChildOutcome, report: typeof Report.Type | undefined, timeoutMs: number): Run {
  const { stopped, clean, code } = outcome;
  const steps = (report?.steps ?? []).map(({ name, status, error }) => ({ name: redact(name), status, ...(error && { error: redact(error) }) }));
  const status = askLocalCaseVerdict({
    isAborted: stopped === 'aborted', isTimedOut: stopped === 'timeout', isClean: clean,
    hasError: code !== 0 || !report?.done || report.error !== undefined,
    stepCount: steps.length, anyStepFailed: steps.some((step) => step.status === 'failed'),
  });
  const why = {
    passed: undefined,
    interrupted: 'aborted',
    error: stopped ? `timed out after ${timeoutMs / 1000} s` : 'Proces local rămas activ',
    failed: report?.error ?? (steps.length ? `child exited with ${code} before every step passed` : 'the case ran no step'),
  }[status];
  const endedAt = new Date().toISOString();
  return { ...run, endedAt, durationMs: Date.parse(endedAt) - Date.parse(run.startedAt ?? run.queuedAt), status, steps,
    ...(why && { error: redact(why) }), ...(!clean && { blocked: true }) };
}

export async function executeLocalCase(run: Run, signal: AbortSignal, start: typeof runChild, dir: string): Promise<Run> {
  const it = localCase(run.casePath);
  if (!it || run.hash !== it.hash || run.target !== LOCAL || run.engine !== 'playwright' || run.model !== undefined || run.verifyDb !== true)
    throw new Error('Scenariu local invalid sau schimbat. Reîncarcă lista.');
  if (lstatSync(join(PACK, '.env'), { throwIfNoEntry: false })) throw new Error('.env exists in the scenario pack; move it away first');
  const tmp = mkdtempSync('/tmp/msqa-local-');
  let outcome: ChildOutcome | undefined;
  let isUnswept = false;
  try {
    outcome = await start([process.execPath, '--import', 'tsx', io.worker, it.path], {
      cwd: ROOT, signal, timeoutMs: it.timeoutMs,
      env: { HOME: homedir(), PATH: process.env.PATH ?? '/usr/bin', TMPDIR: tmp, MSQA_PACK: PACK, MSQA_HASH: it.hash },
    });
    const hasEnded = outcome.clean && !outcome.stopped;
    let report: typeof Report.Type | undefined;
    try {
      report = readReport(tmp);
    } catch (error) {
      // A run that was stopped or left something behind keeps that as its reason.
      if (hasEnded) throw error;
    }
    // Without a report the case never started: the browser, the pack or its version.
    if (!report && hasEnded) throw new Error(`child exited with ${outcome.code} and no steps: ${outcome.stderr}`);
    const done = result(run, outcome, report, it.timeoutMs);
    return localMedia(done, dir, tmp, (done.steps ?? []).map((_, index) => shotKey(index)), outcome.clean);
  } catch (error) {
    isUnswept = error instanceof UnsweptError;
    throw error;
  } finally {
    // Keep TMPDIR whenever child processes may still be alive, matching runner.ts.
    if (outcome?.clean !== false && !isUnswept) rmSync(tmp, { recursive: true, force: true });
  }
}
