import { isInvitation } from './invitations.ts';
// One case's whole history for the console: every run, archived ones included, with its notes, and the corrections
// people write against an exact YAML revision. Reads the tables openStore creates, so open the store on the file first.
import type { DatabaseSync } from 'node:sqlite';
import type { Run, RunAnalysis } from './store.ts';

export interface Correction {
  /** sha256 hex of the YAML the author read. */
  hash: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface Scenario {
  casePath: string;
  runs: (Run & { archived: boolean; analyses: RunAnalysis[] })[];
  corrections: Correction[];
}

export interface ScenarioSummary {
  total: number;
  archived: number;
  latest?: Correction;
  /** Models whose review of a run ended with an answer, sorted; errors and pending requests do not count. */
  reviewers: string[];
}

// Append-only: this module has no update or delete, an edit is a new row on the revision it was written for.
const schema = `
create table if not exists scenario_corrections (
  id integer primary key,
  case_path text not null,
  hash text not null,
  author text not null,
  body text not null,
  created_at text not null
);
create index if not exists scenario_corrections_case on scenario_corrections (case_path, created_at);
`;

const SHA256 = /^[0-9a-f]{64}$/;
// cases/<dirs>/<name>.yaml, without empty, '.' or '..' segments.
const isCasePath = (path: unknown): path is string => typeof path === 'string' && (isInvitation(path) || /^cases\/[\w./-]+\.yaml$/.test(path))
  && path.split('/').every(part => part && part !== '.' && part !== '..');
const checkText = (field: string, value: unknown, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`correction: ${field} must be 1-${max} characters`);
};

const toCorrection = (row: Record<string, unknown>): Correction =>
  ({ hash: String(row.hash), author: String(row.author), body: String(row.body), createdAt: String(row.created_at) });

export function openScenarios(db: DatabaseSync) {
  db.exec(schema);
  const insert = db.prepare('insert into scenario_corrections (case_path, hash, author, body, created_at) values (?, ?, ?, ?, ?)');
  // Same order as the store's history; id and rowid break ties within one millisecond.
  const selectRuns = db.prepare(`select data, exists (select 1 from run_archive where run_id = runs.id) as archived
    from runs where data ->> 'casePath' = ? order by queued_at desc, rowid desc`);
  const selectAnalyses = db.prepare(`select run_id, body, author, created_at, video_sec from run_analyses
    where run_id in (select id from runs where data ->> 'casePath' = ?) order by created_at desc, id desc`);
  const selectCorrections = db.prepare(`select hash, author, body, created_at from scenario_corrections
    where case_path = ? order by created_at desc, id desc`);
  const selectCounts = db.prepare(`select data ->> 'casePath' as path, count(*) as total, count(run_archive.run_id) as archived
    from runs left join run_archive on run_archive.run_id = runs.id group by path`);
  const selectLatest = db.prepare(`select case_path, hash, author, body, created_at from (select *, row_number() over
    (partition by case_path order by created_at desc, id desc) as n from scenario_corrections) where n = 1`);
  const selectReviewers = db.prepare(`select distinct runs.data ->> 'casePath' as path, run_reviews.model from run_reviews
    join runs on runs.id = run_reviews.run_id where run_reviews.status in ('confirmed','disputed','unclear') order by path, model`);

  return {
    /** Appends a correction with the server's time; throws and writes nothing when a field is invalid. */
    addCorrection(casePath: string, hash: string, author: string, body: string): void {
      if (!isCasePath(casePath)) throw new Error('correction: casePath must be a cases/<name>.yaml path');
      if (typeof hash !== 'string' || !SHA256.test(hash)) throw new Error('correction: hash must be a lowercase sha256 hex digest');
      checkText('author', author, 100);
      checkText('body', body, 1200);
      insert.run(casePath, hash, author, body, new Date().toISOString());
    },
    /** Newest first: runs, each run's analyses and the corrections. Reviews come from store.reviews(). */
    scenario(casePath: string): Scenario {
      const analyses = new Map<string, RunAnalysis[]>();
      for (const row of selectAnalyses.all(casePath)) {
        const id = String(row.run_id);
        if (!analyses.has(id)) analyses.set(id, []);
        analyses.get(id)!.push({
          body: String(row.body),
          author: String(row.author),
          createdAt: String(row.created_at),
          ...(row.video_sec === null ? {} : { videoSec: Number(row.video_sec) }),
        });
      }
      return {
        casePath,
        runs: selectRuns.all(casePath).map((row) => {
          const run = JSON.parse(String(row.data)) as Run;
          return { ...run, archived: !!row.archived, analyses: analyses.get(run.id) ?? [] };
        }),
        corrections: selectCorrections.all(casePath).map(toCorrection),
      };
    },
    /** Every path with runs or corrections, in three queries whatever the number of cases. */
    scenarioSummaries(): Map<string, ScenarioSummary> {
      const summaries = new Map<string, ScenarioSummary>();
      const of = (path: unknown) => {
        const key = String(path);
        if (!summaries.has(key)) summaries.set(key, { total: 0, archived: 0, reviewers: [] });
        return summaries.get(key)!;
      };
      for (const row of selectCounts.all()) Object.assign(of(row.path), { total: Number(row.total), archived: Number(row.archived) });
      for (const row of selectLatest.all()) of(row.case_path).latest = toCorrection(row);
      for (const row of selectReviewers.all()) of(row.path).reviewers.push(String(row.model));
      return summaries;
    },
  };
}
