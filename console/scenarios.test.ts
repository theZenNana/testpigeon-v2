// Scenario history and corrections: persistence, isolation per path, archived runs, reviewers. No browser, no model.
//   pnpm exec tsx --test console/scenarios.test.ts
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openScenarios } from './scenarios.ts';
import { openStore, REVIEW_MODELS, type Run } from './store.ts';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 10, minute)).toISOString();
const run = (id: string, casePath: string, minute: number, extra: Partial<Run> = {}): Run =>
  ({ id, casePath, title: id, status: 'failed', queuedAt: at(minute), ...extra });
const sha = (yaml: string) => createHash('sha256').update(yaml).digest('hex');
const A = sha('flow: A');
const B = sha('flow: B');
const X = 'cases/05-thread-create.yaml';
const Y = 'cases/e2e/05-thread-create.yaml';

// The store creates the shared tables; the scenarios module reads them through its own connection, as the console will.
const open = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'console-scenarios-'));
  const file = join(dir, 'console.sqlite');
  const store = openStore(file);
  const db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    store.close();
    rmSync(dir, { recursive: true });
  });
  return { file, store, db, scenarios: openScenarios(db) };
};

test('an empty database has no summaries and an unknown scenario has no runs and no corrections', (t) => {
  const { scenarios } = open(t);
  assert.deepEqual(scenarios.scenarioSummaries(), new Map());
  assert.deepEqual(scenarios.scenario(X), { casePath: X, runs: [], corrections: [] });
});

test('a correction survives closing and reopening the file, with the author and text exactly as written', (t) => {
  const { file, db, scenarios } = open(t);
  const before = Date.now();
  scenarios.addCorrection(X, A, 'QA', '  Butonul s-a mutat în meniu.\n');
  db.close();

  const reopened = new DatabaseSync(file);
  t.after(() => reopened.close());
  const [correction, ...rest] = openScenarios(reopened).scenario(X).corrections;
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...correction, createdAt: undefined }, { hash: A, author: 'QA', body: '  Butonul s-a mutat în meniu.\n', createdAt: undefined });
  assert.ok(Date.parse(correction.createdAt) >= before - 1, correction.createdAt);
  assert.equal(new Date(correction.createdAt).toISOString(), correction.createdAt);
});

test('A-B-A keeps three corrections, newest first, each on the exact revision it was written for', (t) => {
  const { scenarios } = open(t);
  scenarios.addCorrection(X, A, 'QA', 'first');
  scenarios.addCorrection(X, B, 'QA', 'second');
  scenarios.addCorrection(X, A, 'Dev', 'third');
  const corrections = scenarios.scenario(X).corrections;
  assert.deepEqual(corrections.map(({ hash, author, body }) => [hash, author, body]),
    [[A, 'Dev', 'third'], [B, 'QA', 'second'], [A, 'QA', 'first']]);
  assert.deepEqual(scenarios.scenarioSummaries().get(X), { total: 0, archived: 0, latest: corrections[0], reviewers: [] });
});

test('runs, analyses and corrections of one path never show under another', (t) => {
  const { store, scenarios } = open(t);
  store.importRun(run('x1', X, 1));
  store.importRun(run('y1', Y, 2));
  store.addAnalysis('y1', { body: 'doar pe Y', author: 'QA' });
  scenarios.addCorrection(Y, B, 'QA', 'doar pe Y');
  const x = scenarios.scenario(X);
  assert.deepEqual(x.runs.map(({ id, analyses }) => [id, analyses]), [['x1', []]]);
  assert.deepEqual(x.corrections, []);
  const summaries = scenarios.scenarioSummaries();
  assert.deepEqual(summaries.get(X), { total: 1, archived: 0, reviewers: [] });
  assert.equal(summaries.get(Y)?.latest?.body, 'doar pe Y');
  assert.equal(summaries.get(Y)?.total, 1);
});

test('archived runs stay in the history, flagged, and count in the summary', (t) => {
  const { store, scenarios } = open(t);
  store.importRun(run('old', X, 1, { hash: A }));
  store.importRun(run('new', X, 2, { status: 'passed', hash: B }));
  store.importRun(run('older', X, 0, { status: 'error', hash: A }));
  assert.equal(store.archiveIds(['old']), 1);
  assert.deepEqual(scenarios.scenario(X).runs.map(({ id, archived, hash }) => [id, archived, hash]),
    [['new', false, B], ['old', true, A], ['older', false, A]]);
  assert.deepEqual(scenarios.scenarioSummaries().get(X), { total: 3, archived: 1, reviewers: [] });
});

test('analyses attach to their run, newest first, archived runs included', (t) => {
  const { store, scenarios } = open(t);
  store.importRun(run('a', X, 1));
  store.importRun(run('b', X, 2));
  store.addAnalysis('a', { body: 'prima', author: 'QA', videoSec: 3.5 });
  store.addAnalysis('a', { body: 'a doua', author: 'Dev' });
  store.archiveIds(['a']);
  const [b, a] = scenarios.scenario(X).runs;
  assert.deepEqual(b.analyses, []);
  assert.deepEqual(a.analyses.map(({ createdAt: _createdAt, ...note }) => note),
    [{ body: 'a doua', author: 'Dev' }, { body: 'prima', author: 'QA', videoSec: 3.5 }]);
});

test('reviewers are the distinct models that answered on any run of the case, never errors, queued or running ones', (t) => {
  const { store, scenarios } = open(t);
  const [m0, m1, m2] = REVIEW_MODELS;
  assert.ok(m2, 'three offline review models');
  const answer = (status: 'confirmed' | 'disputed' | 'unclear' | 'error') => {
    const review = store.claimReview()!;
    store.finishReview(review.id, status, `${review.model} ${status}`, status === 'error' ? undefined : randomUUID());
    return review.model;
  };
  store.importRun(run('x1', X, 1));
  store.importRun(run('x2', X, 2));
  store.importRun(run('y1', Y, 3));
  assert.equal(store.requestReviews(['x1'], [m0]), 1);
  answer('confirmed');
  store.archiveIds(['x1']);
  assert.equal(store.requestReviews(['x2'], [m0]), 1);
  answer('disputed');
  assert.equal(store.requestReviews(['x2'], [m1]), 1);
  answer('error');
  assert.equal(store.requestReviews(['x2'], [m2]), 1);
  store.claimReview();
  assert.equal(store.requestReviews(['x1'], [m2]), 1);
  assert.equal(store.requestReviews(['y1'], [m1]), 1);
  // Oldest queued first: x1/m2 is claimed and answered, y1/m1 waits behind it.
  assert.equal(answer('unclear'), m2);
  answer('confirmed');

  const summaries = scenarios.scenarioSummaries();
  assert.deepEqual(summaries.get(X)?.reviewers, [m0, m2].sort());
  assert.deepEqual(summaries.get(Y)?.reviewers, [m1]);
});

test('addCorrection refuses a bad path, hash, author or body and writes nothing', (t) => {
  const { db, scenarios } = open(t);
  const good = [X, A, 'QA', 'text'] as const;
  const bad: [string, unknown[]][] = [
    ['casePath', ['', 'other/x.yaml', 'cases/x.yml', 'cases/../x.yaml', 'cases//x.yaml', 'cases/./x.yaml', '/cases/x.yaml', 'cases/x .yaml', 42]],
    ['hash', ['', A.toUpperCase(), A.slice(1), A + '0', 'g'.repeat(64), null]],
    ['author', ['', ' \n\t', 'x'.repeat(101), undefined]],
    ['body', ['', '  ', 'x'.repeat(1201), {}]],
  ];
  for (const [field, values] of bad) {
    const index = ['casePath', 'hash', 'author', 'body'].indexOf(field);
    for (const value of values) {
      const args = [...good] as unknown[];
      args[index] = value;
      assert.throws(() => (scenarios.addCorrection as (...a: unknown[]) => void)(...args), new RegExp(field), `${field}: ${String(value)}`);
    }
  }
  assert.equal(db.prepare('select count(*) as n from scenario_corrections').get()!.n, 0);
  scenarios.addCorrection(X, A, 'x'.repeat(100), 'x'.repeat(1200));
  assert.equal(scenarios.scenario(X).corrections.length, 1);
});
