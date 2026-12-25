import { isInvitation, LOCAL } from './invitations.ts';
// Run history and persistent queue of the Midscene console, in one SQLite file the server and runners share.
// A row keeps the whole Run as JSON; generated columns expose the fields the queue filters and indexes on.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ARCHIVE, CHAT, evalPrefix, isEval, placement, type CategoryCase, type Placement } from './categories.ts';
import { isReviewModel, REVIEW_MODELS, TRIAGE, type ReviewModel } from './models.ts';
import { acceptedDecision, type StageProof } from './stage-proof.ts';
import { openScenarios } from './scenarios.ts';

export { isEval, type Placement } from './categories.ts';
export { isReviewModel, REVIEW_MODELS, type ReviewModel } from './models.ts';

export type Status = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'interrupted';

export interface Run {
  id: string;
  casePath: string;
  title: string;
  status: Status;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  model?: string;
  actualModel?: string;
  decision?: StageProof['decision'];
  target?: string;
  parentId?: string;
  hash?: string;
  midsceneId?: string;
  report?: string;
  error?: string;
  warnings?: string[];
  steps?: { startedAt?: number; endedAt?: number; name: string; status: string; durationMs?: number; error?: string }[];
  commit?: string;
  retries?: number;
  batchId?: string;
  /** Reviewers a failure needs, case or global, captured when the run entered the queue; [] means off, absent an older run. */
  requiredReviewModels?: ReviewModel[];
  blocked?: boolean;
  /** Browser runs only: false skips the database checks; absent, an older run, counts as true. */
  verifyDb?: boolean;
  /** Set on a running run by cancel: the scheduler stops it and it ends interrupted. */
  cancelled?: boolean;
  /** A manual Playwright recording that writes a new case's YAML, started by beginRecording, never queued. */
  recording?: boolean;
  /** 'playwright': the deterministic replay of a confirmed case, without a model; absent: a Midscene run. */
  engine?: 'playwright';
  /** The model class a Midscene run of a native case confirms; absent on older runs, which confirm nothing. */
  stage?: Stage;
  /** How a staged run was launched: 'large' and 'full' may repeat stage large; 'full' then continues along its chain. */
  mode?: 'full' | 'large' | 'small';
  /** Full runs only: the small model of the next stage and whether Playwright follows it. */
  chain?: { smallModel: string; playwright: boolean };
  /** The full run whose passed stage queued this one; finish writes it, enqueue refuses it. */
  continuedFrom?: string;
}

export type Stage = 'large' | 'small';
export interface ScenarioState {
  large?: Run;
  small?: Run;
  playwright?: Run;
  complete: boolean;
  next: Stage | 'playwright' | 'complete';
}

export interface ActiveBatch {
  id: string;
  title: string;
  queuedAt: string;
  queued: number;
  running: number;
}

export interface RunMedia {
  screenshotCount: number;
  firstScreenshot?: string;
  hasVideo: boolean;
}

export interface RunAnalysis {
  body: string;
  author: string;
  createdAt: string;
  /** Second of the run's video the note points at. */
  videoSec?: number;
}

export type Review = {
  id: number;
  runId: string;
  model: ReviewModel;
  status: 'queued' | 'running' | 'confirmed' | 'disputed' | 'unclear' | 'error';
  requestedAt: string;
  finishedAt?: string;
  body?: string;
  traceId?: string;
};
export type ReviewState = 'none' | 'pending' | 'validated' | 'attention';
/** 0..N distinct available reviewers; [] is off. */
const isReviewList = (models: unknown): models is ReviewModel[] =>
  Array.isArray(models) && new Set(models).size === models.length && models.every(isReviewModel);
const isRunModel = (model: unknown): model is string => typeof model === 'string' && /^\S+$/.test(model);

export interface RunFilters {
  /** Runs whose model reviews are in this state; finished browser runs only. */
  review?: ReviewState;
  status?: string;
  media?: string | boolean;
  video?: string | boolean;
  photo?: string | boolean;
  hideEvals?: string | boolean;
  kind?: string;
  zone?: string;
  group?: string;
  case?: string;
  model?: string;
  target?: string;
  q?: string;
  page?: string | number;
  /** '1' lists the archived runs instead of the current ones. */
  archive?: string;
}

const schema = `
create table if not exists run_media (
  run_id text primary key,
  screenshot_count integer not null default 0,
  first_screenshot text,
  has_video integer not null default 0
);
create table if not exists runs (
  data text not null check (json_valid(data)),
  id text not null generated always as (data ->> 'id') virtual,
  status text not null generated always as (data ->> 'status') virtual,
  target text generated always as (data ->> 'target') virtual,
  blocked integer generated always as (data ->> 'blocked') virtual,
  queued_at text not null generated always as (data ->> 'queuedAt') virtual,
  midscene_id text generated always as (data ->> 'midsceneId') virtual
);
create unique index if not exists runs_id on runs (id);
create unique index if not exists runs_midscene_id on runs (midscene_id);
-- At most one running or blocked run per target, whatever path writes the row.
create unique index if not exists runs_target_busy on runs (target) where status = 'running' or blocked;
create index if not exists runs_queue on runs (status, queued_at);
create table if not exists case_triage (
  case_path text primary key,
  status text not null check (status = 'useless'),
  updated_at text not null
);
-- The zone and group a user moved a case to; a case without a row keeps the place the catalog gives it.
create table if not exists case_groups (
  case_path text primary key,
  zone text not null,
  group_name text not null
);
-- An archived run keeps its row in runs and run_media; this row only moves it out of the current history.
create table if not exists run_archive (
  run_id text primary key,
  archived_at text not null
);
-- Notes a person adds to a finished run, append-only; the run's own JSON stays as the runner wrote it.
create table if not exists run_analyses (
  id integer primary key,
  run_id text not null,
  body text not null,
  author text not null,
  created_at text not null,
  video_sec real
);
-- Model reviews of a finished run, one row per request; a retry adds a row, the old ones stay as history.
create table if not exists run_reviews (
  id integer primary key,
  run_id text not null,
  model text not null,
  status text not null check (status in ('queued','running','confirmed','disputed','unclear','error')),
  requested_at text not null,
  finished_at text,
  body text,
  trace_id text
);
create index if not exists run_reviews_run_model on run_reviews (run_id, model);
-- The global reviewers of a failed or errored browser run, as a JSON array in the chosen order; no row means none.
create table if not exists auto_review (
  id integer primary key check (id = 1),
  models text not null check (json_valid(models))
);
create table if not exists default_model (
  id integer primary key check (id = 1),
  model text not null
);
-- A browser case's own choices; null inherits the global one, reviews '[]' turns its automatic review off.
create table if not exists case_policies (
  case_path text primary key,
  run_model text,
  reviews text check (json_valid(reviews))
);
-- One row per data migration already applied to this file.
create table if not exists migrations (name text primary key);
`;

/** The tab a page shows: the case's own kind, then ?kind=, then ?zone=Chat or the old ?zone=Evaluri links; browser otherwise. */
export const pageKind = (filters: RunFilters): 'eval' | 'browser' =>
  filters.case ? (isEval(filters.case) ? 'eval' : 'browser')
  : filters.kind === 'eval' || filters.kind === 'browser' ? filters.kind
  : filters.zone === CHAT || filters.zone === 'Evaluri' ? 'eval' : 'browser';

/** ?zone= on a tab. Old ?zone=Evaluri links on the evaluations tab name its Chat zone; a case moved by hand to Evaluri still matches. */
export const zoneMatches = (evals: boolean, filter: string | undefined, zone: string) =>
  !filter || zone === filter || (evals && filter === 'Evaluri' && zone === CHAT);

const toRun = (row: Record<string, unknown> | undefined) => (row ? (JSON.parse(String(row.data)) as Run) : undefined);

const assertTerminal = (run: Run) => {
  if (run.status === 'queued' || run.status === 'running') throw new Error(`run ${run.id}: status ${run.status} is not terminal`);
};

const joined = ' from runs left join run_media on runs.id = run_media.run_id';
const hasMedia = '(screenshot_count > 0 or has_video = 1)';
const enabled = (value?: string | boolean) => value === '1' || value === true;
const PAGE_SIZE = 50;
const CANCELLED = 'Anulată din consolă';
const terminal = "status in ('passed','failed','error','interrupted')";
// The one rule for current vs archived history, on any query that reads runs.
const scope = (archive?: string | boolean) =>
  `${enabled(archive) ? '' : 'not '}exists (select 1 from run_archive where run_archive.run_id = runs.id)`;
// What one click archives: finished, not holding a target, still current. Queued, running and blocked runs stay.
const archivable = `${terminal} and coalesce(blocked, 0) = 0 and ${scope()}`;
// What a model can review: a finished browser run, archived or not.
const reviewable = `${terminal} and data ->> 'casePath' not glob '${evalPrefix}*'`;
// reviewState in SQL: only the latest review of each model counts, and a failure needs one from every required model.
const runReviewState = `(select case when count(*) = 0 then 'none'
    when sum(run_reviews.status in ('queued','running')) then 'pending'
    when min(run_reviews.status = 'confirmed') and (runs.status not in ('failed','error') or not exists (
      select 1 from json_each(runs.data, '$.requiredReviewModels') required
      where required.value not in (select model from run_reviews mine where mine.run_id = runs.id))) then 'validated'
    else 'attention' end
  from run_reviews where id in (select max(id) from run_reviews where run_id = runs.id group by model))`;

export function latestReviews(reviews: Review[]) {
  const latest = new Map<string, Review>();
  for (const review of reviews) if ((latest.get(review.model)?.id ?? -1) < review.id) latest.set(review.model, review);
  return latest;
}

export function requiredAnswers(models: readonly string[], reviews: Review[]): number {
  const latest = latestReviews(reviews);
  return models.filter(model => ['confirmed', 'disputed', 'unclear'].includes(latest.get(model)?.status ?? '')).length;
}

/** required: the run's requiredReviewModels when it failed or errored; another model's answer never stands in for one. */
export function reviewState(reviews: Review[], required: readonly string[] = []): ReviewState {
  const latest = latestReviews(reviews);
  const statuses = [...latest.values()].map((review) => review.status);
  return !statuses.length ? 'none'
    : statuses.some((status) => status === 'queued' || status === 'running') ? 'pending'
    : statuses.every((status) => status === 'confirmed') && required.every((model) => latest.has(model)) ? 'validated' : 'attention';
}

// The models of each class. The large ones after Opus 5.5 run only as an explicit preference and keep their history valid.
const STAGE_MODELS: Record<Stage, readonly string[]> = {
  large: [TRIAGE, 'claude-opus-5-5', 'sub/gpt-6-astra', 'sub/gpt-6.1-sol', 'sub/gpt-5.6-sol', 'sub/gpt-5.6-terra', 'sub/gpt-5.5'],
  small: ['sub/gpt-5.6-luna', 'sub/glm-5.3-flash'],
};
// Defaults outside the automatic Gemini check of active deterministic cases.
const STAGE_DEFAULTS: Record<Stage, readonly string[]> = { large: ['claude-opus-5-5'], small: STAGE_MODELS.small };
export const modelStage = (id: string): Stage | undefined =>
  STAGE_MODELS.large.includes(id) ? 'large' : STAGE_MODELS.small.includes(id) ? 'small' : undefined;
/** preferred when it is of the stage's class, '' when that one is not offered; else the first offered default of the stage, ''
 * when none is. */
export const stageModel = (stage: Stage, models: readonly string[], preferred?: string,
  entry?: CategoryCase & { playwright?: boolean }): string =>
  preferred !== undefined && preferred !== TRIAGE && modelStage(preferred) === stage ? (models.includes(preferred) ? preferred : '')
  : stage === 'large' && entry?.playwright && ROOT_CASE.test(entry.path) && placement(entry).zone !== ARCHIVE &&
      models.includes(TRIAGE) && models.includes('claude-opus-5-5') ? TRIAGE
  : STAGE_DEFAULTS[stage].find((id) => models.includes(id)) ?? '';
/** The model stage a case runs next: large until large confirms, small after it, Playwright and complete included. */
export const nextStage = (state: Pick<ScenarioState, 'next'>): Stage => (state.next === 'large' ? 'large' : 'small');

/** One YAML version from history newest first: the newest run of each stage and the first stage not confirmed. A stage
 * confirms on a strict pass started after the stage before it ended; its newest run of any status replaces an older pass. */
export function scenarioState(entry: { path: string; hash: string; playwright?: boolean }, runs: readonly Run[]): ScenarioState {
  const mine = runs.filter((run) => run.casePath === entry.path && run.hash === entry.hash && !run.recording);
  const large = mine.find((run) => run.engine === undefined && run.stage === 'large');
  const small = mine.find((run) => run.engine === undefined && run.stage === 'small');
  const playwright = mine.find((run) => run.engine === 'playwright');
  const passed = (run: Run | undefined, stage?: Stage): run is Run => run?.status === 'passed' && (stage
    ? run.model !== undefined && run.actualModel === run.model && modelStage(run.model) === stage &&
      (run.model !== TRIAGE || acceptedDecision(run.decision))
    : run.model === undefined && run.stage === undefined && run.verifyDb === true);
  const after = (run: Run, before: Run) => Date.parse(run.startedAt ?? '') >= Date.parse(before.endedAt ?? '');
  const next = !passed(large, 'large') ? 'large'
    : !passed(small, 'small') || !after(small, large) ? 'small'
    : entry.playwright === true && (!passed(playwright) || !after(playwright, small)) ? 'playwright' : 'complete';
  return { ...(large ? { large } : {}), ...(small ? { small } : {}), ...(playwright ? { playwright } : {}), complete: next === 'complete', next };
}

const toReview = (row: Record<string, unknown>): Review => ({
  id: Number(row.id),
  runId: String(row.run_id),
  model: row.model as ReviewModel,
  status: row.status as Review['status'],
  requestedAt: String(row.requested_at),
  ...(row.finished_at === null ? {} : { finishedAt: String(row.finished_at) }),
  ...(row.body === null ? {} : { body: String(row.body) }),
  ...(row.trace_id === null ? {} : { traceId: String(row.trace_id) }),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A case directly under cases/: what a recording writes and what the stages run.
const ROOT_CASE = /^cases\/[a-z0-9][a-z0-9-]{0,99}\.yaml$/;
const HASH = /^[0-9a-f]{64}$/;
const ANSWERS = ['confirmed', 'disputed', 'unclear', 'error'];

/** A browser test past this is too slow: the runs page marks it in red, whatever its status. */
export const SLOW_MS = 60_000;
/** Past SLOW_MS, finished or still running; evaluations wait for a model and have no limit. */
export const isSlow = (run: Run, now = Date.now()) => !isEval(run.casePath) && SLOW_MS <
  (run.durationMs ?? (run.status === 'running' && run.startedAt ? now - Date.parse(run.startedAt) : 0));
const slow = `coalesce(data ->> 'durationMs', case when status = 'running'
  then (julianday('now') - julianday(data ->> 'startedAt')) * 86400000 end, 0) > ${SLOW_MS}`;

function readMedia(rows: Record<string, unknown>[]): Map<string, RunMedia> {
  const media = new Map<string, RunMedia>();
  for (const row of rows) {
    if (row.run_id) media.set(String(row.run_id), {
      screenshotCount: Number(row.screenshot_count),
      ...(row.first_screenshot ? { firstScreenshot: String(row.first_screenshot) } : {}),
      hasVideo: !!row.has_video,
    });
  }
  return media;
}

// Include catalog entries with zero runs and historical paths whose YAML has since disappeared.
function runCategories(db: DatabaseSync, cases: CategoryCase[], groups: Map<string, Placement>, archive?: string | boolean) {
  const index = new Map<string, Placement & { count: number }>();
  for (const entry of cases) index.set(entry.path, { ...(groups.get(entry.path) ?? placement(entry)), count: 0 });
  for (const row of db.prepare("select data ->> 'casePath' as path, count(*) as n from runs where " + scope(archive) + ' group by path').all()) {
    const path = String(row.path);
    const place = index.get(path) ?? placement({ path, tags: [], placement: groups.get(path) });
    index.set(path, { ...place, count: Number(row.n) });
  }
  return index;
}

function history(db: DatabaseSync, filters: RunFilters, categories: ReturnType<typeof runCategories>) {
  const where: string[] = [scope(filters.archive)];
  const args: string[] = [];
  const evals = pageKind(filters) === 'eval';
  // A zone can be renamed or shared. Only the case path determines its tab.
  const paths = [...categories].filter(([path, place]) => isEval(path) === evals
    && zoneMatches(evals, filters.zone, place.zone) && (!filters.group || place.group === filters.group));
  where.push("data ->> 'casePath' in (select value from json_each(?))");
  args.push(JSON.stringify(paths.map(([path]) => path)));
  if (filters.case) { where.push("data ->> 'casePath' = ?"); args.push(filters.case); }
  if (filters.model) { where.push("data ->> 'model' = ?"); args.push(filters.model); }
  if (filters.target) { where.push("coalesce(nullif(target, ''), '@auto') = ?"); args.push(filters.target); }
  if (enabled(filters.media)) where.push(hasMedia);
  if (enabled(filters.video)) where.push('has_video = 1');
  if (enabled(filters.photo)) where.push('screenshot_count > 0');
  if (filters.review) { where.push(reviewable, runReviewState + ' = ?'); args.push(filters.review); }
  if (filters.q?.trim()) {
    // instr treats %, _ and backslashes literally. Search decoded step strings, including quoted errors.
    where.push(`(instr(fold(id), ?) or instr(fold(data ->> 'title'), ?) or instr(fold(data ->> 'casePath'), ?)
      or instr(fold(data ->> 'batchId'), ?) or instr(fold(data ->> 'error'), ?) or exists (
        select 1 from json_each(data, '$.steps') where instr(fold(value ->> 'name'), ?) or instr(fold(value ->> 'error'), ?)))`);
    args.push(...Array(7).fill(filters.q.trim().toLocaleLowerCase('ro')));
  }
  const clause = () => ' where ' + where.join(' and ');
  const counts: Record<Status, number> = { queued: 0, running: 0, passed: 0, failed: 0, error: 0, interrupted: 0 };
  let video = 0, photo = 0, slowCount = 0;
  for (const row of db.prepare(`select status, count(*) as n, count(*) filter (where has_video = 1) as video,
    count(*) filter (where screenshot_count > 0) as photo, count(*) filter (where ${slow}) as slow` + joined + clause() + ' group by status').all(...args)) {
    counts[row.status as Status] = Number(row.n);
    if (!evals) slowCount += Number(row.slow);
    if (!filters.status || filters.status === row.status || (filters.status === 'active' && ['running', 'queued'].includes(String(row.status)))) {
      video += Number(row.video);
      photo += Number(row.photo);
    }
  }
  const all = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const active = counts.running + counts.queued;
  const status = filters.status;
  const total = !status ? all : status === 'active' ? active : status === 'slow' ? slowCount : Object.hasOwn(counts, status) ? counts[status as Status] : 0;
  if (status === 'active') where.push("status in ('queued','running')");
  else if (status === 'slow') where.push(evals ? '0' : slow);
  else if (status) { where.push('status = ?'); args.push(status); }
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(filters.page)) || 1));
  const rows = db.prepare('select data, run_media.*' + joined + clause() +
    ' order by queued_at desc, runs.rowid desc limit ? offset ?').all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const choices = (expr: string) => db.prepare('select distinct ' + expr + ' as choice from runs where ' + scope(filters.archive)).all()
    .flatMap(({ choice }) => choice ? [String(choice)] : []);
  return {
    runs: rows.map((row) => toRun(row)!), media: readMedia(rows), page, pages, total, all, active, counts, slow: slowCount,
    blocked: db.prepare('select data from runs where blocked').all().map(row => toRun(row)!),
    categories, video, photo, models: choices("data ->> 'model'"), targets: choices('target'),
  };
}

function database(filename: string) {
  // timeout: a second process waits for the write lock instead of failing with SQLITE_BUSY.
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec(schema);
  db.function('fold', { deterministic: true }, (value) => String(value ?? '').toLocaleLowerCase('ro'));
  return db;
}

function mediaWriter(db: DatabaseSync) {
  const save = db.prepare(`insert or replace into run_media (run_id, screenshot_count, first_screenshot, has_video)
    values (?, ?, ?, ?)`);
  return (id: string, media: RunMedia): void => {
    save.run(id, media.screenshotCount, media.firstScreenshot ?? null, Number(media.hasVideo));
  };
}

// Standalone render(view) receives a snapshot. Reuse the SQL filters without opening any history file.
export function snapshotHistory(runs: Run[], media: Map<string, RunMedia> | undefined, filters: RunFilters, cases: CategoryCase[] = []) {
  const db = database(':memory:');
  try {
    const insert = db.prepare('insert into runs (data) values (?)');
    for (const run of [...runs].reverse()) insert.run(JSON.stringify(run));
    const setRunMedia = mediaWriter(db);
    for (const [id, item] of media ?? []) setRunMedia(id, item);
    return history(db, filters, runCategories(db, cases, new Map(), filters.archive));
  } finally {
    db.close();
  }
}

export function openStore(filename: string) {
  const db = database(filename);
  const unindexed = db.prepare('select data' + joined +
    ` where run_id is null and ${terminal} order by queued_at desc, runs.rowid desc limit ?`);
  const prepareTotals = (archive: boolean) => db.prepare(`select count(*) as total, count(*) filter (where status = 'running') as running,
    count(*) filter (where status = 'failed') as failed, count(*) filter (where has_video = 1) as video,
    count(*) filter (where screenshot_count > 0) as photo` + joined +
    " where (:kind is null or (data ->> 'casePath' glob :pattern) = :kind) and " + scope(archive));
  const currentTotals = prepareTotals(false);
  const archiveTotals = prepareTotals(true);
  const insertNew = db.prepare('insert into runs (data) values (?) on conflict (id) do nothing');
  const insertUnseen = db.prepare('insert into runs (data) values (?) on conflict do nothing');
  const selectAll = db.prepare('select data from runs order by queued_at desc, rowid desc');
  const selectStaged = db.prepare(`select data from runs where data ->> 'stage' is not null or data ->> 'engine' is not null
    order by queued_at desc, rowid desc`);
  const selectBatch = db.prepare("select data from runs where data ->> 'batchId' = ? order by rowid");
  const blockedTarget = db.prepare('select 1 from runs where target = ? and blocked');
  const selectCurrent = db.prepare(`select data from runs where ${scope()} order by queued_at desc, rowid desc`);
  const selectOne = db.prepare('select data from runs where id = ?');
  const selectArchived = db.prepare('select 1 from run_archive where run_id = ?');
  const selectArchivable = db.prepare(`select id from runs where ${archivable} order by id`);
  const insertArchive = db.prepare(`insert into run_archive (run_id, archived_at) select id, ? from runs where ${archivable}`);
  const listed = 'id in (select value from json_each(?))';
  const countArchivableIds = db.prepare(`select count(*) as n from runs where ${listed} and ${archivable}`);
  const insertArchiveIds = db.prepare(`insert into run_archive (run_id, archived_at) select id, ? from runs where ${listed} and ${archivable}`);
  const insertAnalysis = db.prepare('insert into run_analyses (run_id, body, author, created_at, video_sec) values (?, ?, ?, ?, ?)');
  // id breaks ties between notes written in the same millisecond.
  const selectAnalyses = db.prepare('select body, author, created_at, video_sec from run_analyses where run_id = ? order by created_at desc, id desc');
  const countReviewableIds = db.prepare(`select count(*) as n from runs where ${listed} and ${reviewable}`);
  // A pair gets a new row when it has none yet or its latest one failed; json_each values are deduplicated by the caller.
  const insertReviews = db.prepare(`insert into run_reviews (run_id, model, status, requested_at)
    select ids.value, models.value, 'queued', ? from json_each(?) ids, json_each(?) models
    where coalesce((select status from run_reviews where run_id = ids.value and model = models.value order by id desc limit 1), 'error') = 'error'`);
  const claimOldestReview = db.prepare(`update run_reviews set status = 'running'
    where id = (select id from run_reviews where status = 'queued' order by id limit 1) returning *`);
  const finishRunningReview = db.prepare(`update run_reviews set status = ?, body = ?, trace_id = ?, finished_at = ?
    where id = ? and status = 'running'`);
  const interruptRunningReviews = db.prepare("update run_reviews set status = 'error', finished_at = ? where status = 'running' returning id");
  // Retry only the first failed attempt of a mandatory reviewer. Keep its original trace.
  const retryRequired = db.prepare(`insert into run_reviews (run_id, model, status, requested_at)
    select r.run_id, r.model, 'queued', ? from run_reviews r join runs on runs.id = r.run_id
    where r.id = ? and r.status = 'error' and runs.status in ('failed','error')
    and r.model in (select value from json_each(runs.data, '$.requiredReviewModels'))
    and not exists (select 1 from run_reviews other where other.run_id = r.run_id and other.model = r.model and other.id <> r.id)`);
  // Newest first by id: one request writes all its rows with the same requested_at.
  const selectReviews = db.prepare(`select * from run_reviews where run_id in (select value from json_each(?)) order by id desc`);
  // Not a transaction: requestReviews and finish call it under their own write lock.
  const queueReviews = (ids: string[], models: string[]) =>
    Number(insertReviews.run(new Date().toISOString(), JSON.stringify(ids), JSON.stringify(models)).changes);
  const selectAutoReview = db.prepare('select models from auto_review');
  const selectCaseReviews = db.prepare('select case_path, reviews from case_policies where reviews is not null order by case_path');
  const selectCaseModels = db.prepare('select case_path, run_model from case_policies where run_model is not null order by case_path');
  /** [] is the case's explicit off; a case missing here inherits the global reviewers. */
  const caseReviews = (): Map<string, readonly string[]> =>
    new Map(selectCaseReviews.all().map(row => [String(row.case_path), JSON.parse(String(row.reviews)) as string[]]));
  const caseModels = (): Map<string, string> => new Map(selectCaseModels.all().map(row => [String(row.case_path), String(row.run_model)]));
  // :model and :reviews change only when their flag is set; a row left with neither inherits everything and goes.
  const savePolicy = db.prepare(`insert into case_policies (case_path, run_model, reviews) values (:path, :model, :reviews)
    on conflict (case_path) do update set run_model = iif(:setModel, excluded.run_model, run_model),
      reviews = iif(:setReviews, excluded.reviews, reviews)`);
  const dropEmptyPolicy = db.prepare('delete from case_policies where case_path = ? and run_model is null and reviews is null');
  const saveAutoReview = db.prepare('insert or replace into auto_review (id, models) values (1, ?)');
  const selectDefaultModel = db.prepare('select model from default_model');
  const saveDefaultModel = db.prepare('insert or replace into default_model (id, model) values (1, ?)');
  const clearDefaultModel = db.prepare('delete from default_model');
  const defaultModel = (): string | undefined => {
    const row = selectDefaultModel.get();
    return row && String(row.model);
  };
  // Raw, unavailable ids included: enqueue refuses them instead of reviewing with fewer models.
  const autoReviewModels = (): ReviewModel[] => {
    const row = selectAutoReview.get();
    return row ? JSON.parse(String(row.models)) as ReviewModel[] : [];
  };
  // The reviewers a new browser run freezes: the case's own, else the global ones; an unavailable id refuses the run.
  const frozenReviewers = (path: string, reviews = caseReviews(), global: readonly string[] = autoReviewModels()) => {
    if (isEval(path)) return undefined;
    if (isInvitation(path)) return [];
    const required = reviews.get(path) ?? global;
    if (!required.every(isReviewModel)) throw new Error('Unavailable reviewer in review settings');
    return required;
  };
  const queuedOnTarget = db.prepare("select 1 from runs where status = 'queued' and target = ?");
  const selectCase = db.prepare("select data from runs where data ->> 'casePath' = ? order by queued_at desc, rowid desc");
  const activeOnCase = db.prepare(`select data ->> 'mode' as mode from runs
    where data ->> 'casePath' = ? and id <> ? and status in ('queued','running')`);
  // A staged or Playwright run against its case's history, under enqueue's write lock; saved is the settings model.
  const checkStage = (run: Run, saved: string | undefined) => {
    const refuse = (why: string) => new Error(`run ${run.id}: ${why}`);
    const { hash, casePath, engine, stage, model, mode, chain } = run;
    if (typeof hash !== 'string' || !HASH.test(hash)) throw refuse('needs the case hash, 64 lowercase hex');
    if (typeof casePath !== 'string' || !ROOT_CASE.test(casePath)) throw refuse(`path must match ${ROOT_CASE}`);
    if (run.recording !== undefined) throw refuse('a recording has no stage');
    const { next } = scenarioState({ path: casePath, hash, playwright: true }, selectCase.all(casePath).map((row) => toRun(row)!));
    if (engine === 'playwright') {
      if (stage !== undefined || model !== undefined || mode !== undefined || chain !== undefined || run.verifyDb !== true) {
        throw refuse('Playwright takes no stage, no model and no mode and checks the database');
      }
      if (next !== 'playwright' && next !== 'complete') throw refuse(`stage ${next} comes before Playwright`);
      return;
    }
    if (engine !== undefined) throw refuse(`unknown engine ${engine}`);
    if (stage !== 'large' && stage !== 'small') throw refuse(`unknown stage ${stage}`);
    if (modelStage(model ?? '') !== stage) throw refuse(`stage ${stage} needs a ${stage} model`);
    if (mode !== undefined && mode !== 'full' && mode !== 'large' && mode !== 'small') throw refuse(`unknown mode ${mode}`);
    const modeStage = mode === 'small' ? 'small' : 'large';
    if (mode !== undefined && stage !== modeStage) throw refuse(`mode ${mode} runs stage ${modeStage}`);
    if (mode === 'full') {
      if (run.verifyDb !== true) throw refuse('a full run checks the database');
      if (modelStage(chain?.smallModel ?? '') !== 'small' || typeof chain?.playwright !== 'boolean') {
        throw refuse('a full run needs chain.smallModel of the small class and chain.playwright true or false');
      }
      if (saved !== undefined && modelStage(saved) === 'small' && chain.smallModel !== saved) throw refuse(`case requires model ${saved}`);
    } else if (chain !== undefined) throw refuse('only a full run has a chain');
    const needed = nextStage({ next });
    // Mode large and full repeat stage large on purpose, even after it passed; mode small still waits for it.
    if (stage !== needed && !(stage === 'large' && mode !== undefined)) throw refuse(`the case needs stage ${needed}`);
    // The saved model gives way only to a stage of the other class.
    if (saved !== undefined && modelStage(saved) === stage && model !== saved) throw refuse(`case requires model ${saved}`);
  };
  // The one child of a full run that just confirmed its stage by scenarioState's own rules: small after large, Playwright
  // after small when the chain asks for it, nothing after Playwright. finish calls it under its write lock.
  const continueFull = (parent: Run) => {
    const { id, casePath, chain } = parent;
    if (!chain) return;
    const state = scenarioState({ path: casePath, hash: parent.hash ?? '', playwright: chain.playwright },
      selectCase.all(casePath).map((row) => toRun(row)!));
    const step = state.next === 'small' && state.large?.id === id ? { stage: 'small' as const, model: chain.smallModel }
      : state.next === 'playwright' && state.small?.id === id ? { engine: 'playwright' as const } : undefined;
    if (!step) return;
    const child: Run = {
      id: createHash('sha256').update(`${id}\ncontinued`).digest('hex').slice(0, 32),
      casePath, title: parent.title, status: 'queued', queuedAt: new Date().toISOString(), batchId: parent.batchId,
      target: parent.target, hash: parent.hash, requiredReviewModels: parent.requiredReviewModels, verifyDb: true,
      mode: 'full', chain, continuedFrom: id, parentId: id, ...step,
    };
    insertNew.run(JSON.stringify(child));
  };
  const checkAutoReview = (models: unknown) => {
    if (!isReviewList(models)) throw new Error(`auto review: models must be distinct ids from ${REVIEW_MODELS.join(', ')}`);
  };
  // The View's archive fields: how many runs one click archives, and the key naming exactly that set.
  const archiveBatch = (): { archiveCount: number; archiveKey?: string } => {
    const ids = selectArchivable.all().map((row) => String(row.id));
    return ids.length ? { archiveCount: ids.length, archiveKey: createHash('sha256').update(ids.join('\n')).digest('hex') } : { archiveCount: 0 };
  };
  const claimOldest = db.prepare(`
    update runs set data = json_set(data, '$.status', 'running', '$.target', :target, '$.startedAt', :now)
    where rowid = (
      select rowid from runs
      where status = 'queued' and ((target is null and :target <> '${LOCAL}') or target = :target)
        and not exists (select 1 from runs where target = :target and (status = 'running' or blocked))
      order by queued_at, rowid
      limit 1)
    returning data`);
  const finishRunning = db.prepare("update runs set data = :data where id = :id and status = 'running'");
  const interruptRunning = db.prepare(`
    update runs set data = json_set(data, '$.status', 'interrupted', '$.blocked', json('true'), '$.endedAt', ?)
    where status = 'running'`);
  // A live recording has its own page and its own stop. A run stored without a batch is a batch of its own.
  const inBatch = "coalesce(data ->> 'batchId', id) = :batch and data ->> 'recording' is null";
  const selectActiveBatches = db.prepare(`select coalesce(data ->> 'batchId', id) as batch, min(data ->> 'title') as title,
      min(queued_at) as since, count(*) filter (where status = 'queued') as queued,
      count(*) filter (where status = 'running' and data ->> 'cancelled' is null) as running
    from runs where status in ('queued','running') and data ->> 'recording' is null
    group by batch having queued + running > 0 order by since, batch`);
  const cancelQueued = db.prepare(`update runs set data = json_set(data, '$.status', 'interrupted', '$.endedAt', :now, '$.error', '${CANCELLED}')
    where status = 'queued' and ${inBatch}`);
  const cancelRunning = db.prepare(`update runs set data = json_set(data, '$.cancelled', json('true'))
    where status = 'running' and data ->> 'cancelled' is null and ${inBatch}`);
  const selectGroups = db.prepare('select case_path, zone, group_name from case_groups');
  const groups = (): Map<string, Placement> =>
    new Map(selectGroups.all().map((row) => [String(row.case_path), { zone: String(row.zone), group: String(row.group_name) }]));
  const upsertGroup = db.prepare('insert or replace into case_groups (case_path, zone, group_name) values (?, ?, ?)');
  const deleteGroup = db.prepare('delete from case_groups where case_path = ?');

  // begin immediate takes the write lock first, so two processes cannot both read the same queued row.
  const transaction = <T>(work: () => T): T => {
    db.exec('begin immediate');
    try {
      const result = work();
      db.exec('commit');
      return result;
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  };

  // Copies the old two-model case rules once. case_reviews stays for a console rolled back to the old version; the marker
  // keeps its later rows, and a rule reset here, from coming back on reopen. A rename would fail once the old console recreates it.
  transaction(() => {
    if (db.prepare("select 1 from sqlite_master where type = 'table' and name = 'case_reviews'").get()
      && !db.prepare("select 1 from migrations where name = 'case_reviews'").get()) db.exec(`
      insert or ignore into case_policies (case_path, reviews) select case_path, json_array(first_model, second_model) from case_reviews;
      insert into migrations (name) values ('case_reviews');`);
  });

  /** Both changes or neither; null in update inherits the global choice, an absent key keeps the case's current one. */
  const setPolicies = (paths: readonly string[], update: { runModel?: string | null; reviews?: readonly string[] | null }): void => {
    const { runModel, reviews } = update;
    if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string' && path.startsWith('cases/') && !isEval(path))) {
      throw new Error('case policy: paths must be browser cases');
    }
    if (runModel !== undefined && runModel !== null && !isRunModel(runModel)) throw new Error('case policy: invalid run model');
    if (reviews !== undefined && reviews !== null && !isReviewList(reviews)) {
      throw new Error(`case policy: reviewers must be distinct ids from ${REVIEW_MODELS.join(', ')}`);
    }
    transaction(() => {
      for (const path of paths) {
        savePolicy.run({ path, model: runModel ?? null, reviews: reviews ? JSON.stringify(reviews) : null,
          setModel: Number(runModel !== undefined), setReviews: Number(reviews !== undefined) });
        dropEmptyPolicy.run(path);
      }
    });
  };

  const setRunMedia = mediaWriter(db);

  return {
    ...openScenarios(db),
    close: (): void => db.close(),
    setRunMedia,
    setMediaBatch(items: [string, RunMedia][]): void {
      if (items.length) transaction(() => {
        for (const [id, media] of items) setRunMedia(id, media);
      });
    },
    unindexedTerminalRuns(limit: number): Run[] {
      return unindexed.all(Math.max(0, limit)).map((row) => toRun(row)!);
    },
    mediaMap(ids?: string[]) {
      return readMedia(ids
        ? db.prepare('select * from run_media where run_id in (select value from json_each(?))').all(JSON.stringify(ids))
        : db.prepare('select * from run_media').all());
    },
    listRuns: (filters: RunFilters = {}, cases: CategoryCase[] = [], saved = groups()) =>
      history(db, filters, runCategories(db, cases, saved, filters.archive)),
    totals(kind?: ReturnType<typeof pageKind>, archive = false) {
      const totals = archive ? archiveTotals : currentTotals;
      const row = totals.get({ kind: kind ? Number(kind === 'eval') : null, pattern: evalPrefix + '*' })!;
      return { total: Number(row.total), running: Number(row.running), failed: Number(row.failed), video: Number(row.video), photo: Number(row.photo) };
    },
    reruns: (id: string) => db.prepare("select data from runs where data ->> 'parentId' = ?").all(id).map((row) => toRun(row)!),
    /** Every run, archived ones included: the queue and the form dedup see them all. */
    list: (): Run[] => selectAll.all().map((row) => toRun(row) as Run),
    /** The staged and Playwright runs, archived ones included, newest first: all that scenarioState reads. */
    qualificationRuns: (): Run[] => selectStaged.all().map((row) => toRun(row) as Run),
    batch: (id: string): Run[] => selectBatch.all(id).map((row) => toRun(row) as Run),
    isBlocked: (target: string) => !!blockedTarget.get(target),
    /** The current history only, for the dashboard and /cases. */
    listCurrent: (): Run[] => selectCurrent.all().map((row) => toRun(row)!),
    get: (id: string): Run | undefined => toRun(selectOne.get(id)),
    isArchived: (id: string): boolean => selectArchived.get(id) !== undefined,
    archiveBatch,
    /** Archives the set archiveKey names, checked under the write lock; 0 when that set changed since. */
    archive: (archiveKey: string): number =>
      transaction(() => (archiveBatch().archiveKey === archiveKey ? Number(insertArchive.run(new Date().toISOString()).changes) : 0)),
    /** Archives exactly these runs, checked under the write lock; 0 and nothing archived when any of them is not archivable. */
    archiveIds(ids: readonly string[]): number {
      const unique = [...new Set(ids)];
      const json = JSON.stringify(unique);
      return transaction(() => (Number(countArchivableIds.get(json)!.n) === unique.length
        ? Number(insertArchiveIds.run(new Date().toISOString(), json).changes) : 0));
    },
    /** Appends a note to a finished run, archived ones included. */
    addAnalysis(runId: string, note: Omit<RunAnalysis, 'createdAt'>): void {
      const { body, author, videoSec } = note;
      if (typeof body !== 'string' || !body.trim() || body.length > 2000) throw new Error('analysis: body must be 1-2000 characters');
      if (typeof author !== 'string' || !author.trim() || author.length > 100) throw new Error('analysis: author must be 1-100 characters');
      if (videoSec !== undefined && !(Number.isFinite(videoSec) && videoSec >= 0)) throw new Error('analysis: videoSec must be a finite number >= 0');
      const run = toRun(selectOne.get(runId));
      if (!run) throw new Error(`run ${runId}: not found`);
      assertTerminal(run);
      insertAnalysis.run(runId, body, author, new Date().toISOString(), videoSec ?? null);
    },
    analyses: (runId: string): RunAnalysis[] => selectAnalyses.all(runId).map((row) => ({
      body: String(row.body),
      author: String(row.author),
      createdAt: String(row.created_at),
      ...(row.video_sec === null ? {} : { videoSec: Number(row.video_sec) }),
    })),
    /** Queues one review per run and model, checked under the write lock; 0 and nothing written when any id or model is not reviewable. */
    requestReviews(ids: string[], models: string[]): number {
      const unique = [...new Set(ids)];
      const json = JSON.stringify(unique);
      if (!unique.length || unique.length > 50 || !models.every(isReviewModel)) return 0;
      return transaction(() => (Number(countReviewableIds.get(json)!.n) === unique.length ? queueReviews(unique, [...new Set(models)]) : 0));
    },
    /** The global reviewers enqueue requires of a browser run without its own rule; [] when automatic review is off. */
    autoReviewModels,
    caseReviews,
    defaultModel,
    caseModels,
    setPolicies,
    /** Saves distinct REVIEW_MODELS ids in this order, [] turning automatic review off; throws and keeps the old choice otherwise. */
    setAutoReviewModels(models: string[]): void {
      checkAutoReview(models);
      saveAutoReview.run(JSON.stringify(models));
    },
    /** The global run model, undefined to clear it, and the global reviewers: both saved or neither. */
    setDefaults(runModel: string | undefined, models: readonly string[]): void {
      if (runModel !== undefined && !isRunModel(runModel)) throw new Error('defaults: invalid run model');
      checkAutoReview(models);
      transaction(() => {
        if (runModel === undefined) clearDefaultModel.run();
        else saveDefaultModel.run(runModel);
        saveAutoReview.run(JSON.stringify(models));
      });
    },
    claimReview: (): Review | undefined => {
      const row = transaction(() => claimOldestReview.get());
      return row && toReview(row);
    },
    finishReview(id: number, status: 'confirmed' | 'disputed' | 'unclear' | 'error', body: string, traceId?: string): void {
      if (!ANSWERS.includes(status)) throw new Error(`review ${id}: status ${status} is not an answer`);
      const text = typeof body === 'string' ? body.trim() : '';
      if (!text || text.length > 1200) throw new Error('review: body must be 1-1200 characters');
      if ((status !== 'error' || traceId !== undefined) && !UUID.test(traceId ?? '')) throw new Error('review: traceId must be a UUID');
      transaction(() => {
        const now = new Date().toISOString();
        if (!Number(finishRunningReview.run(status, text, traceId ?? null, now, id).changes)) {
          throw new Error(`review ${id}: not running`);
        }
        if (status === 'error') retryRequired.run(now, id);
      });
    },
    /** Record interrupted attempts and apply the same retry limit as for other errors. */
    interruptReviews(): void {
      transaction(() => {
        const now = new Date().toISOString();
        for (const row of interruptRunningReviews.all(now)) retryRequired.run(now, row.id);
      });
    },
    reviews(ids: string[]): Map<string, Review[]> {
      const byRun = new Map<string, Review[]>();
      for (const review of selectReviews.all(JSON.stringify(ids)).map(toReview)) byRun.set(review.runId, [...(byRun.get(review.runId) ?? []), review]);
      return byRun;
    },
    importRun(run: Run): boolean {
      assertTerminal(run);
      return Number(insertUnseen.run(JSON.stringify(run)).changes) > 0;
    },
    /** Freezes each browser run's reviewers and checks its model, the case's or else the global ones; a staged or Playwright run
     * also follows its case's stages. One refused run queues none of them. */
    enqueue(runs: Run[]): void {
      transaction(() => {
        const reviews = caseReviews();
        const models = caseModels();
        const global = autoReviewModels();
        const globalModel = defaultModel();
        for (const run of runs) {
          if (run.status !== 'queued') throw new Error(`run ${run.id}: status ${run.status} is not queued`);
          if (run.continuedFrom !== undefined) throw new Error(`run ${run.id}: continuedFrom is written only by finish`);
          const required = frozenReviewers(run.casePath, reviews, global);
          const model = isEval(run.casePath) ? undefined : models.get(run.casePath) ?? globalModel;
          if (isInvitation(run.casePath)) {
            if (run.target !== LOCAL || run.engine !== 'playwright' || run.verifyDb !== true || run.model !== undefined ||
                run.stage !== undefined || run.mode !== undefined || run.chain !== undefined || run.recording !== undefined ||
                !run.hash || !HASH.test(run.hash)) throw new Error('Invalid local invitation run');
          } else if (run.stage !== undefined || run.engine !== undefined || run.mode !== undefined || run.chain !== undefined) checkStage(run, model);
          else if (model !== undefined && run.model !== model) throw new Error(`run ${run.id}: case requires model ${model}`);
          const active = activeOnCase.all(run.casePath, run.id);
          if (active.length && (run.mode === 'full' || active.some((row) => row.mode === 'full'))) {
            throw new Error(`run ${run.id}: case ${run.casePath} has an active run, and a full run shares its case with none`);
          }
          insertNew.run(JSON.stringify({ ...run, requiredReviewModels: required }));
        }
      });
    },
    /** Starts a manual recording of a new case, running on its target without a model; finish ends it like any run. */
    beginRecording(run: Run): void {
      const { id, status, recording, verifyDb, target, startedAt, hash, model, casePath } = run;
      if (status !== 'running' || recording !== true || verifyDb !== true) {
        throw new Error(`recording ${id}: needs status running, recording and verifyDb true`);
      }
      if (typeof target !== 'string' || !target) throw new Error(`recording ${id}: needs a target`);
      if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) throw new Error(`recording ${id}: needs startedAt`);
      if (hash !== undefined || model !== undefined || run.mode !== undefined || run.chain !== undefined || run.continuedFrom !== undefined) {
        throw new Error(`recording ${id}: takes no hash, no model, no mode and no continuation`);
      }
      if (typeof casePath !== 'string' || !ROOT_CASE.test(casePath)) throw new Error(`recording ${id}: path must match ${ROOT_CASE}`);
      transaction(() => {
        if (queuedOnTarget.get(target)) throw new Error(`recording ${id}: a queued run waits for target ${target}`);
        // runs_target_busy refuses a target already running or blocked.
        const data = JSON.stringify({ ...run, requiredReviewModels: frozenReviewers(casePath) });
        if (!Number(insertNew.run(data).changes)) throw new Error(`recording ${id}: id already exists`);
      });
    },
    claim: (target: string): Run | undefined =>
      transaction(() => toRun(claimOldest.get({ target, now: new Date().toISOString() }))),
    finish(run: Run): void {
      assertTerminal(run);
      transaction(() => {
        // A run that is no longer running (interrupted by a restart) keeps the verdict already recorded.
        const queued = toRun(selectOne.get(run.id));
        if (!queued || queued.status !== 'running') return;
        const { casePath, model, engine, stage, mode, chain, continuedFrom, batchId, requiredReviewModels: models } = queued;
        // A recording learns its hash only when it writes the YAML.
        const hash = queued.recording ? run.hash : queued.hash;
        const cancelled = queued.cancelled && run.status === 'interrupted' ? { error: CANCELLED } : {};
        const data = JSON.stringify({ ...run, ...cancelled, casePath, model, engine, stage, mode, chain, continuedFrom, batchId, hash, requiredReviewModels: models });
        const changed = Number(finishRunning.run({ id: run.id, data }).changes);
        // Only the update that ends the run queues reviews or a full run's next step, so a repeated finish adds neither.
        // A run queued before reviewers were frozen at enqueue still gets the global ones saved now, as before.
        if (changed && (run.status === 'failed' || run.status === 'error') && !isEval(queued.casePath)) queueReviews([run.id], models ?? autoReviewModels());
        if (changed && mode === 'full' && run.status === 'passed' && run.blocked !== true && !queued.cancelled) continueFull(queued);
      });
    },
    activeBatches: (): ActiveBatch[] => selectActiveBatches.all().map((row) => ({
      id: String(row.batch), title: String(row.title), queuedAt: String(row.since), queued: Number(row.queued), running: Number(row.running),
    })),
    /** Ends a batch's queued runs as interrupted and asks the scheduler to stop its running ones; the number of runs touched. */
    cancel: (batch: string): number =>
      transaction(() => Number(cancelQueued.run({ batch, now: new Date().toISOString() }).changes) + Number(cancelRunning.run({ batch }).changes)),
    interrupt(): void {
      interruptRunning.run(new Date().toISOString());
    },
    // A stale form must not release a later block on the same target.
    unblock(target?: string, runId?: string): void {
      db.prepare(`update runs set data = json_remove(data, '$.blocked')
        where blocked and status not in ('running', 'queued')
          and (:target is null or target = :target) and (:id is null or id = :id)`)
        .run({ target: target ?? null, id: runId ?? null });
    },
    useless: () => new Set(db.prepare("select case_path from case_triage where status = 'useless'").all().map(row => String(row.case_path))),
    setUseless(path: string, useless: boolean): void {
      if (useless) db.prepare("insert or replace into case_triage values (?, 'useless', ?)").run(path, new Date().toISOString());
      else db.prepare('delete from case_triage where case_path = ?').run(path);
    },
    groups,
    /** Moves every case to placement, or back to the catalog's place with null; all of them or none. */
    setGroups(paths: string[], placement: Placement | null): void {
      transaction(() => {
        for (const path of paths) {
          if (placement) upsertGroup.run(path, placement.zone, placement.group);
          else deleteGroup.run(path);
        }
      });
    },
  };
}

export type Store = ReturnType<typeof openStore>;
