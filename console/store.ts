import { isInvitation } from './invitations.ts';
// Run history and persistent queue of the Midscene console, in one SQLite file the server and runners share.
// A row keeps the whole Run as JSON; generated columns expose the fields the queue filters and indexes on.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ARCHIVE, placement, type CategoryCase, type Placement } from './categories.ts';
import { REVIEW_MODELS, type ReviewModel } from './models.ts';
import {
  askAdmissions, askArchivable, askBatches, askCases, askChoices, askClaim, askFinish, askModels, askNextRun, askNote, askOpinion, askPage, askRecording,
  askRequest, askRetries, askReviews, askSlow, askStage, askStatuses, askTotals, askUnblocks, askView, askZones, type CaseAnswer, type CaseQuestion,
  type Admission, type AdmissionAnswer, type Shelved, type Switch,
} from './rattle.ts';
import { warmRattle } from './rattle-transport.ts';
import type { StageProof } from './stage-proof.ts';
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

/** The tab a link opens and whether it lists the archive. */
const linkView = ({ case: path, kind, zone, archive }: RunFilters & { archive?: Switch }) => askView({ link: { case: path, kind, zone }, archive, places: [] });
/** The tab a page shows: the case's own kind, then ?kind=, then ?zone=Chat or the old ?zone=Evaluri links; browser otherwise. */
export const pageKind = (filters: RunFilters): 'eval' | 'browser' => (linkView(filters).evals ? 'eval' : 'browser');

/** ?zone= on a tab. Old ?zone=Evaluri links on the evaluations tab name its Chat zone; a case moved by hand to Evaluri still matches. */
export const zoneMatches = (evals: boolean, filter: string | undefined, zone: string) => askZones([{ evals, filter, zone }])[0];
/** One call for many zones: zoneMatches then answers from memory. */
export function primeZones(evals: boolean, filter: string | undefined, zones: readonly string[]) {
  askZones(zones.map((zone) => ({ evals, filter, zone })));
}

const toRun = (row: Record<string, unknown> | undefined) => (row ? (JSON.parse(String(row.data)) as Run) : undefined);

const assertTerminal = (run: Run) => {
  if (!askStatuses([run.status])[0].ended) throw new Error(`run ${run.id}: status ${run.status} is not terminal`);
};

const joined = ' from runs left join run_media on runs.id = run_media.run_id';
const CANCELLED = 'Anulată din consolă';
const STATUSES: readonly Status[] = ['queued', 'running', 'passed', 'failed', 'error', 'interrupted'];
// The one rule for current vs archived history, on any query that reads runs.
const scope = (archive: boolean) => `${archive ? '' : 'not '}exists (select 1 from run_archive where run_archive.run_id = runs.id)`;
const listed = 'id in (select value from json_each(?))';

/** The latest review of each model, in the order the models first appear. */
export function latestReviews(reviews: Review[]) {
  const { newest } = askReviews([{ required: [], reviews }])[0];
  return new Map(reviews.map((review, index) => [review.model, reviews[newest[index]!]]));
}

/** How many of these models answered: confirmed, disputed or unclear. */
export const requiredAnswers = (models: readonly string[], reviews: Review[]): number => askReviews([{ required: models, reviews }])[0].answers;

/** required: the run's requiredReviewModels when it failed or errored; another model's answer never stands in for one. */
export const reviewState = (reviews: Review[], required: readonly string[] = []): ReviewState => askReviews([{ required, reviews }])[0].state;

/** One call for many runs: the three functions above then answer from memory. */
export function primeReviews(items: readonly { reviews: Review[]; required?: readonly string[] }[]) {
  askReviews(items.flatMap(({ reviews, required = [] }) => [{ required: [], reviews }, { required, reviews }]));
}

type StagedCase = CategoryCase & { playwright?: boolean };
/** The stage a model can confirm, by its class. */
export const modelStage = (id: string): Stage | undefined => askModels([{ id, claude: false }])[0].stage;
const modelQuestion = (models: readonly string[], preferred?: string, entry?: StagedCase): CaseQuestion => ({
  path: entry?.path ?? '', hash: '', playwright: entry?.playwright, archived: !!entry && placement(entry).zone === ARCHIVE, models, preferred,
});
/** The model a stage runs with, '' when none is offered. */
export const stageModel = (stage: Stage, models: readonly string[], preferred?: string, entry?: StagedCase): string =>
  askCases([modelQuestion(models, preferred, entry)])[0].models[stage];
/** One call for many cases: stageModel then answers from memory. */
export function primeStageModels(models: readonly string[], cases: readonly { preferred?: string; entry?: StagedCase }[]) {
  askCases(cases.map(({ preferred, entry }) => modelQuestion(models, preferred, entry)));
}
/** The model stage a case runs next: large until large confirms, small after it, Playwright and complete included. */
export const nextStage = (state: Pick<ScenarioState, 'next'>): Stage => askStage(state.next);

type Version = { path: string; hash: string; playwright?: boolean };
/** The runs of each case, in the order given. */
export function runsByCase(runs: readonly Run[]) {
  const index = new Map<string, Run[]>();
  for (const run of runs) {
    const list = index.get(run.casePath);
    if (list) list.push(run);
    else index.set(run.casePath, [run]);
  }
  return index;
}
/** An answer's places in runs, as the runs themselves. */
export const stateOf = ({ large, small, playwright, next }: CaseAnswer, runs: readonly Run[]): ScenarioState => ({
  ...(large === undefined ? {} : { large: runs[large] }), ...(small === undefined ? {} : { small: runs[small] }),
  ...(playwright === undefined ? {} : { playwright: runs[playwright] }), complete: next === 'complete', next,
});
/** One YAML version from history newest first: the newest run of each stage and the first stage not confirmed. */
export const scenarioState = (entry: Version, runs: readonly Run[]): ScenarioState => scenarioStates([entry], runs)[0];
/** The state of many cases, in one call. */
export function scenarioStates(entries: readonly Version[], runs: readonly Run[]): ScenarioState[] {
  const index = runsByCase(runs);
  const mine = entries.map(({ path }) => index.get(path) ?? []);
  return askCases(entries.map(({ path, hash, playwright }, at) => ({ path, hash, playwright, runs: mine[at] })))
    .map((answer, at) => stateOf(answer, mine[at]));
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
// The path of a recording, as its refusals write it.
const ROOT_CASE = '/^cases\\/[a-z0-9][a-z0-9-]{0,99}\\.yaml$/';

/** A browser test past a minute, finished or still running: the runs page marks it in red, whatever its status. */
export const isSlow = (run: Run, now: number) => askSlow([{ run, now }])[0];
/** One call for many runs: isSlow then answers from memory, for the same now. */
export function primeSlow(runs: readonly Run[], now: number) {
  askSlow(runs.map((run) => ({ run, now })));
}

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
function runCategories(db: DatabaseSync, cases: CategoryCase[], groups: Map<string, Placement>, archive: boolean) {
  const index = new Map<string, Placement & { count: number }>();
  for (const entry of cases) index.set(entry.path, { ...(groups.get(entry.path) ?? placement(entry)), count: 0 });
  for (const row of db.prepare("select data ->> 'casePath' as path, count(*) as n from runs where " + scope(archive) + ' group by path').all()) {
    const path = String(row.path);
    const place = index.get(path) ?? placement({ path, tags: [], placement: groups.get(path) });
    index.set(path, { ...place, count: Number(row.n) });
  }
  return index;
}

function history(db: DatabaseSync, filters: RunFilters, cases: CategoryCase[], groups: Map<string, Placement>) {
  const { case: path, kind, zone, group, status, review } = filters;
  const { archive } = linkView(filters);
  const categories = runCategories(db, cases, groups, archive);
  const places = [...categories].map(([path, place]) => ({ path, zone: place.zone, group: place.group }));
  const { evals, shown } = askView({ link: { case: path, kind, zone, group }, archive: filters.archive, places });
  const where: string[] = [scope(archive), "data ->> 'casePath' in (select value from json_each(?))"];
  const args: string[] = [JSON.stringify(places.filter((_, at) => shown[at]).map(({ path }) => path))];
  if (filters.model) { where.push("data ->> 'model' = ?"); args.push(filters.model); }
  if (filters.target) { where.push("coalesce(nullif(target, ''), '@auto') = ?"); args.push(filters.target); }
  if (filters.q?.trim()) {
    // instr treats %, _ and backslashes literally. Search decoded step strings, including quoted errors.
    where.push(`(instr(fold(id), ?) or instr(fold(data ->> 'title'), ?) or instr(fold(data ->> 'casePath'), ?)
      or instr(fold(data ->> 'batchId'), ?) or instr(fold(data ->> 'error'), ?) or exists (
        select 1 from json_each(data, '$.steps') where instr(fold(value ->> 'name'), ?) or instr(fold(value ->> 'error'), ?)))`);
    args.push(...Array(7).fill(filters.q.trim().toLocaleLowerCase('ro')));
  }
  // Every run of the shown cases, as the few fields the counters and the page need.
  const found = db.prepare(`select runs.rowid as at, id, status, data ->> 'durationMs' as duration, data ->> 'startedAt' as started, screenshot_count > 0 as photo,
    has_video = 1 as video${review ? ", data ->> 'requiredReviewModels' as required" : ''}` + joined + ' where ' + where.join(' and ') +
    ' order by queued_at desc, runs.rowid desc').all(...args);
  const reviews = review ? reviewsOf(db, found.map((row) => String(row.id))) : undefined;
  const answer = askPage({
    evals, now: Date.now(), media: filters.media, video: filters.video, photo: filters.photo, status, review, page: filters.page,
    rows: found.map((row) => ({
      status: String(row.status), durationMs: row.duration, startedAt: row.started === null ? undefined : String(row.started), photo: !!row.photo, video: !!row.video,
      ...(reviews && { required: row.required ? JSON.parse(String(row.required)) as string[] : [], reviews: reviews.get(String(row.id)) ?? [] }),
    })),
  });
  const { all, active, slow, total, page, pages, video, photo } = answer;
  const counts = Object.fromEntries(STATUSES.map((status) => [status, answer[status]])) as Record<Status, number>;
  const rows = db.prepare('select data, run_media.*' + joined + ' where runs.rowid in (select value from json_each(?)) order by queued_at desc, runs.rowid desc')
    .all(JSON.stringify(answer.places.map((at) => Number(found[at].at))));
  const choices = (expr: string) => db.prepare('select distinct ' + expr + ' as choice from runs where ' + scope(archive)).all()
    .flatMap(({ choice }) => choice ? [String(choice)] : []);
  return {
    runs: rows.map((row) => toRun(row)!), media: readMedia(rows), page, pages, total, all, active, counts, slow,
    blocked: db.prepare('select data from runs where blocked').all().map(row => toRun(row)!),
    categories, video, photo, models: choices("data ->> 'model'"), targets: choices('target'),
  };
}

/** The reviews of these runs, newest first. */
function reviewsOf(db: DatabaseSync, ids: readonly string[]): Map<string, Review[]> {
  const byRun = new Map<string, Review[]>();
  for (const review of db.prepare('select * from run_reviews where run_id in (select value from json_each(?)) order by id desc').all(JSON.stringify(ids)).map(toReview)) {
    const mine = byRun.get(review.runId);
    if (mine) mine.push(review);
    else byRun.set(review.runId, [review]);
  }
  return byRun;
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
    return history(db, filters, cases, new Map());
  } finally {
    db.close();
  }
}

export function openStore(filename: string) {
  const db = database(filename);
  const unindexed = db.prepare('select data' + joined +
    ' where run_id is null and status in (select value from json_each(?)) order by queued_at desc, runs.rowid desc limit ?');
  const selectTotals = db.prepare(`select data ->> 'casePath' as path, status, exists (select 1 from run_archive where run_archive.run_id = runs.id) as archived,
    has_video = 1 as video, screenshot_count > 0 as photo, count(*) as n` + joined + ' group by 1, 2, 3, 4, 5');
  const insertNew = db.prepare('insert into runs (data) values (?) on conflict (id) do nothing');
  const insertUnseen = db.prepare('insert into runs (data) values (?) on conflict do nothing');
  const selectAll = db.prepare('select data from runs order by queued_at desc, rowid desc');
  const selectStaged = db.prepare(`select data from runs where data ->> 'stage' is not null or data ->> 'engine' is not null
    order by queued_at desc, rowid desc`);
  const selectBatch = db.prepare("select data from runs where data ->> 'batchId' = ? order by rowid");
  const blockedTarget = db.prepare('select 1 from runs where target = ? and blocked');
  const selectCurrent = db.prepare(`select data from runs where ${scope(false)} order by queued_at desc, rowid desc`);
  const selectOne = db.prepare('select data from runs where id = ?');
  const selectArchived = db.prepare('select 1 from run_archive where run_id = ?');
  const shelved = 'status, blocked, exists (select 1 from run_archive where run_archive.run_id = runs.id) as archived';
  const selectShelf = db.prepare(`select id, ${shelved} from runs order by id`);
  const selectShelved = db.prepare(`select id, ${shelved} from runs where ${listed}`);
  const insertArchive = db.prepare('insert into run_archive (run_id, archived_at) values (?, ?)');
  const toShelved = (row: Record<string, unknown>): Shelved => ({ status: String(row.status), blocked: !!row.blocked, archived: !!row.archived });
  const insertAnalysis = db.prepare('insert into run_analyses (run_id, body, author, created_at, video_sec) values (?, ?, ?, ?, ?)');
  // id breaks ties between notes written in the same millisecond.
  const selectAnalyses = db.prepare('select body, author, created_at, video_sec from run_analyses where run_id = ? order by created_at desc, id desc');
  const selectChosen = db.prepare(`select id, status, data ->> 'casePath' as path from runs where ${listed}`);
  const insertReview = db.prepare("insert into run_reviews (run_id, model, status, requested_at) values (?, ?, 'queued', ?)");
  const claimOldestReview = db.prepare(`update run_reviews set status = 'running'
    where id = (select id from run_reviews where status = 'queued' order by id limit 1) returning *`);
  const finishRunningReview = db.prepare(`update run_reviews set status = ?, body = ?, trace_id = ?, finished_at = ?
    where id = ? and status = 'running'`);
  const interruptRunningReviews = db.prepare("update run_reviews set status = 'error', finished_at = ? where status = 'running' returning id");
  const selectReview = db.prepare('select * from run_reviews where id = ?');
  // A failed attempt of a mandatory reviewer is asked once more and keeps its original trace. Called under the write lock.
  const retryFailed = (ids: readonly number[], now: string): void => {
    const failed = ids.map((id) => toReview(selectReview.get(id)!));
    const all = reviewsOf(db, failed.map(({ runId }) => runId));
    const asked = failed.flatMap((review) => {
      const run = toRun(selectOne.get(review.runId));
      return run ? [{ review, status: run.status, reviews: all.get(review.runId) ?? [], required: run.requiredReviewModels ?? [] }] : [];
    });
    askRetries(asked).forEach((again, at) => { if (again) insertReview.run(asked[at].review.runId, asked[at].review.model, now); });
  };
  /** Queues one review for each run and model that is due one; 0 when the request is not accepted. Call it under a write lock.
   * always: a run that just ended asks its reviewers, a saved one that is no longer available included. */
  const queueReviews = (ids: readonly string[], models: readonly string[], always = false): number => {
    const found = new Map(selectChosen.all(JSON.stringify(ids)).map((row) => [String(row.id), row]));
    const reviews = reviewsOf(db, ids);
    const runs = ids.map((id) => {
      const row = found.get(id);
      return { status: row && String(row.status), path: String(row?.path ?? ''), reviews: reviews.get(id) ?? [] };
    });
    const { accepted, due } = askRequest({ known: REVIEW_MODELS, models, runs });
    if (!accepted && !always) return 0;
    const now = new Date().toISOString();
    return ids.reduce((count, id, run) => count + models.reduce((count, model, at) => count + (due[run][at] ? Number(insertReview.run(id, model, now).changes) : 0), 0), 0);
  };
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
  const selectAwaited = db.prepare("select distinct target from runs where status = 'queued' and target is not null");
  const selectCases = db.prepare(`select data from runs where data ->> 'casePath' in (select value from json_each(?))
    order by queued_at desc, rowid desc`);
  const selectActive = db.prepare(`select data ->> 'casePath' as path, id, data ->> 'mode' as mode from runs
    where data ->> 'casePath' in (select value from json_each(?)) and status in ('queued','running') order by rowid`);
  // Every run of these cases, newest first, in one scan: a case without runs gets an empty list.
  const runsOf = (paths: readonly string[]) => {
    const found = runsByCase(selectCases.all(JSON.stringify(paths)).map((row) => toRun(row)!));
    return new Map(paths.map((path) => [path, found.get(path) ?? []]));
  };
  /** Why each run of a batch may not enter the queue, as its rule in rattle/rules/02-queue says it. */
  const refusalOf = (run: Run, saved: string | undefined, { reason, refusal, step }: NonNullable<AdmissionAnswer['refused']>): string => {
    const { id, engine, stage, mode } = run;
    if (reason === 'reviewer') return 'Unavailable reviewer in review settings';
    if (reason === 'invitation') return 'Invalid local invitation run';
    if (reason !== 'stage') return `run ${id}: ${{
      'not-queued': `status ${run.status} is not queued`,
      continuation: 'continuedFrom is written only by finish',
      model: `case requires model ${saved}`,
      busy: `case ${run.casePath} has an active run, and a full run shares its case with none`,
    }[reason]}`;
    if (refusal === undefined) throw new Error('Rattle: refuz fără motiv');
    return `run ${id}: ${{
      hash: 'needs the case hash, 64 lowercase hex',
      path: `path must match ${ROOT_CASE}`,
      recording: 'a recording has no stage',
      'playwright-extras': 'Playwright takes no stage, no model and no mode and checks the database',
      'too-early': `stage ${step} comes before Playwright`,
      engine: `unknown engine ${engine}`,
      stage: `unknown stage ${stage}`,
      class: `stage ${stage} needs a ${stage} model`,
      mode: `unknown mode ${mode}`,
      'mode-stage': `mode ${mode} runs stage ${step}`,
      database: 'a full run checks the database',
      chain: 'a full run needs chain.smallModel of the small class and chain.playwright true or false',
      saved: `case requires model ${saved}`,
      'no-chain': 'only a full run has a chain',
      needs: `the case needs stage ${step}`,
    }[refusal]}`;
  };
  // The one child of a full run that just confirmed its stage. finish calls it under its write lock.
  const continueFull = (parent: Run) => {
    const { id, casePath, chain } = parent;
    const runs = runsOf([casePath]).get(casePath)!;
    const next = askNextRun({ path: casePath, hash: parent.hash ?? '', chain: chain?.playwright, parent: runs.findIndex((run) => run.id === id), runs });
    if (!chain || !next) return;
    const step = next === 'playwright' ? { engine: next } : { stage: 'small' as const, model: chain.smallModel };
    const child: Run = {
      id: createHash('sha256').update(`${id}\ncontinued`).digest('hex').slice(0, 32),
      casePath, title: parent.title, status: 'queued', queuedAt: new Date().toISOString(), batchId: parent.batchId,
      target: parent.target, hash: parent.hash, requiredReviewModels: parent.requiredReviewModels, verifyDb: true,
      mode: 'full', chain, continuedFrom: id, parentId: id, ...step,
    };
    insertNew.run(JSON.stringify(child));
  };
  const checkAutoReview = (models: unknown) => {
    if (askChoices({ paths: [], reviewers: models ?? null, known: REVIEW_MODELS })) throw new Error(`auto review: models must be distinct ids from ${REVIEW_MODELS.join(', ')}`);
  };
  /** The ids one click archives, in order. Rattle sees each kind of run once. */
  const archivableIds = (): string[] => {
    const rows = selectShelf.all();
    const kindOf = (row: Record<string, unknown>) => JSON.stringify(toShelved(row));
    const kinds = new Map(rows.map((row) => [kindOf(row), toShelved(row)]));
    const { each } = askArchivable([...kinds.values()]);
    const ready = new Set([...kinds.keys()].filter((_, at) => each[at]));
    return rows.filter((row) => ready.has(kindOf(row))).map((row) => String(row.id));
  };
  const keyOf = (ids: readonly string[]) => createHash('sha256').update(ids.join('\n')).digest('hex');
  // The View's archive fields: how many runs one click archives, and the key naming exactly that set.
  const archiveBatch = (): { archiveCount: number; archiveKey?: string } => {
    const ids = archivableIds();
    return ids.length ? { archiveCount: ids.length, archiveKey: keyOf(ids) } : { archiveCount: 0 };
  };
  const archiveAll = (ids: readonly string[]): number => {
    const now = new Date().toISOString();
    for (const id of ids) insertArchive.run(id, now);
    return ids.length;
  };
  // The queue, oldest first, and what holds the target.
  const selectWaiting = db.prepare(`select rowid as at, status, target, blocked from runs
    where status = 'queued' or (target = ? and (status = 'running' or blocked)) order by queued_at, rowid`);
  const startRun = db.prepare("update runs set data = json_set(data, '$.status', 'running', '$.target', ?, '$.startedAt', ?) where rowid = ? returning data");
  const finishRunning = db.prepare("update runs set data = :data where id = :id and status = 'running'");
  const interruptRunning = db.prepare(`
    update runs set data = json_set(data, '$.status', 'interrupted', '$.blocked', json('true'), '$.endedAt', ?)
    where status = 'running'`);
  const selectMembers = db.prepare(`select id, data ->> 'batchId' as batch, status, data ->> 'title' as title, queued_at, data ->> 'recording' is not null as recording,
      data ->> 'cancelled' is not null as cancelled from runs
    where status in ('queued','running') order by queued_at, coalesce(data ->> 'batchId', id), rowid`);
  // A live recording has its own page and its own stop. A run stored without a batch is a batch of its own.
  const members = (wanted?: string) => {
    const rows = selectMembers.all();
    const sides = askBatches(rows.map((row) => ({
      id: String(row.id), batch: row.batch === null ? undefined : String(row.batch), status: String(row.status), recording: !!row.recording, cancelled: !!row.cancelled,
    })), wanted);
    return rows.map((row, at) => ({ row, ...sides[at] }));
  };
  const cancelQueued = db.prepare(`update runs set data = json_set(data, '$.status', 'interrupted', '$.endedAt', ?, '$.error', '${CANCELLED}') where ${listed}`);
  const cancelRunning = db.prepare(`update runs set data = json_set(data, '$.cancelled', json('true')) where ${listed}`);
  const selectBlocked = db.prepare('select id, status, target from runs where blocked');
  const removeBlock = db.prepare(`update runs set data = json_remove(data, '$.blocked') where ${listed}`);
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

  /** A transaction that asks Rattle. Starting it takes much longer than a call, so it happens before the lock, and nothing is
   * locked when it cannot start. The others work without Rattle. */
  const decision = <T>(work: () => T): T => {
    warmRattle();
    return transaction(work);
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
    // null inherits the global choice, so there is nothing to check in it.
    const refusal = askChoices({ paths, model: runModel ?? undefined, reviewers: reviews ?? undefined, known: REVIEW_MODELS });
    if (refusal) throw new Error({
      paths: 'case policy: paths must be browser cases',
      model: 'case policy: invalid run model',
      reviewers: `case policy: reviewers must be distinct ids from ${REVIEW_MODELS.join(', ')}`,
    }[refusal]);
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
      const finished = askStatuses(STATUSES);
      return unindexed.all(JSON.stringify(STATUSES.filter((_, at) => finished[at].finished)), Math.max(0, limit)).map((row) => toRun(row)!);
    },
    mediaMap(ids?: string[]) {
      return readMedia(ids
        ? db.prepare('select * from run_media where run_id in (select value from json_each(?))').all(JSON.stringify(ids))
        : db.prepare('select * from run_media').all());
    },
    listRuns: (filters: RunFilters = {}, cases: CategoryCase[] = [], saved = groups()) =>
      history(db, filters, cases, saved),
    totals(kind?: ReturnType<typeof pageKind>, archive = false) {
      const groups = selectTotals.all();
      const counts = askTotals(groups.map((row) => ({
        path: String(row.path), status: String(row.status), archived: !!row.archived, evals: kind && kind === 'eval', archive,
      })));
      const sum = (counts: (at: number) => unknown) => groups.reduce((total, row, at) => total + (counts(at) ? Number(row.n) : 0), 0);
      return {
        total: sum((at) => counts[at].counted), running: sum((at) => counts[at].running), failed: sum((at) => counts[at].failed),
        video: sum((at) => counts[at].counted && groups[at].video), photo: sum((at) => counts[at].counted && groups[at].photo),
      };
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
      decision(() => {
        const ids = archivableIds();
        return ids.length && keyOf(ids) === archiveKey ? archiveAll(ids) : 0;
      }),
    /** Archives exactly these runs, checked under the write lock; 0 and nothing archived when any of them is not archivable. */
    archiveIds(ids: readonly string[]): number {
      const unique = [...new Set(ids)];
      return decision(() => {
        const found = new Map(selectShelved.all(JSON.stringify(unique)).map((row) => [String(row.id), toShelved(row)]));
        return askArchivable(unique.map((id) => found.get(id))).all ? archiveAll(unique) : 0;
      });
    },
    /** Appends a note to a finished run, archived ones included. */
    addAnalysis(runId: string, note: Omit<RunAnalysis, 'createdAt'>): void {
      const { body, author, videoSec } = note;
      const run = toRun(selectOne.get(runId));
      const flaw = askNote({ body, author, videoSec, status: run?.status });
      if (flaw) throw new Error({
        body: 'analysis: body must be 1-2000 characters',
        author: 'analysis: author must be 1-100 characters',
        second: 'analysis: videoSec must be a finite number >= 0',
        missing: `run ${runId}: not found`,
        active: `run ${runId}: status ${run?.status} is not terminal`,
      }[flaw]);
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
      return decision(() => queueReviews(unique, [...new Set(models)]));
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
      if (askChoices({ paths: [], model: runModel, known: REVIEW_MODELS })) throw new Error('defaults: invalid run model');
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
      const text = typeof body === 'string' ? body.trim() : '';
      const flaw = askOpinion({ status, body: text, traceId });
      if (flaw) throw new Error({
        status: `review ${id}: status ${status} is not an answer`,
        body: 'review: body must be 1-1200 characters',
        trace: 'review: traceId must be a UUID',
      }[flaw]);
      decision(() => {
        const now = new Date().toISOString();
        if (!Number(finishRunningReview.run(status, text, traceId ?? null, now, id).changes)) {
          throw new Error(`review ${id}: not running`);
        }
        if (status === 'error') retryFailed([id], now);
      });
    },
    /** Record interrupted attempts and apply the same retry limit as for other errors. */
    interruptReviews(): void {
      decision(() => {
        const now = new Date().toISOString();
        retryFailed(interruptRunningReviews.all(now).map((row) => Number(row.id)), now);
      });
    },
    reviews: (ids: string[]): Map<string, Review[]> => reviewsOf(db, ids),
    importRun(run: Run): boolean {
      assertTerminal(run);
      return Number(insertUnseen.run(JSON.stringify(run)).changes) > 0;
    },
    /** Freezes each browser run's reviewers and checks its model, the case's or else the global ones; a staged or Playwright run
     * also follows its case's stages. One refused run queues none of them. */
    enqueue(runs: Run[]): void {
      decision(() => {
        const reviews = caseReviews();
        const models = caseModels();
        const global = autoReviewModels();
        const globalModel = defaultModel();
        const isStaged = (run: Run) => run.stage !== undefined || run.engine !== undefined || run.mode !== undefined || run.chain !== undefined;
        const paths = [...new Set(runs.map((run) => run.casePath))];
        // Only the stages read a history. An invitation has none of its own.
        const histories = runsOf([...new Set(runs.filter((run) => isStaged(run) && !isInvitation(run.casePath)).map((run) => run.casePath))]);
        const active = selectActive.all(JSON.stringify(paths));
        // One call for the whole batch: each case plays its runs in order, so a run also meets the ones queued before it here.
        const batches = new Map(paths.map((path) => [path, [] as { run: Run; stored: boolean; index: number }[]]));
        const seen = new Set<string>();
        runs.forEach((run, index) => {
          batches.get(run.casePath)!.push({ run, stored: seen.has(run.id) || selectOne.get(run.id) !== undefined, index });
          seen.add(run.id);
        });
        const questions = paths.map((path): Admission => ({
          path, invitation: isInvitation(path), ownModel: models.get(path), globalModel, ownReviewers: reviews.get(path), globalReviewers: global, known: REVIEW_MODELS,
          runs: histories.get(path) ?? [], active: active.filter((row) => row.path === path).map((row) => ({ id: String(row.id), mode: String(row.mode ?? '') })),
          entries: batches.get(path)!,
        }));
        const answers = new Map(askAdmissions(questions).map((answer, at) => [paths[at], answer]));
        const refused = [...answers].flatMap(([path, { refused }]) => (refused ? [{ refused, index: batches.get(path)![refused.at].index }] : []))
          .sort((left, right) => left.index - right.index)[0];
        if (refused) {
          const run = runs[refused.index];
          throw new Error(refusalOf(run, models.get(run.casePath) ?? globalModel, refused.refused));
        }
        for (const run of runs) insertNew.run(JSON.stringify({ ...run, requiredReviewModels: answers.get(run.casePath)!.reviewers }));
      });
    },
    /** Starts a manual recording of a new case, running on its target without a model; finish ends it like any run. */
    beginRecording(run: Run): void {
      const { id, casePath, target } = run;
      decision(() => {
        const refusal = askRecording(run, selectAwaited.all().map((row) => String(row.target)));
        if (refusal) throw new Error(`recording ${id}: ${{
          state: 'needs status running, recording and verifyDb true',
          target: 'needs a target',
          start: 'needs startedAt',
          extras: 'takes no hash, no model, no mode and no continuation',
          path: `path must match ${ROOT_CASE}`,
          awaited: `a queued run waits for target ${target}`,
        }[refusal]}`);
        const [{ reviewers, lost }] = askAdmissions([{
          path: casePath, invitation: isInvitation(casePath), ownReviewers: caseReviews().get(casePath), globalReviewers: autoReviewModels(), known: REVIEW_MODELS,
          runs: [], active: [], entries: [],
        }]);
        if (lost) throw new Error('Unavailable reviewer in review settings');
        // runs_target_busy refuses a target already running or blocked.
        const data = JSON.stringify({ ...run, requiredReviewModels: reviewers });
        if (!Number(insertNew.run(data).changes)) throw new Error(`recording ${id}: id already exists`);
      });
    },
    claim: (target: string): Run | undefined =>
      decision(() => {
        const rows = selectWaiting.all(target);
        const at = askClaim(target, rows.map((row) => ({ status: String(row.status), target: row.target === null ? undefined : String(row.target), blocked: !!row.blocked })));
        return at === undefined ? undefined : toRun(startRun.get(target, new Date().toISOString(), Number(rows[at].at)));
      }),
    finish(run: Run): void {
      decision(() => {
        // A run that is no longer running (interrupted by a restart) keeps the verdict already recorded.
        const queued = toRun(selectOne.get(run.id));
        const ending = askFinish(run, queued);
        if (ending === 'refused') throw new Error(`run ${run.id}: status ${run.status} is not terminal`);
        if (ending === 'ignored' || !queued) return;
        const { casePath, model, engine, stage, mode, chain, continuedFrom, batchId, requiredReviewModels: models } = queued;
        // A recording learns its hash only when it writes the YAML.
        const hash = ending.hash ? run.hash : queued.hash;
        const cancelled = ending.cancelled ? { error: CANCELLED } : {};
        const data = JSON.stringify({ ...run, ...cancelled, casePath, model, engine, stage, mode, chain, continuedFrom, batchId, hash, requiredReviewModels: models });
        // Only the update that ends the run queues reviews or a full run's next step, so a repeated finish adds neither.
        if (!Number(finishRunning.run({ id: run.id, data }).changes)) return;
        // A run queued before reviewers were frozen at enqueue still gets the global ones saved now, as before.
        if (ending.reviewers !== 'nobody') queueReviews([run.id], [...new Set(ending.reviewers === 'frozen' ? models ?? [] : autoReviewModels())], true);
        if (ending.continues) continueFull(queued);
      });
    },
    activeBatches(): ActiveBatch[] {
      const found = new Map<number, ActiveBatch>();
      for (const { row, side, first } of members()) {
        if (side === 'out') continue;
        const title = String(row.title);
        const batch = found.get(first) ?? { id: String(row.batch ?? row.id), title, queuedAt: String(row.queued_at), queued: 0, running: 0 };
        // The first title of the batch, byte by byte.
        if (Buffer.compare(Buffer.from(title), Buffer.from(batch.title)) < 0) batch.title = title;
        if (side === 'queued') batch.queued++;
        if (side === 'running') batch.running++;
        found.set(first, batch);
      }
      return [...found.values()].filter(({ queued, running }) => queued + running > 0);
    },
    /** Ends a batch's queued runs as interrupted and asks the scheduler to stop its running ones; the number of runs touched. */
    cancel: (batch: string): number =>
      decision(() => {
        const of = members(batch);
        const ids = (wanted: 'queued' | 'running') => JSON.stringify(of.filter(({ side }) => side === wanted).map(({ row }) => String(row.id)));
        return Number(cancelQueued.run(new Date().toISOString(), ids('queued')).changes) + Number(cancelRunning.run(ids('running')).changes);
      }),
    interrupt(): void {
      interruptRunning.run(new Date().toISOString());
    },
    // A stale form must not release a later block on the same target.
    unblock(target?: string, runId?: string): void {
      decision(() => {
        const blocked = selectBlocked.all().map((row) => ({
          id: String(row.id), status: String(row.status), target: row.target === null ? undefined : String(row.target), blocked: true, wantedTarget: target, wantedId: runId,
        }));
        const lifted = askUnblocks(blocked);
        removeBlock.run(JSON.stringify(blocked.filter((_, at) => lifted[at]).map(({ id }) => id)));
      });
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
