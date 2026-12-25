// Store contract: queue order, target reservation, restart, history import. No browser, no model.
//   pnpm exec tsx --test console/store.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ARCHIVE, compareGroups, compareZones, placement } from './categories.ts';
import {
  modelStage, nextStage, openStore, pageKind, REVIEW_MODELS, reviewState, scenarioState, stageModel, type Review, type ReviewModel, type Run, type Store,
} from './store';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 10, minute)).toISOString();
const queued = (id: string, minute: number, target?: string): Run => ({
  id,
  casePath: `cases/${id}.yaml`,
  title: id,
  status: 'queued',
  queuedAt: at(minute),
  ...(target ? { target } : {}),
});
const tempFile = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'console-store-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'console.sqlite');
};

test('enqueue keeps the first copy of an id and rolls back a whole bad batch', () => {
  const store = openStore(':memory:');
  store.enqueue([queued('a', 1), queued('b', 2)]);
  store.enqueue([{ ...queued('a', 9), title: 'changed' }]);
  assert.equal(store.get('a')?.title, 'a');
  assert.throws(() => store.enqueue([queued('c', 3), { ...queued('d', 4), status: 'running' }]), /not queued/);
  assert.equal(store.get('c'), undefined);
  assert.deepEqual(store.list().map((run) => run.id), ['b', 'a']);
  store.close();
});

test('claim skips runs pinned to another target and marks the run running on the claimed target', () => {
  const store = openStore(':memory:');
  store.enqueue([queued('pinned', 1, 'T2'), queued('auto', 2)]);
  const run = store.claim('T1');
  assert.equal(run?.id, 'auto');
  assert.equal(run.status, 'running');
  assert.equal(run.target, 'T1');
  assert.match(run.startedAt ?? '', /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.deepEqual(store.get('auto'), run);
  assert.equal(store.claim('T2')?.id, 'pinned');
  store.close();
});

test('with two targets the third run waits until a target is free', () => {
  const store = openStore(':memory:');
  store.enqueue([queued('a', 1), queued('b', 2), queued('c', 3)]);
  const a = store.claim('T1');
  assert.equal(a?.id, 'a');
  assert.equal(store.claim('T2')?.id, 'b');
  assert.equal(store.claim('T1'), undefined);
  assert.equal(store.claim('T2'), undefined);
  assert.equal(store.get('c')?.status, 'queued');
  store.finish({ ...a, status: 'passed', endedAt: at(5), durationMs: 240_000 });
  assert.equal(store.claim('T1')?.id, 'c');
  store.close();
});

test('finish takes only a terminal verdict and only for a running run', () => {
  const store = openStore(':memory:');
  store.enqueue([queued('a', 1), queued('b', 2)]);
  const run = store.claim('T1');
  assert.ok(run);
  assert.throws(() => store.finish(run), /not terminal/);
  store.finish({ ...queued('b', 2), status: 'passed' });
  assert.equal(store.get('b')?.status, 'queued');
  store.finish({ ...run, status: 'failed', error: 'assert failed' });
  assert.equal(store.get('a')?.error, 'assert failed');
  store.close();
});

test('importRun is idempotent by midsceneId and refuses unfinished runs', () => {
  const store = openStore(':memory:');
  const run: Run = { ...queued('r1', 1), status: 'passed', midsceneId: 'm1', report: '/tmp/report.html' };
  assert.equal(store.importRun(run), true);
  assert.equal(store.importRun({ ...run, id: 'r2' }), false);
  assert.deepEqual(store.list(), [run]);
  assert.throws(() => store.importRun({ ...queued('r3', 2), midsceneId: 'm3' }), /not terminal/);
  store.close();
});

test('restart interrupts and blocks running runs, keeps the queue and the history', (t) => {
  const file = tempFile(t);
  const before = openStore(file);
  before.enqueue([queued('a', 1), queued('b', 2)]);
  assert.equal(before.importRun({ ...queued('old', 0), status: 'passed', midsceneId: 'm-old' }), true);
  assert.equal(before.claim('T1')?.id, 'a');
  before.close();

  const after = openStore(file);
  after.interrupt();
  assert.equal(after.get('a')?.status, 'interrupted');
  assert.equal(after.get('a')?.blocked, true);
  assert.equal(after.get('b')?.status, 'queued');
  assert.equal(after.claim('T1'), undefined);
  assert.equal(after.claim('T2')?.id, 'b');
  assert.deepEqual(after.list().map((run) => run.id), ['b', 'a', 'old']);
  after.close();
});

test('unblock preserves the interrupted verdict and the reservation of an active target', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([queued('a', 1), queued('b', 2), queued('c', 3), queued('d', 4)]);
  store.claim('T1');
  store.claim('T2');
  store.interrupt();
  const { blocked, ...before } = store.get('a')!;
  assert.equal(blocked, true);
  store.unblock('T1');
  assert.deepEqual(store.get('a'), before);
  assert.equal(store.claim('T2'), undefined);
  assert.equal(store.claim('T1')?.id, 'c');
  store.unblock();
  assert.equal(store.claim('T1'), undefined);
  assert.equal(store.claim('T2')?.id, 'd');
});

test('two connections on one file never reserve the same run or the same target', (t) => {
  const file = tempFile(t);
  const one = openStore(file);
  const two = openStore(file);
  one.enqueue([queued('a', 1), queued('b', 2), queued('c', 3)]);
  assert.equal(one.claim('T1')?.id, 'a');
  assert.equal(two.claim('T1'), undefined);
  assert.equal(two.claim('T2')?.id, 'b');
  assert.equal(one.claim('T3')?.id, 'c');
  assert.deepEqual(two.list().map((run) => [run.id, run.target]), [['c', 'T3'], ['b', 'T2'], ['a', 'T1']]);
  one.close();
  two.close();
});

test('media index survives reopen, skips active and indexed runs and returns requested ids only', (t) => {
  const file = tempFile(t);
  const store = openStore(file);
  store.enqueue([queued('active', 5)]);
  for (const id of ['a','b','c']) store.importRun({ ...queued(id, 1), status: 'failed' });
  assert.deepEqual(store.unindexedTerminalRuns(2).map(r => r.id), ['c', 'b']);
  const meta = { screenshotCount: 2, firstScreenshot: 'a.png', hasVideo: true };
  store.setRunMedia('a', meta);
  store.setRunMedia('c', { screenshotCount: 0, hasVideo: false });
  store.close();
  const next = openStore(file);
  t.after(() => next.close());
  assert.deepEqual(next.mediaMap(['a','b']), new Map([['a',meta]]));
  assert.equal(next.mediaMap([]).size, 0);
  assert.deepEqual(next.unindexedTerminalRuns(20).map(r => r.id), ['b']);
  assert.deepEqual(next.totals(), { total: 4, failed: 3, running: 0, video: 1, photo: 1 });
  next.setRunMedia('a', { screenshotCount: 0, hasVideo: false });
  assert.equal(next.listRuns({ media: '1' }).total, 0);
});

test('category counts cover all pages, follow moved cases, and precede the status filter', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const catalog = [
    { path: 'cases/a.yaml', tags: ['zona:E2E', 'grup:crm'] },
    { path: 'cases/b.yaml', tags: ['zona:E2E', 'grup:roles'] },
    { path: 'cases/c.yaml', tags: ['settings', 'sidebar'] },
    { path: 'cases/eval/d.yaml', tags: ['zona:Evaluri', 'grup:crm'] },
  ];
  for (let i = 0; i < 53; ++i) {
    store.importRun({ ...queued('test' + i, i), casePath: catalog[0].path, status: i ? 'passed' : 'failed' });
  }
  for (const { path } of catalog.slice(1)) store.importRun({ ...queued(path, 60), casePath: path, status: 'failed' });
  const list = store.listRuns({ zone: 'E2E', group: 'CRM', status: 'failed' }, catalog);
  assert.equal(list.counts.passed, 52);
  assert.equal(list.total, 1);
  assert.deepEqual(list.runs.map(r => r.id), ['test0']);
  assert.equal(list.categories.get('cases/a.yaml')?.count, 53);
  assert.equal(store.listRuns({ zone: 'E2E', page: 2 }, catalog).runs.length, 4);
  assert.equal(store.listRuns({ zone: 'Aplicație', group: 'Setări' }, catalog).total, 1);
  assert.equal(store.listRuns({ zone: 'Evaluri', group: 'Roluri' }, catalog).total, 0);
  assert.equal(store.listRuns({ hideEvals: '1' }, catalog).total, 55);
  store.setGroups(['cases/a.yaml'], { zone: 'Nouă', group: 'Facturi' });
  assert.equal(store.listRuns({ zone: 'E2E' }, catalog).total, 1);
  assert.equal(store.listRuns({ zone: 'Nouă', group: 'Facturi' }, catalog).total, 53);
  assert.equal(store.listRuns({ zone: 'Nouă' }).total, 53, 'saved category survives a missing YAML');
  store.setGroups(['cases/a.yaml'], null);
  assert.equal(store.listRuns({ zone: 'E2E' }, catalog).total, 54);
});

test('placement: a manual move first, then the path for cases/e2e/ and cases/eval/, then zona:/grup:, then the tag rules', () => {
  const at = (path: string, ...tags: string[]) => placement({ path, tags });
  assert.deepEqual(placement({ path: 'cases/e2e/t.yaml', tags: ['zona:E2E'], placement: { zone: 'Nouă', group: 'G' } }), { zone: 'Nouă', group: 'G' });
  assert.deepEqual(at('cases/e2e/catalog/t.yaml', 'zona:E2E', 'grup:crm', 'settings'), { zone: ARCHIVE, group: 'CRM' });
  assert.deepEqual(at('cases/eval/e.yaml', 'zona:Evaluri', 'grup:invoicing'), { zone: 'Chat', group: 'Facturare' });
  assert.deepEqual(at('cases/a.yaml', 'zona:E2E', 'grup:roles'), { zone: 'E2E', group: 'Roluri' }, 'explicit zona:E2E stays on a native path');
  assert.deepEqual(at('cases/a.yaml', 'zona:Fluxuri', 'grup:crm'), { zone: 'Fluxuri', group: 'Vânzări' });
  assert.deepEqual(at('cases/a.yaml', 'zona:Fluxuri', 'grup:sales'), { zone: 'Fluxuri', group: 'Vânzări' });
  assert.deepEqual(at('cases/a.yaml', 'zona:Fluxuri', 'grup:payroll'), { zone: 'Fluxuri', group: 'Salarizare' });
  assert.deepEqual(at('cases/a.yaml', 'settings', 'grup:roles'), { zone: 'Aplicație', group: 'Roluri' });
  assert.deepEqual(at('cases/a.yaml', 'sidebar', 'settings'), { zone: 'Aplicație', group: 'Setări' });
  assert.deepEqual(at('cases/a.yaml', 'sidebar', 'threads'), { zone: 'Aplicație', group: 'Threaduri' });
  assert.deepEqual(at('cases/a.yaml', 'sidebar', 'messages'), { zone: 'Aplicație', group: 'Mesaje' });
  assert.deepEqual(at('cases/a.yaml', 'sidebar', 'team', 'chat'), { zone: 'Aplicație', group: 'Astăzi' });
  assert.deepEqual(at('cases/a.yaml', 'sidebar', 'shell'), { zone: 'Aplicație', group: 'Bară laterală' });
  assert.deepEqual(at('cases/a.yaml', 'pilot', 'invoicing', 'visual'), { zone: 'Motor', group: 'Liste' });
  assert.deepEqual(at('cases/a.yaml', 'pilot', 'crm', 'delete', 'relations'), { zone: 'Motor', group: 'Relații și ștergere' });
  assert.deepEqual(at('cases/a.yaml', 'pilot', 'crm', 'delete'), { zone: 'Motor', group: 'Formulare' });
  assert.deepEqual(at('cases/a.yaml', 'readonly'), { zone: 'Negrupate', group: '' });
});

test('zones sort Aplicație, Motor, Fluxuri, Chat, custom in place, Negrupate, Arhivă; groups follow BROWSER_GROUPS', () => {
  assert.deepEqual(['Arhivă', 'Nouă', 'Negrupate', 'Chat', 'Altă', 'Fluxuri', 'Motor', 'Aplicație'].sort(compareZones),
    ['Aplicație', 'Motor', 'Fluxuri', 'Chat', 'Nouă', 'Altă', 'Negrupate', 'Arhivă']);
  assert.deepEqual(['X', 'Roluri', 'A', 'Liste', 'Formulare'].sort((a, b) => compareGroups('Motor', a, b)), ['Liste', 'Formulare', 'Roluri', 'X', 'A']);
  assert.deepEqual(['b', 'a'].sort((a, b) => compareGroups('constructor', a, b)), ['b', 'a'], 'a custom zone keeps its groups in place');
});

test('history: cases/e2e/ runs sit in Arhivă, cases/eval/ in Chat, missing YAMLs included, and zone=Evaluri still opens Chat', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const catalog = [
    { path: 'cases/21-today.yaml', tags: ['sidebar', 'team'] },
    { path: 'cases/e2e/x.yaml', tags: ['zona:E2E', 'grup:crm'] },
    { path: 'cases/eval/y.yaml', tags: ['zona:Evaluri', 'grup:crm'] },
  ];
  const paths = [...catalog.map(({ path }) => path), 'cases/e2e/gone.yaml', 'cases/eval/gone.yaml', 'cases/gone.yaml'];
  for (const path of paths) store.importRun({ ...queued(path, 1), casePath: path, status: 'passed' });
  assert.deepEqual(store.listRuns({ zone: ARCHIVE }, catalog).runs.map(r => r.casePath).sort(), ['cases/e2e/gone.yaml', 'cases/e2e/x.yaml']);
  assert.deepEqual({ ...store.listRuns({}, catalog).categories.get('cases/eval/gone.yaml') }, { zone: 'Chat', group: '', count: 1 });
  assert.equal(store.listRuns({ zone: 'Negrupate' }, catalog).runs[0]?.casePath, 'cases/gone.yaml');
  assert.equal(store.listRuns({ zone: 'Aplicație', group: 'Astăzi' }, catalog).total, 1);
  assert.equal(pageKind({ zone: 'Chat' }), 'eval');
  assert.equal(store.listRuns({ zone: 'Chat' }, catalog).total, 2);
  assert.equal(store.listRuns({ zone: 'Evaluri' }, catalog).total, 2);
  assert.equal(store.listRuns({ zone: 'Evaluri', group: 'CRM' }, catalog).total, 1);
  store.setGroups(['cases/21-today.yaml'], { zone: 'Chat', group: '' });
  assert.equal(store.listRuns({ zone: 'Chat', kind: 'browser' }, catalog).runs[0]?.casePath, 'cases/21-today.yaml', 'an explicit kind wins over zone=Chat');
  assert.equal(store.listRuns({ zone: 'Chat' }, catalog).total, 2);
});

test('video and photo are independent, their intersection is explicit and legacy media is their union', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  for (const id of ['both', 'photo', 'video', 'none']) {
    store.importRun({ ...queued(id, 1), status: id === 'photo' ? 'failed' : 'passed' });
  }
  store.setRunMedia('photo', { screenshotCount: 2, hasVideo: false });
  assert.equal(store.totals().video, 0);
  store.setRunMedia('video', { screenshotCount: 0, hasVideo: true });
  store.setRunMedia('both', { screenshotCount: 1, hasVideo: true });
  assert.deepEqual(store.listRuns({ video: '1' }).runs.map(r => r.id), ['video', 'both']);
  assert.deepEqual(store.listRuns({ photo: '1' }).runs.map(r => r.id), ['photo', 'both']);
  assert.deepEqual(store.listRuns({ photo: true, video: true }).runs.map(r => r.id), ['both']);
  assert.equal(store.listRuns({ media: '1' }).total, 3);
  assert.equal(store.listRuns({ video: '1' }).counts.failed, 0);
  assert.equal(store.listRuns({ photo: '1' }).counts.failed, 1);
});

test('history filters before paging, with literal Unicode search and contextual status counts', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 53; ++i) {
    store.importRun({ ...queued('test' + i, i, 'T'), model: 'luna', status: i ? 'passed' : 'error' });
  }
  const entry: Run = { ...queued('special', 59, 'T'), model: 'luna', title: 'EȘEC', status: 'failed',
    error: '100%_literal', steps: [{ name: 'Pas unic', status: 'failed', error: 'cu "ghilimele"' }] };
  store.importRun(entry);
  store.setRunMedia('special', { screenshotCount: 0, hasVideo: true });
  store.setRunMedia('test0', { screenshotCount: 1, hasVideo: false });
  store.enqueue([queued('active1', 60), queued('active2', 61)]);
  store.claim('T');
  assert.equal(store.listRuns().runs.length, 50);
  assert.equal(store.listRuns({ page: 2 }).runs.length, 6);
  assert.equal(store.listRuns({ status: 'active' }).total, 2);
  assert.equal(store.listRuns({ target: '@auto' }).total, 1);
  for (const q of ['eșec', '%_', 'PAS UNIC', '"ghilimele"', 'special', 'cases/special']) {
    assert.deepEqual(store.listRuns({ q }).runs, [entry]);
  }
  assert.equal(store.listRuns({ q: "' OR 1=1" }).total, 0);
  const list = store.listRuns({ media: '1', status: 'failed', model: 'luna', target: 'T' });
  assert.deepEqual(list.runs, [entry]);
  assert.equal(list.media.get('special')?.hasVideo, true);
  assert.equal(list.counts.error, 1);
  assert.equal(list.all, 2);
  assert.equal(list.total, 1);
  assert.equal(store.listRuns({ case: 'cases/test1.yaml', target: 'T', media: true }).total, 0);
});

test('archiveIds archives exactly the chosen finished runs and counts a repeated id once', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  for (const id of ['a', 'b', 'c']) store.importRun({ ...queued(id, 1), status: 'passed' });
  assert.equal(store.archiveIds(['a', 'b', 'a']), 2);
  assert.deepEqual(store.listCurrent().map((run) => run.id), ['c']);
  assert.equal(store.isArchived('a'), true);
  assert.equal(store.archiveIds([]), 0);
});

test('archiveIds archives nothing when one id is queued, running, blocked, unknown or already archived', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([queued('blocked', 1), queued('running', 2), queued('queued', 3)]);
  assert.equal(store.claim('T1')?.id, 'blocked');
  store.interrupt();
  assert.equal(store.claim('T2')?.id, 'running');
  for (const id of ['done', 'old']) store.importRun({ ...queued(id, 4), status: 'failed' });
  assert.equal(store.archiveIds(['old']), 1);
  for (const bad of ['queued', 'running', 'blocked', 'missing', 'old']) {
    assert.equal(store.archiveIds(['done', bad]), 0, bad);
  }
  assert.equal(store.isArchived('done'), false);
  assert.equal(store.get('blocked')?.blocked, true);
  assert.equal(store.archiveIds(['done']), 1);
});

test('a note and the archive stay on their own run: the rerun stays current and the verdict is unchanged', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const parent: Run = { ...queued('parent', 1), status: 'failed', error: 'assert failed' };
  store.importRun(parent);
  store.enqueue([{ ...queued('rerun', 2), parentId: 'parent' }]);
  store.addAnalysis('parent', { body: 'Pică la login', author: 'QA' });
  assert.equal(store.archiveIds(['parent']), 1);
  assert.deepEqual(store.get('parent'), parent);
  assert.equal(store.isArchived('rerun'), false);
  assert.deepEqual(store.analyses('rerun'), []);
  assert.throws(() => store.addAnalysis('rerun', { body: 'prea devreme', author: 'QA' }), /not terminal/);
  const rerun = store.claim('T1');
  assert.ok(rerun);
  store.finish({ ...rerun, status: 'passed' });
  store.addAnalysis('rerun', { body: 'Trece acum', author: 'QA' });
  assert.deepEqual(store.analyses('parent').map((note) => note.body), ['Pică la login']);
  assert.deepEqual(store.analyses('rerun').map((note) => note.body), ['Trece acum']);
  assert.equal(store.get('rerun')?.status, 'passed');
});

test('addAnalysis checks the note and the run before writing anything', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.importRun({ ...queued('done', 1), status: 'passed' });
  store.enqueue([queued('running', 2), queued('queued', 3)]);
  assert.equal(store.claim('T1')?.id, 'running');
  const note = { body: 'Butonul Salvează lipsește', author: 'QA' };
  assert.throws(() => store.addAnalysis('done', { ...note, body: '' }), /body/);
  assert.throws(() => store.addAnalysis('done', { ...note, body: ' \n\t' }), /body/);
  assert.throws(() => store.addAnalysis('done', { ...note, body: 'x'.repeat(2001) }), /body/);
  assert.throws(() => store.addAnalysis('done', { ...note, author: 'x'.repeat(101) }), /author/);
  assert.throws(() => store.addAnalysis('done', { ...note, author: '  ' }), /author/);
  assert.throws(() => store.addAnalysis('done', { ...note, videoSec: -1 }), /videoSec/);
  assert.throws(() => store.addAnalysis('done', { ...note, videoSec: Number.NaN }), /videoSec/);
  assert.throws(() => store.addAnalysis('done', { ...note, videoSec: Infinity }), /videoSec/);
  assert.throws(() => store.addAnalysis('missing', note), /not found/);
  assert.throws(() => store.addAnalysis('running', note), /not terminal/);
  assert.throws(() => store.addAnalysis('queued', note), /not terminal/);
  assert.deepEqual(['done', 'missing', 'running', 'queued'].flatMap((id) => store.analyses(id)), []);
  store.addAnalysis('done', { body: 'x'.repeat(2000), author: 'x'.repeat(100), videoSec: 0 });
  assert.equal(store.analyses('done')[0]?.videoSec, 0);
});

test('analyses list newest first, break equal timestamps by insertion, include archived runs and survive reopen', (t) => {
  const file = tempFile(t);
  const store = openStore(file);
  store.importRun({ ...queued('done', 1), status: 'interrupted' });
  assert.equal(store.archiveIds(['done']), 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(10)) });
  store.addAnalysis('done', { body: 'prima', author: 'Ana' });
  store.addAnalysis('done', { body: 'a doua, aceeași milisecundă', author: 'Ana', videoSec: 12.5 });
  t.mock.timers.tick(60_000);
  store.addAnalysis('done', { body: 'ultima', author: 'Dan', videoSec: 0 });
  store.close();
  const next = openStore(file);
  t.after(() => next.close());
  assert.deepEqual(next.analyses('done'), [
    { body: 'ultima', author: 'Dan', createdAt: at(11), videoSec: 0 },
    { body: 'a doua, aceeași milisecundă', author: 'Ana', createdAt: at(10), videoSec: 12.5 },
    { body: 'prima', author: 'Ana', createdAt: at(10) },
  ]);
  assert.equal(next.isArchived('done'), true);
});

const trace = '123e4567-e89b-12d3-a456-426614174000';
// Three of the offline REVIEW_MODELS fixtures, in a fixed order whatever models.ts lists.
const THREE = ['gpt-6-astra', 'fable', 'claude-opus-5-5'];

test('requestReviews writes nothing for 0 or 51 ids, an unknown model, or one missing, active or eval run', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const ids = Array.from({ length: 51 }, (_, i) => 'r' + i);
  for (const id of ids) store.importRun({ ...queued(id, 1), status: 'passed' });
  store.importRun({ ...queued('eval', 1), casePath: 'cases/eval/e.yaml', status: 'passed' });
  store.enqueue([queued('running', 2), queued('queued', 3)]);
  assert.equal(store.claim('T1')?.id, 'running');
  assert.equal(store.requestReviews([], ['fable']), 0);
  assert.equal(store.requestReviews(ids, ['fable']), 0);
  assert.equal(store.requestReviews(['r0'], ['fable', 'gpt-4']), 0);
  for (const bad of ['missing', 'running', 'queued', 'eval']) assert.equal(store.requestReviews(['r0', bad], ['fable']), 0, bad);
  assert.equal(store.reviews([...ids, 'eval', 'running', 'queued']).size, 0);
  assert.equal(store.claimReview(), undefined);
  assert.equal(store.requestReviews(ids.slice(0, 50), ['fable']), 50);
});

test('requestReviews skips a pair already queued, running or answered, adds another model and retries only after an error', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  for (const id of ['a', 'b']) store.importRun({ ...queued(id, 1), status: 'failed' });
  assert.equal(store.requestReviews(['a', 'a'], ['fable', 'fable']), 1);
  assert.equal(store.requestReviews(['a'], ['fable']), 0, 'queued');
  assert.equal(store.requestReviews(['a'], THREE), 2);
  const claimed = [store.claimReview()!, store.claimReview()!, store.claimReview()!];
  assert.deepEqual(claimed.map((review) => review.model), ['fable', 'gpt-6-astra', 'claude-opus-5-5']);
  assert.equal(store.requestReviews(['a'], THREE), 0, 'running');
  store.finishReview(claimed[0].id, 'confirmed', 'Pică la fel în video', trace);
  store.finishReview(claimed[1].id, 'disputed', 'Butonul există', trace);
  store.finishReview(claimed[2].id, 'unclear', 'Video prea scurt', trace);
  assert.equal(store.requestReviews(['a'], THREE), 0, 'answered');
  assert.equal(store.requestReviews(['b'], ['fable']), 1);
  store.finishReview(store.claimReview()!.id, 'error', 'model timeout');
  assert.equal(store.requestReviews(['b'], ['fable']), 1);
  assert.equal(store.requestReviews(['b'], ['fable']), 0);
  assert.deepEqual(store.reviews(['b']).get('b')?.map((review) => review.status), ['queued', 'error']);
  assert.equal(store.reviews(['a']).get('a')?.length, 3);
});

test('claimReview takes the oldest queued review and finishReview takes a checked answer only for a running one', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  for (const id of ['a', 'b']) store.importRun({ ...queued(id, 1), status: 'passed' });
  assert.equal(store.claimReview(), undefined);
  store.requestReviews(['a'], ['fable']);
  store.requestReviews(['b'], ['fable']);
  const review = store.claimReview()!;
  assert.equal(review.runId, 'a');
  assert.equal(review.status, 'running');
  assert.equal(review.finishedAt, undefined);
  const waiting = store.reviews(['b']).get('b')![0];
  assert.throws(() => store.finishReview(waiting.id, 'confirmed', 'ok', trace), /not running/);
  assert.throws(() => store.finishReview(999, 'confirmed', 'ok', trace), /not running/);
  assert.throws(() => store.finishReview(review.id, 'confirmed', ' \n\t', trace), /body/);
  assert.throws(() => store.finishReview(review.id, 'confirmed', 'x'.repeat(1201), trace), /body/);
  assert.throws(() => store.finishReview(review.id, 'confirmed', 'ok'), /traceId/);
  assert.throws(() => store.finishReview(review.id, 'disputed', 'ok', 'not-a-uuid'), /traceId/);
  assert.throws(() => store.finishReview(review.id, 'queued' as never, 'ok', trace), /status/);
  assert.equal(store.reviews(['a']).get('a')![0].status, 'running');
  store.finishReview(review.id, 'confirmed', `  ${'x'.repeat(1200)}  `, trace);
  const done = store.reviews(['a']).get('a')![0];
  assert.equal(done.status, 'confirmed');
  assert.equal(done.body, 'x'.repeat(1200));
  assert.equal(done.traceId, trace);
  assert.match(done.finishedAt ?? '', /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.throws(() => store.finishReview(review.id, 'confirmed', 'again', trace), /not running/);
  const next = store.claimReview()!;
  assert.equal(next.runId, 'b');
  store.finishReview(next.id, 'error', 'model timeout');
  assert.equal(store.reviews(['b']).get('b')![0].traceId, undefined);
  assert.equal(store.claimReview(), undefined);
});

test('interruptReviews turns running reviews into retryable errors and keeps the queued ones', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.importRun({ ...queued('a', 1), status: 'passed' });
  store.requestReviews(['a'], ['fable', 'gpt-6-astra']);
  const running = store.claimReview()!;
  store.interruptReviews();
  const [astra, fable] = store.reviews(['a']).get('a')!;
  assert.equal(astra.status, 'queued');
  assert.equal(fable.id, running.id);
  assert.equal(fable.status, 'error');
  assert.match(fable.finishedAt ?? '', /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.throws(() => store.finishReview(running.id, 'confirmed', 'prea târziu', trace), /not running/);
  assert.equal(store.requestReviews(['a'], ['fable']), 1);
});

test('reviewState looks only at the latest review of each model', () => {
  const review = (id: number, model: ReviewModel, status: Review['status']): Review => ({ id, runId: 'a', model, status, requestedAt: at(id) });
  assert.equal(reviewState([]), 'none');
  assert.equal(reviewState([review(1, 'fable', 'confirmed'), review(2, 'gpt-6-astra', 'queued')]), 'pending');
  assert.equal(reviewState([review(2, 'fable', 'running'), review(1, 'fable', 'confirmed')]), 'pending');
  assert.equal(reviewState([review(1, 'fable', 'error'), review(2, 'fable', 'confirmed')]), 'validated', 'a retried error');
  assert.equal(reviewState([review(1, 'fable', 'confirmed'), review(2, 'gpt-6-astra', 'confirmed')]), 'validated');
  for (const status of ['disputed', 'unclear', 'error'] as const) {
    assert.equal(reviewState([review(1, 'fable', 'confirmed'), review(2, 'gpt-6-astra', status)]), 'attention', status);
  }
});

test('the review filter counts and pages in SQL with the reviewState rules and leaves out active and eval runs', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const validated = Array.from({ length: 53 }, (_, i) => 'v' + i);
  validated.forEach((id, i) => store.importRun({ ...queued(id, i), status: i ? 'passed' : 'failed' }));
  for (const id of ['pending', 'attention', 'none']) store.importRun({ ...queued(id, 59), status: 'failed' });
  store.importRun({ ...queued('eval', 59), casePath: 'cases/eval/e.yaml', status: 'passed' });
  store.enqueue([queued('active', 60)]);
  assert.equal(store.requestReviews(validated.slice(0, 50), ['fable']), 50);
  assert.equal(store.requestReviews([...validated.slice(50), 'pending', 'attention'], ['fable']), 5);
  for (let review; (review = store.claimReview());) store.finishReview(review.id, 'confirmed', 'ok', trace);
  const answer = (id: string, status: 'confirmed' | 'disputed' | 'error') => {
    assert.equal(store.requestReviews([id], ['gpt-6-astra']), 1);
    const review = store.claimReview()!;
    assert.equal(review.runId, id);
    store.finishReview(review.id, status, 'răspuns', status === 'error' ? undefined : trace);
  };
  answer('v0', 'error');
  answer('v0', 'confirmed');
  answer('attention', 'disputed');
  store.requestReviews(['pending'], ['gpt-6-astra']);

  const list = store.listRuns({ review: 'validated' });
  assert.equal(list.total, 53);
  assert.equal(list.runs.length, 50);
  assert.deepEqual([list.counts.passed, list.counts.failed], [52, 1]);
  assert.equal(store.listRuns({ review: 'validated', page: 2 }).runs.length, 3);
  assert.deepEqual(store.listRuns({ review: 'validated', status: 'failed' }).runs.map((run) => run.id), ['v0']);
  assert.deepEqual(store.listRuns({ review: 'pending' }).runs.map((run) => run.id), ['pending']);
  assert.deepEqual(store.listRuns({ review: 'attention' }).runs.map((run) => run.id), ['attention']);
  const none = store.listRuns({ review: 'none' });
  assert.deepEqual(none.runs.map((run) => run.id), ['none']);
  assert.equal(none.counts.queued, 0);
  assert.equal(store.listRuns().total, 57);
  assert.equal(store.listRuns({ kind: 'eval' }).total, 1);
  assert.equal(store.listRuns({ kind: 'eval', review: 'none' }).total, 0);

  const reviews = store.reviews(['v0', 'pending', 'attention', 'none']);
  assert.deepEqual(['v0', 'pending', 'attention', 'none'].map((id) => reviewState(reviews.get(id) ?? [])),
    ['validated', 'pending', 'attention', 'none']);
  assert.deepEqual(reviews.get('v0')?.map((review) => [review.model, review.status]),
    [['gpt-6-astra', 'confirmed'], ['gpt-6-astra', 'error'], ['fable', 'confirmed']]);
  assert.equal(reviews.has('none'), false);
});

// Each run gets its own target, so it is the one claimed whatever else waits in the queue.
const start = (store: Store, run: Run) => {
  store.enqueue([run]);
  const claimed = store.claim(run.id);
  assert.equal(claimed?.id, run.id);
  return claimed;
};
const queuedModels = (store: Store, id: string) =>
  (store.reviews([id]).get(id) ?? []).map((review) => `${review.model} ${review.status}`).sort();

test('auto review models default to none, keep their order across a reopen, and [] turns them off', (t) => {
  const file = tempFile(t);
  const store = openStore(file);
  assert.deepEqual(store.autoReviewModels(), []);
  store.setAutoReviewModels(['claude-opus-5-5', 'fable']);
  store.close();
  const next = openStore(file);
  t.after(() => next.close());
  assert.deepEqual(next.autoReviewModels(), ['claude-opus-5-5', 'fable']);
  next.setAutoReviewModels([]);
  assert.deepEqual(next.autoReviewModels(), []);
});

test('setAutoReviewModels rejects unknown, repeated, too many or non-string ids and keeps the saved choice', (t) => {
  const store = openStore(tempFile(t));
  t.after(() => store.close());
  store.setAutoReviewModels(['fable']);
  for (const bad of [['gpt-4'], ['fable', 'fable'], [...REVIEW_MODELS, 'fable'], [42], ['fable', null], 'fable', null]) {
    assert.throws(() => store.setAutoReviewModels(bad as string[]), /auto review/, JSON.stringify(bad));
  }
  assert.deepEqual(store.autoReviewModels(), ['fable']);
});

test('finish queues the chosen reviews once for a failed or errored browser run', (t) => {
  const store = openStore(tempFile(t));
  t.after(() => store.close());
  store.setAutoReviewModels(THREE);
  const failed = start(store, queued('failed', 1));
  store.finish({ ...failed, status: 'failed', error: 'assert failed' });
  store.finish({ ...failed, status: 'failed', error: 'second finish' });
  assert.equal(store.get('failed')?.error, 'assert failed');
  assert.deepEqual(queuedModels(store, 'failed'), ['claude-opus-5-5 queued', 'fable queued', 'gpt-6-astra queued']);
  store.setAutoReviewModels(['fable']);
  const error = start(store, queued('error', 2));
  store.finish({ ...error, status: 'error', error: 'browser crashed' });
  assert.deepEqual(queuedModels(store, 'error'), ['fable queued']);
});

test('finish queues no review for a passed, interrupted, eval or no longer running run, nor with none chosen', (t) => {
  const store = openStore(tempFile(t));
  t.after(() => store.close());
  const unset = start(store, queued('unset', 1));
  store.finish({ ...unset, status: 'failed' });
  store.setAutoReviewModels(['fable']);
  const passed = start(store, queued('passed', 2));
  store.finish({ ...passed, status: 'passed' });
  const interrupted = start(store, queued('interrupted', 3));
  store.finish({ ...interrupted, status: 'interrupted' });
  const evalRun = start(store, { ...queued('eval', 4), casePath: 'cases/eval/e.yaml' });
  store.finish({ ...evalRun, status: 'failed' });
  const restarted = start(store, queued('restarted', 5));
  store.interrupt();
  store.finish({ ...restarted, status: 'failed' });
  assert.equal(store.get('restarted')?.status, 'interrupted');
  store.setAutoReviewModels([]);
  const disabled = start(store, queued('disabled', 6));
  store.finish({ ...disabled, status: 'failed' });
  store.setAutoReviewModels(['fable']);
  store.enqueue([queued('waiting', 7)]);
  store.finish({ ...queued('waiting', 7), status: 'error' });
  assert.equal(store.get('waiting')?.status, 'queued');
  assert.equal(store.reviews(['unset', 'passed', 'interrupted', 'eval', 'restarted', 'disabled', 'waiting']).size, 0);
  assert.equal(store.claimReview(), undefined);
});

test('finish queues the global reviewers frozen at enqueue, whatever any connection saved since, and requestReviews still adds the other models', (t) => {
  const file = tempFile(t);
  const runner = openStore(file);
  const server = openStore(file);
  t.after(() => { runner.close(); server.close(); });
  server.setAutoReviewModels(['fable']);
  const run = start(runner, queued('a', 1));
  server.setAutoReviewModels(['gpt-6-astra']);
  runner.finish({ ...run, status: 'failed' });
  assert.deepEqual(queuedModels(server, 'a'), ['fable queued']);
  assert.equal(server.requestReviews(['a'], THREE), 2);
  assert.deepEqual(queuedModels(server, 'a'), ['claude-opus-5-5 queued', 'fable queued', 'gpt-6-astra queued']);
  assert.equal(server.requestReviews(['a'], ['fable']), 0, 'the auto review is already queued');
});

test('a saved case pair survives restart, never reviews passes and retries an interrupted agent just once', t => {
  const file = tempFile(t);
  const initial = openStore(file);
  const path = 'cases/a.yaml';
  const models = ['fable', 'gpt-6-astra'];
  initial.setPolicies([path], { reviews: models });
  for (const invalid of [['fable', 'fable'], ['fable', 'bad'], 'fable', [42]]) {
    assert.throws(() => initial.setPolicies([path], { reviews: invalid as string[] }), /case policy/);
  }
  assert.throws(() => initial.setPolicies(['cases/eval/a.yaml'], { reviews: models }));
  initial.close();
  const store = openStore(file);
  t.after(() => store.close());
  assert.deepEqual(store.caseReviews().get(path), models);
  store.enqueue([queued('a', 1), { ...queued('b', 2), casePath: path }]);
  store.finish({ ...store.claim('T')!, status: 'passed' });
  assert.equal(store.claimReview(), undefined);
  const failed = { ...store.claim('T')!, status: 'failed' as const };
  store.finish(failed);
  store.finish(failed);
  const first = store.claimReview()!;
  store.interruptReviews();
  const second = store.claimReview()!;
  assert.notEqual(first.model, second.model);
  store.interruptReviews();
  for (const expected of [first, second]) {
    assert.equal(store.claimReview()?.model, expected.model);
    store.interruptReviews();
  }
  assert.equal(store.claimReview(), undefined);
  assert.equal(store.reviews(['b']).get('b')?.length, 4);
});

test('legacy pairs move into case policies once and stay for a rollback, a reset stays reset, old queued runs keep their rules and unavailable reviewers block enqueue', t => {
  const file = tempFile(t);
  openStore(file).close();
  const legacy = new DatabaseSync(file);
  legacy.exec(`create table case_reviews (case_path text primary key, first_model text not null, second_model text not null);
    insert into case_reviews values ('cases/a.yaml', 'fable', 'gpt-6-astra'), ('cases/gone.yaml', 'fable', 'gone-model')`);
  const insert = legacy.prepare('insert into runs (data) values (?)');
  insert.run(JSON.stringify({ ...queued('old-pair', 1, 'T1'), requiredReviewModels: ['fable', 'gpt-6-astra'] }));
  insert.run(JSON.stringify(queued('old-global', 2, 'T2')));
  legacy.close();

  const migrated = openStore(file);
  assert.deepEqual(migrated.caseReviews(), new Map([['cases/a.yaml', ['fable', 'gpt-6-astra']], ['cases/gone.yaml', ['fable', 'gone-model']]]));
  migrated.setPolicies(['cases/a.yaml'], { reviews: null });
  migrated.close();
  // The old console, rolled back, still reads its rules and may write more.
  const rollback = new DatabaseSync(file);
  assert.equal(rollback.prepare('select count(*) as n from case_reviews').get()!.n, 2);
  rollback.exec("insert into case_reviews values ('cases/b.yaml', 'fable', 'gpt-6-astra')");
  rollback.close();

  const store = openStore(file);
  t.after(() => store.close());
  assert.deepEqual([...store.caseReviews().keys()], ['cases/gone.yaml'], 'neither the reset rule nor a later legacy row comes back');
  assert.throws(() => store.enqueue([queued('fine', 3), { ...queued('gone', 4), casePath: 'cases/gone.yaml' }]), /Unavailable reviewer/);
  assert.equal(store.get('fine'), undefined);
  store.setAutoReviewModels(['claude-opus-5-5']);
  store.finish({ ...store.claim('T1')!, status: 'failed' });
  store.finish({ ...store.claim('T2')!, status: 'error' });
  assert.deepEqual(queuedModels(store, 'old-pair'), ['fable queued', 'gpt-6-astra queued']);
  assert.deepEqual(queuedModels(store, 'old-global'), ['claude-opus-5-5 queued'], 'global read at finish, as before');

  const raw = new DatabaseSync(file);
  raw.exec(`update auto_review set models = '["fable","gone-model"]'`);
  raw.close();
  assert.deepEqual(store.autoReviewModels(), ['fable', 'gone-model']);
  assert.throws(() => store.enqueue([queued('inherits', 5)]), /Unavailable reviewer/);
  store.enqueue([{ ...queued('eval', 6), casePath: 'cases/eval/e.yaml' }]);
  assert.equal(store.get('eval')?.requiredReviewModels, undefined);
});

test('enqueue freezes the case or else the global reviewers: OFF stays off, inherit follows the global, later changes reach only new runs', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const three = ['claude-opus-5-5', 'fable', 'gpt-6-astra'];
  store.setDefaults(undefined, ['fable']);
  store.setPolicies(['cases/all.yaml'], { reviews: three });
  store.setPolicies(['cases/off.yaml'], { reviews: [] });
  store.enqueue([queued('inherit', 1), queued('all', 2), queued('off', 3)]);
  store.setDefaults(undefined, ['gpt-6-astra']);
  store.setPolicies(['cases/all.yaml', 'cases/off.yaml'], { reviews: null });
  for (const id of ['inherit', 'all', 'off']) store.finish({ ...store.claim(id)!, status: 'failed' });
  assert.deepEqual(queuedModels(store, 'inherit'), ['fable queued']);
  assert.deepEqual(queuedModels(store, 'all'), three.map((model) => model + ' queued'));
  assert.deepEqual(queuedModels(store, 'off'), []);
  assert.deepEqual(store.get('off')?.requiredReviewModels, []);
  store.enqueue([{ ...queued('all-again', 4), casePath: 'cases/all.yaml' }]);
  assert.deepEqual(store.get('all-again')?.requiredReviewModels, ['gpt-6-astra']);
});

test('setDefaults and setPolicies save everything or nothing, null inherits and an absent key keeps the case value', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setDefaults('luna', ['fable']);
  assert.throws(() => store.setDefaults('other', ['fable', 'fable']), /auto review/);
  assert.throws(() => store.setDefaults('two words', ['gpt-6-astra']), /run model/);
  assert.deepEqual([store.defaultModel(), store.autoReviewModels()], ['luna', ['fable']]);
  const pair = ['fable', 'gpt-6-astra'];
  store.setPolicies(['cases/a.yaml', 'cases/b.yaml'], { runModel: 'm1', reviews: pair });
  const bad: [string[], Parameters<Store['setPolicies']>[1]][] = [
    [['cases/a.yaml', 'cases/eval/x.yaml'], { reviews: [] }],
    [['cases/a.yaml', 'other/x.yaml'], { runModel: null }],
    [['cases/a.yaml'], { reviews: ['fable', 'gone-model'] }],
    [['cases/a.yaml'], { reviews: ['fable', 'fable'] }],
    [['cases/a.yaml'], { runModel: '', reviews: [] }],
  ];
  for (const [paths, update] of bad) assert.throws(() => store.setPolicies(paths, update), /case policy/, JSON.stringify([paths, update]));
  assert.deepEqual(store.caseModels(), new Map([['cases/a.yaml', 'm1'], ['cases/b.yaml', 'm1']]));
  store.setPolicies(['cases/a.yaml'], { runModel: null });
  store.setPolicies(['cases/b.yaml'], { reviews: [] });
  assert.deepEqual(store.caseModels(), new Map([['cases/b.yaml', 'm1']]));
  assert.deepEqual(store.caseReviews(), new Map([['cases/a.yaml', pair], ['cases/b.yaml', []]]));
  store.setPolicies(['cases/a.yaml', 'cases/b.yaml'], { runModel: null, reviews: null });
  assert.deepEqual([store.caseModels().size, store.caseReviews().size], [0, 0]);
  store.setDefaults(undefined, []);
  assert.deepEqual([store.defaultModel(), store.autoReviewModels()], [undefined, []]);
});

test('a case run model is required at enqueue and finish changes neither the model nor the reviewers', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setPolicies(['cases/a.yaml'], { runModel: 'm1', reviews: ['fable'] });
  assert.throws(() => store.enqueue([queued('ok', 1), { ...queued('a', 2), model: 'm2' }]), /requires model m1/);
  assert.equal(store.get('ok'), undefined);
  store.enqueue([{ ...queued('a', 2), model: 'm1' }]);
  store.finish({ ...store.claim('T')!, status: 'failed', model: 'm2', requiredReviewModels: [] });
  assert.deepEqual([store.get('a')?.model, store.get('a')?.requiredReviewModels], ['m1', ['fable']]);
  assert.deepEqual(queuedModels(store, 'a'), ['fable queued']);
});

test('enqueue requires the case model, else the global one any connection saved, for browser runs only, all or nothing', t => {
  const file = tempFile(t);
  const server = openStore(file);
  const runner = openStore(file);
  t.after(() => { server.close(); runner.close(); });
  const evalRun = { ...queued('eval', 5), casePath: 'cases/eval/e.yaml', model: 'claude-haiku-5-5' };
  server.setDefaults('g1', []);
  server.setPolicies(['cases/own.yaml'], { runModel: 'm1' });
  assert.throws(() => runner.enqueue([{ ...queued('ok', 1), model: 'g1' }, { ...queued('plain', 2), model: 'm1' }]), /requires model g1/);
  assert.throws(() => runner.enqueue([{ ...queued('own', 3), model: 'g1' }]), /requires model m1/, 'the case model overrides the global one');
  assert.throws(() => runner.enqueue([queued('none', 4)]), /requires model g1/);
  assert.equal(runner.list().length, 0);
  runner.enqueue([{ ...queued('plain', 2), model: 'g1' }, { ...queued('own', 3), model: 'm1' }, evalRun]);
  server.setDefaults('g2', []);
  assert.throws(() => runner.enqueue([{ ...queued('stale', 6), model: 'g1' }]), /requires model g2/);
  server.setDefaults(undefined, []);
  runner.enqueue([{ ...queued('free', 7), model: 'any' }]);
  assert.deepEqual(runner.list().map((run) => run.id), ['free', 'eval', 'own', 'plain']);
});

test('the store reads and writes scenario history on its own connection', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([queued('a', 1)]);
  store.addCorrection('cases/a.yaml', 'a'.repeat(64), 'QA', 'Butonul s-a mutat.');
  assert.deepEqual(store.scenario('cases/a.yaml').runs.map((run) => [run.id, run.archived]), [['a', false]]);
  assert.deepEqual(store.scenarioSummaries().get('cases/a.yaml')?.latest?.body, 'Butonul s-a mutat.');
});

test('a global reviewer frozen at enqueue is retried once after an error, a passed run never', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setDefaults(undefined, ['fable']);
  store.finish({ ...start(store, queued('failed', 1)), status: 'failed' });
  store.finish({ ...start(store, queued('passed', 2)), status: 'passed' });
  assert.equal(store.requestReviews(['passed'], ['fable']), 1);
  for (let review; (review = store.claimReview());) store.finishReview(review.id, 'error', 'model timeout');
  assert.deepEqual(store.reviews(['failed']).get('failed')?.map((review) => review.status), ['error', 'error']);
  assert.deepEqual(store.reviews(['passed']).get('passed')?.map((review) => review.status), ['error']);
});

test('a failure validates only with an answer from every required model, the same in reviewState and the review filter', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const state = (id: string) => {
    const run = store.get(id)!;
    const required = ['failed', 'error'].includes(run.status) ? run.requiredReviewModels : undefined;
    const js = reviewState(store.reviews([id]).get(id) ?? [], required);
    assert.ok(store.listRuns({ review: js }).runs.some((other) => other.id === id), `${id} listed as ${js}`);
    return js;
  };
  const answer = (model: string, status: 'confirmed' | 'error') => {
    const review = store.claimReview()!;
    assert.equal(review.model, model);
    store.finishReview(review.id, status, 'răspuns', status === 'error' ? undefined : trace);
  };
  store.setDefaults(undefined, ['fable', 'gpt-6-astra']);
  store.finish({ ...start(store, queued('a', 1)), status: 'failed' });
  assert.equal(state('a'), 'pending');
  answer('fable', 'confirmed');
  answer('gpt-6-astra', 'error');
  assert.equal(state('a'), 'pending', 'the required retry');
  answer('gpt-6-astra', 'error');
  assert.equal(state('a'), 'attention');
  assert.equal(store.requestReviews(['a'], ['claude-opus-5-5']), 1);
  assert.equal(state('a'), 'pending');
  answer('claude-opus-5-5', 'confirmed');
  assert.equal(state('a'), 'attention', 'another model does not stand in for a required one');

  store.importRun({ ...queued('imported', 2), status: 'error', requiredReviewModels: ['fable', 'gpt-6-astra'] });
  assert.equal(store.requestReviews(['imported'], ['fable']), 1);
  answer('fable', 'confirmed');
  assert.equal(state('imported'), 'attention', 'gpt-6-astra never answered');
  assert.equal(store.requestReviews(['imported'], ['gpt-6-astra']), 1);
  answer('gpt-6-astra', 'confirmed');
  assert.equal(state('imported'), 'validated');

  store.finish({ ...start(store, queued('passed', 3)), status: 'passed' });
  assert.equal(store.requestReviews(['passed'], ['fable']), 1);
  answer('fable', 'confirmed');
  assert.equal(state('passed'), 'validated', 'a pass has no required reviewers');
});

const recording = (id: string, target: string, casePath = 'cases/new-case.yaml'): Run => ({
  id, casePath, title: id, status: 'running', queuedAt: at(1), startedAt: at(1), target, recording: true, verifyDb: true,
});

test('a recording holds its target against claim, and a claimed, blocked or pinned target refuses a recording', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([queued('auto', 1)]);
  store.beginRecording(recording('rec', 'T1'));
  assert.equal(store.claim('T1'), undefined);
  assert.equal(store.claim('T2')?.id, 'auto');
  assert.throws(() => store.beginRecording(recording('on-claimed', 'T2')), /UNIQUE constraint failed/);
  store.enqueue([queued('pinned', 2, 'T3')]);
  assert.throws(() => store.beginRecording(recording('on-pinned', 'T3')), /queued run/);
  store.interrupt();
  assert.equal(store.get('rec')?.blocked, true);
  assert.throws(() => store.beginRecording(recording('on-blocked', 'T1')), /UNIQUE constraint failed/);
  assert.deepEqual(store.list().map((run) => run.id), ['pinned', 'rec', 'auto']);
});

test('beginRecording refuses a bad field, path or repeated id and writes nothing', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.importRun({ ...queued('taken', 1), status: 'passed' });
  const { startedAt: _started, ...unstarted } = recording('x', 'T1');
  const bad: [string, Run][] = [
    ['queued', { ...recording('x', 'T1'), status: 'queued' }],
    ['not recording', { ...recording('x', 'T1'), recording: false }],
    ['no db check', { ...recording('x', 'T1'), verifyDb: false }],
    ['no target', { ...recording('x', 'T1'), target: undefined }],
    ['empty target', recording('x', '')],
    ['not started', unstarted],
    ['bad start', { ...recording('x', 'T1'), startedAt: 'soon' }],
    ['hash', { ...recording('x', 'T1'), hash: 'a'.repeat(64) }],
    ['model', { ...recording('x', 'T1'), model: 'luna' }],
    ['mode', { ...recording('x', 'T1'), mode: 'full', chain: { smallModel: 'sub/gpt-5.6-luna', playwright: true } }],
    ['continuation', { ...recording('x', 'T1'), continuedFrom: 'taken' }],
    ['taken id', recording('taken', 'T1')],
    ...['cases/eval/x.yaml', 'cases/sub/x.yaml', 'cases/X.yaml', 'cases/-x.yaml', 'cases/x.yml', 'other/x.yaml',
      'cases/x.yaml\n', `cases/${'a'.repeat(101)}.yaml`].map((path): [string, Run] => [path, recording('x', 'T1', path)]),
  ];
  for (const [why, run] of bad) assert.throws(() => store.beginRecording(run), /recording (x|taken): /, why);
  assert.deepEqual(store.list().map((run) => run.id), ['taken']);
  store.beginRecording(recording('longest', 'T1', `cases/${'a'.repeat(100)}.yaml`));
  assert.equal(store.get('longest')?.status, 'running');
});

test('a recording freezes reviewers like enqueue, finish keeps its hash and steps, a failure is reviewed and stays after a new attempt', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setDefaults('luna', ['fable']);
  store.setPolicies(['cases/own.yaml'], { reviews: THREE });
  const failed = recording('rec-1', 'T1');
  store.beginRecording(failed);
  store.setDefaults('luna', ['gpt-6-astra']);
  assert.deepEqual(store.get('rec-1'), { ...failed, requiredReviewModels: ['fable'] });
  store.finish({ ...failed, status: 'failed', error: 'closed the browser' });
  assert.deepEqual(queuedModels(store, 'rec-1'), ['fable queued']);

  const steps = [{ name: 'Deschide Contacts', status: 'passed' }];
  const passed = recording('rec-2', 'T1');
  store.beginRecording(passed);
  store.finish({ ...passed, status: 'passed', hash: 'b'.repeat(64), steps, endedAt: at(3) });
  assert.deepEqual(store.get('rec-2'), { ...passed, status: 'passed', hash: 'b'.repeat(64), steps, endedAt: at(3),
    requiredReviewModels: ['gpt-6-astra'] });
  assert.deepEqual(queuedModels(store, 'rec-2'), []);
  assert.deepEqual([store.get('rec-1')?.status, store.get('rec-1')?.error], ['failed', 'closed the browser']);

  store.beginRecording(recording('own', 'T2', 'cases/own.yaml'));
  assert.deepEqual(store.get('own')?.requiredReviewModels, THREE);
});

const ASTRA = 'sub/gpt-6-astra';
const OPUS = 'claude-opus-5-5';
const LUNA = 'sub/gpt-5.6-luna';
const GLM = 'sub/glm-5.3-flash';
const HASH = 'c'.repeat(64);
const SCENARIO = 'cases/s.yaml';

test('modelStage names the two classes, Opus 5.5 and the older large models included', () => {
  for (const id of [OPUS, ASTRA, 'sub/gpt-6.1-sol', 'sub/gpt-5.6-sol', 'sub/gpt-5.6-terra', 'sub/gpt-5.5']) assert.equal(modelStage(id), 'large', id);
  for (const id of [LUNA, GLM]) assert.equal(modelStage(id), 'small', id);
  for (const id of ['sub/gpt-5.4', 'claude-haiku-5-5', 'gpt-6-astra', '']) assert.equal(modelStage(id), undefined, id);
});

test('stageModel large keeps an offered large preference, else takes only Opus 5.5, never another large model', () => {
  const offered = [GLM, 'sub/gpt-5.5', LUNA, OPUS, 'sub/gpt-5.6-sol', ASTRA];
  const noOpus = offered.filter((id) => id !== OPUS);
  assert.equal(stageModel('large', offered), OPUS, 'Opus, though Astra and others are offered');
  assert.equal(stageModel('large', noOpus), '', 'no fallback on Astra or another large model');
  assert.equal(stageModel('large', offered, 'sub/gpt-5.5'), 'sub/gpt-5.5');
  assert.equal(stageModel('large', noOpus, ASTRA), ASTRA, 'an explicit large preference needs no Opus');
  assert.equal(stageModel('large', offered, LUNA), OPUS, 'a small preference does not change the large choice');
  assert.equal(stageModel('large', noOpus, GLM), '', 'nor does it fill in for a missing Opus');
  assert.equal(stageModel('large', offered, 'sub/gpt-6.1-sol'), '', 'a saved large model not offered, though Opus is');
  assert.equal(stageModel('large', noOpus, 'sub/gpt-6.1-sol'), '');
  assert.equal(stageModel('large', [OPUS, 'claude-haiku-5-5'], 'claude-haiku-5-5'), OPUS, 'a preference of no class');
});

test('stageModel small picks the preferred one of the class, else the first available', () => {
  const offered = [GLM, 'sub/gpt-5.5', LUNA, OPUS, 'sub/gpt-5.6-sol', ASTRA];
  assert.equal(stageModel('small', offered, OPUS), LUNA, 'a large preference');
  assert.equal(stageModel('small', offered), LUNA);
  assert.equal(stageModel('small', offered, GLM), GLM);
  assert.equal(stageModel('small', [LUNA, OPUS], GLM), '', 'a saved small model not offered, though Luna is');
  assert.equal(stageModel('small', [ASTRA]), '');
  assert.equal(stageModel('large', ['claude-haiku-5-5', 'sub/gpt-5.4'], 'claude-haiku-5-5'), '');
});

test('nextStage runs large first, then small for small, Playwright and a complete case', () => {
  assert.equal(nextStage({ next: 'large' }), 'large');
  for (const next of ['small', 'playwright', 'complete'] as const) assert.equal(nextStage({ next }), 'small', next);
});

// Runs given oldest first; scenarioState reads them newest first, like store.list().
const ran = (id: string, minute: number, fields: Partial<Run>): Run => ({
  id, casePath: SCENARIO, title: id, status: 'passed', queuedAt: at(minute), startedAt: at(minute), endedAt: at(minute + 1), hash: HASH, ...fields,
});
const large = (id: string, minute: number, fields: Partial<Run> = {}) => ran(id, minute, { stage: 'large', model: ASTRA, actualModel: ASTRA, ...fields });
const small = (id: string, minute: number, fields: Partial<Run> = {}) => ran(id, minute, { stage: 'small', model: LUNA, actualModel: LUNA, ...fields });
const replay = (id: string, minute: number, fields: Partial<Run> = {}) => ran(id, minute, { engine: 'playwright', verifyDb: true, ...fields });
const stateOf = (runs: Run[], playwright?: boolean) => scenarioState({ path: SCENARIO, hash: HASH, playwright }, [...runs].reverse());
const nextOf = (runs: Run[], playwright = true) => stateOf(runs, playwright).next;

test('scenarioState confirms large, then small, then Playwright, each started after the one before ended', () => {
  assert.deepEqual(stateOf([], true), { complete: false, next: 'large' });
  const chain = [large('l', 1), small('s', 3), replay('p', 5)];
  const state = stateOf(chain, true);
  assert.deepEqual([state.large?.id, state.small?.id, state.playwright?.id, state.complete, state.next], ['l', 's', 'p', true, 'complete']);
  assert.equal(nextOf(chain.slice(0, 2)), 'playwright');
  assert.equal(nextOf(chain.slice(0, 2), false), 'complete', 'a visual case ends with the small model');
  assert.equal(stateOf(chain.slice(0, 2), false).complete, true);
  assert.equal(nextOf(chain.slice(0, 1)), 'small');
  assert.equal(nextOf([small('s', 3)]), 'large', 'small without large');
  assert.equal(nextOf([large('l', 1), replay('p', 5)]), 'small', 'Playwright without small');
});

test('scenarioState counts only an explicit stage run on its own model class, with the same actual model, and Playwright without a model', () => {
  const notLarge: [string, Run][] = [
    ['old run', ran('l', 1, { model: ASTRA, actualModel: ASTRA })],
    ['no model', large('l', 1, { model: undefined, actualModel: undefined })],
    ['no actual model', large('l', 1, { actualModel: undefined })],
    ['other actual model', large('l', 1, { actualModel: 'sub/gpt-5.5' })],
    ['small model', large('l', 1, { model: LUNA, actualModel: LUNA })],
    ['unknown model', large('l', 1, { model: 'm1', actualModel: 'm1' })],
    ['failed', large('l', 1, { status: 'failed' })],
    ['with an engine', large('l', 1, { engine: 'playwright' })],
    ['other version', large('l', 1, { hash: 'd'.repeat(64) })],
    ['other case', large('l', 1, { casePath: 'cases/other.yaml' })],
    ['recording', large('l', 1, { recording: true })],
  ];
  for (const [why, run] of notLarge) assert.equal(nextOf([run]), 'large', why);
  for (const model of [OPUS, ASTRA]) assert.equal(nextOf([large('l', 1, { model, actualModel: model })]), 'small', model);
  assert.equal(nextOf([large('l', 1, { model: OPUS, actualModel: ASTRA })]), 'large', 'Opus asked, Astra proved');
  assert.equal(nextOf([large('l', 1), small('s', 3, { model: ASTRA, actualModel: ASTRA })]), 'small', 'small stage on a large model');
  for (const fields of [{ model: LUNA }, { verifyDb: false }, { verifyDb: undefined }, { stage: 'small' as const }, { status: 'error' as const }]) {
    assert.equal(nextOf([large('l', 1), small('s', 3), replay('p', 5, fields)]), 'playwright', JSON.stringify(fields));
  }
});

test('scenarioState refuses interleaved runs and lets the newest result of a stage, failed or queued, cancel what follows', () => {
  assert.equal(nextOf([large('l', 1, { endedAt: at(5) }), small('s', 3)]), 'small', 'small started before large ended');
  assert.equal(nextOf([large('l', 1), small('s', 3, { endedAt: at(9) }), replay('p', 5)]), 'playwright', 'Playwright started before small ended');
  assert.equal(nextOf([large('l', 1, { endedAt: undefined }), small('s', 3)]), 'small', 'large without an end');
  const chain = [large('l', 1), small('s', 3), replay('p', 5)];
  assert.equal(nextOf([...chain, large('l2', 7, { status: 'failed' })]), 'large');
  assert.equal(nextOf([...chain, large('l2', 7, { status: 'queued', startedAt: undefined, endedAt: undefined })]), 'large');
  assert.equal(nextOf([...chain, large('l2', 7)]), 'small', 'a newer large ended after small started');
  assert.equal(nextOf([...chain, small('s2', 7, { status: 'queued', startedAt: undefined, endedAt: undefined })]), 'small');
  assert.equal(nextOf([...chain, small('s2', 7, { status: 'failed' })]), 'small');
  assert.equal(nextOf([...chain, small('s2', 7)]), 'playwright', 'a newer small ended after Playwright started');
  assert.equal(nextOf([...chain, replay('p2', 7, { status: 'failed' })]), 'playwright');
  assert.equal(nextOf([large('l', 1), small('s', 3, { status: 'failed' }), small('s2', 5)]), 'playwright', 'a later pass replaces a failure');
  const state = stateOf([...chain, large('l2', 7, { status: 'failed' })], true);
  assert.deepEqual([state.large?.id, state.small?.id, state.playwright?.id], ['l2', 's', 'p'], 'the newest run of each stage');
});

const stagedRun = (id: string, minute: number, stage: 'large' | 'small', model: string, fields: Partial<Run> = {}): Run =>
  ({ ...queued(id, minute), casePath: SCENARIO, hash: HASH, stage, model, ...fields });
const replayRun = (id: string, minute: number, fields: Partial<Run> = {}): Run =>
  ({ ...queued(id, minute), casePath: SCENARIO, hash: HASH, engine: 'playwright', verifyDb: true, ...fields });
// Claims the run on its own target and passes it on the model it asked for, ended now so the next stage starts after it.
const pass = (store: Store, run: Run, fields: Partial<Run> = {}) => {
  const claimed = start(store, run)!;
  store.finish({ ...claimed, status: 'passed', actualModel: claimed.model, endedAt: new Date().toISOString(), ...fields });
};
const nextIn = (store: Store, playwright = true) => scenarioState({ path: SCENARIO, hash: HASH, playwright }, store.list()).next;

test('enqueue follows the stages on the history: large first, then small, then Playwright, never back to large', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setDefaults(undefined, ['fable']);
  assert.throws(() => store.enqueue([stagedRun('s0', 1, 'small', LUNA)]), /run s0: the case needs stage large/);
  assert.throws(() => store.enqueue([replayRun('p0', 1)]), /run p0: stage large comes before Playwright/);
  store.enqueue([stagedRun('l1', 1, 'large', ASTRA)]);
  store.enqueue([stagedRun('l2', 2, 'large', ASTRA)]);
  assert.throws(() => store.enqueue([stagedRun('s1', 3, 'small', LUNA)]), /needs stage large/, 'a queued large is not a confirmation');
  pass(store, store.get('l1')!);
  assert.equal(nextIn(store), 'large', 'the newer large still waits');
  pass(store, store.get('l2')!);
  assert.equal(nextIn(store), 'small');
  assert.throws(() => store.enqueue([stagedRun('l3', 4, 'large', ASTRA)]), /needs stage small/, 'no downgrade to large');
  assert.throws(() => store.enqueue([replayRun('p1', 4)]), /stage small comes before Playwright/);
  pass(store, stagedRun('s1', 4, 'small', LUNA), { status: 'failed' });
  assert.equal(nextIn(store), 'small');
  pass(store, stagedRun('s2', 5, 'small', GLM));
  assert.deepEqual([nextIn(store), nextIn(store, false)], ['playwright', 'complete']);
  assert.throws(() => store.enqueue([stagedRun('l3', 6, 'large', ASTRA)]), /needs stage small/);
  pass(store, replayRun('p1', 6));
  assert.equal(nextIn(store), 'complete');
  assert.deepEqual(['l1', 's2', 'p1'].map((id) => store.get(id)?.requiredReviewModels), [['fable'], ['fable'], ['fable']]);
  store.enqueue([replayRun('p2', 7)]);
  store.enqueue([stagedRun('s3', 8, 'small', LUNA)]);
  assert.equal(nextIn(store), 'small', 'a queued small cancels Playwright');
  assert.throws(() => store.enqueue([replayRun('p3', 9)]), /stage small comes before Playwright/);
  assert.throws(() => store.enqueue([stagedRun('l3', 9, 'large', ASTRA)]), /needs stage small/);
  assert.equal(scenarioState({ path: SCENARIO, hash: 'd'.repeat(64), playwright: true }, store.list()).next, 'large', 'a new version starts over');
  assert.throws(() => store.enqueue([stagedRun('v2', 9, 'small', LUNA, { hash: 'd'.repeat(64) })]), /needs stage large/);
});

test('enqueue reads interleaved and unconfirmed runs from the history the same way scenarioState does', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.importRun(large('l', 1, { endedAt: at(5) }));
  store.importRun(small('s', 3));
  assert.throws(() => store.enqueue([replayRun('p', 10)]), /stage small comes before Playwright/);
  store.enqueue([stagedRun('s2', 10, 'small', LUNA)]);
  const other = openStore(':memory:');
  t.after(() => other.close());
  other.importRun(large('l', 1, { actualModel: 'sub/gpt-5.5' }));
  assert.throws(() => other.enqueue([stagedRun('s', 10, 'small', LUNA)]), /needs stage large/, 'large ran on another model');
});

test('a staged run takes the saved model of its class only, and any model of the other class', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setDefaults(ASTRA, []);
  assert.throws(() => store.enqueue([stagedRun('l', 1, 'large', 'sub/gpt-5.5')]), /run l: case requires model sub\/gpt-6-astra/);
  assert.throws(() => store.enqueue([stagedRun('l', 1, 'large', LUNA)]), /run l: stage large needs a large model/);
  assert.throws(() => store.enqueue([{ ...queued('old', 1), model: 'sub/gpt-5.5' }]), /requires model sub\/gpt-6-astra/, 'old runs keep the old rule');
  pass(store, stagedRun('l', 1, 'large', ASTRA));
  store.enqueue([stagedRun('s', 2, 'small', GLM)]);
  store.setPolicies([SCENARIO], { runModel: LUNA });
  assert.throws(() => store.enqueue([stagedRun('s2', 3, 'small', GLM)]), /case requires model sub\/gpt-5\.6-luna/);
  assert.throws(() => store.enqueue([stagedRun('s2', 3, 'small', 'sub/gpt-5.4')]), /stage small needs a small model/);
  store.enqueue([stagedRun('s2', 3, 'small', LUNA)]);
  store.setPolicies([SCENARIO], { runModel: 'm1' });
  store.enqueue([stagedRun('s3', 4, 'small', GLM)]);
  assert.deepEqual(['s', 's2', 's3'].map((id) => store.get(id)?.model), [GLM, LUNA, GLM]);
});

test('enqueue refuses a staged or Playwright run with a bad field and writes none of the batch', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const bad: [string, Run][] = [
    ['no hash', stagedRun('x', 2, 'large', ASTRA, { hash: undefined })],
    ['short hash', stagedRun('x', 2, 'large', ASTRA, { hash: 'c'.repeat(63) })],
    ['upper hash', stagedRun('x', 2, 'large', ASTRA, { hash: 'C'.repeat(64) })],
    ['e2e path', stagedRun('x', 2, 'large', ASTRA, { casePath: 'cases/e2e/s.yaml' })],
    ['eval path', stagedRun('x', 2, 'large', ASTRA, { casePath: 'cases/eval/s.yaml' })],
    ['recording', stagedRun('x', 2, 'large', ASTRA, { recording: true })],
    ['no model', stagedRun('x', 2, 'large', ASTRA, { model: undefined })],
    ['unknown stage', stagedRun('x', 2, 'medium' as never, ASTRA)],
    ['unknown engine', stagedRun('x', 2, 'large', ASTRA, { engine: 'cypress' as never })],
    ['replay with a model', replayRun('x', 2, { model: LUNA })],
    ['replay with a stage', replayRun('x', 2, { stage: 'small' })],
    ['replay without db checks', replayRun('x', 2, { verifyDb: false })],
    ['replay with db checks unset', replayRun('x', 2, { verifyDb: undefined })],
    ['replay recording', replayRun('x', 2, { recording: true })],
  ];
  for (const [why, run] of bad) assert.throws(() => store.enqueue([stagedRun('ok', 1, 'large', ASTRA), run]), /run x: /, why);
  assert.deepEqual(store.list(), []);
});

test('finish takes engine, stage and hash from the frozen row, and an old run stays without a stage', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const forged = { stage: 'small', engine: 'playwright', hash: 'e'.repeat(64), model: LUNA } as const;
  pass(store, stagedRun('l', 1, 'large', ASTRA), { ...forged, actualModel: ASTRA });
  assert.deepEqual([store.get('l')?.stage, store.get('l')?.engine, store.get('l')?.hash, store.get('l')?.model], ['large', undefined, HASH, ASTRA]);
  pass(store, { ...queued('old', 2), hash: HASH, casePath: SCENARIO }, forged);
  assert.deepEqual([store.get('old')?.stage, store.get('old')?.engine, store.get('old')?.hash], [undefined, undefined, HASH]);
  assert.equal(nextIn(store), 'small');
});

// A full launch: stage large on Astra, then the chain's small model, then Playwright when the case has a plan.
const full = (id: string, minute: number, playwright = true, fields: Partial<Run> = {}): Run =>
  stagedRun(id, minute, 'large', ASTRA, { mode: 'full', chain: { smallModel: LUNA, playwright }, verifyDb: true, batchId: 'batch-' + id, ...fields });
const childrenOf = (store: Store, id: string) => store.list().filter((run) => run.continuedFrom === id);
// Claims the next run on target and passes it on the model it asked for, like pass for a run already queued.
const passQueued = (store: Store, target: string, fields: Partial<Run> = {}) => {
  const claimed = store.claim(target)!;
  store.finish({ ...claimed, status: 'passed', actualModel: claimed.model, endedAt: new Date().toISOString(), ...fields });
  return claimed;
};

test('a passed full run queues one clean child: small after large, then Playwright, then nothing', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(30)) });
  store.setDefaults(undefined, ['fable']);
  pass(store, full('f', 1));
  const [small, ...more] = childrenOf(store, 'f');
  assert.deepEqual(more, []);
  assert.match(small.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(small, {
    id: small.id, casePath: SCENARIO, title: 'f', status: 'queued', queuedAt: at(30), batchId: 'batch-f', target: 'f', hash: HASH,
    requiredReviewModels: ['fable'], verifyDb: true, mode: 'full', chain: { smallModel: LUNA, playwright: true },
    continuedFrom: 'f', parentId: 'f', stage: 'small', model: LUNA,
  });
  assert.equal(passQueued(store, 'f').id, small.id);
  const [replay] = childrenOf(store, small.id);
  assert.match(replay.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(replay, {
    id: replay.id, casePath: SCENARIO, title: 'f', status: 'queued', queuedAt: at(30), batchId: 'batch-f', target: 'f', hash: HASH,
    requiredReviewModels: ['fable'], verifyDb: true, mode: 'full', chain: { smallModel: LUNA, playwright: true },
    continuedFrom: small.id, parentId: small.id, engine: 'playwright',
  });
  assert.equal(passQueued(store, 'f').id, replay.id);
  assert.deepEqual(childrenOf(store, replay.id), []);
  assert.deepEqual(store.batch('batch-f').map((run) => [run.id, run.status]), [['f', 'passed'], [small.id, 'passed'], [replay.id, 'passed']]);
  assert.equal(nextIn(store), 'complete');
});

test('a visual full run stops after small and queues no Playwright', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  pass(store, full('v', 1, false));
  const small = passQueued(store, 'v');
  assert.deepEqual([small.stage, small.model, small.chain], ['small', LUNA, { smallModel: LUNA, playwright: false }]);
  assert.deepEqual(childrenOf(store, small.id), []);
  assert.equal(store.list().length, 2);
  assert.equal(nextIn(store, false), 'complete');
});

test('a full run continues only after a passed, unblocked step on its own proved model', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const outcomes: [string, Partial<Run>][] = [
    ['failed', { status: 'failed' }],
    ['error', { status: 'error' }],
    ['interrupted', { status: 'interrupted' }],
    ['no proof', { actualModel: undefined }],
    ['another proved model', { actualModel: OPUS }],
    ['blocked', { blocked: true }],
  ];
  outcomes.forEach(([why, fields], index) => {
    pass(store, full('x' + index, index + 1), fields);
    assert.deepEqual(childrenOf(store, 'x' + index), [], why);
  });
  pass(store, stagedRun('large-only', 10, 'large', ASTRA, { mode: 'large' }));
  assert.deepEqual(childrenOf(store, 'large-only'), [], 'mode large runs one stage');
  for (const [why, fields] of [['small failed', { status: 'failed' }], ['small unproven', { actualModel: undefined }]] as const) {
    pass(store, full(why, 11));
    const small = passQueued(store, why, fields);
    assert.deepEqual(childrenOf(store, small.id), [], why);
  }
});

test('a full run keeps its case to itself, a repeated finish queues no second child, and the same id keeps its first copy', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([full('f', 1)]);
  store.enqueue([full('f', 1)]);
  assert.equal(store.list().length, 1);
  const overlap = /case cases\/s\.yaml has an active run/;
  assert.throws(() => store.enqueue([full('f2', 2)]), overlap, 'a second full run');
  assert.throws(() => store.enqueue([stagedRun('l', 2, 'large', ASTRA)]), overlap, 'a staged run beside a full one');
  assert.throws(() => store.enqueue([queued('ok', 2), { ...queued('plain', 2), casePath: SCENARIO }]), overlap, 'a plain run beside a full one');
  assert.equal(store.get('ok'), undefined);
  const run = store.claim('T')!;
  store.finish({ ...run, status: 'passed', actualModel: ASTRA, endedAt: new Date().toISOString() });
  store.finish({ ...run, status: 'passed', actualModel: ASTRA, endedAt: new Date().toISOString() });
  assert.equal(childrenOf(store, 'f').length, 1);
  assert.throws(() => store.enqueue([full('f2', 3)]), overlap, 'the queued child holds the case');
  passQueued(store, 'T', { status: 'failed' });
  store.enqueue([stagedRun('l', 4, 'large', ASTRA, { mode: 'large' })]);
  assert.throws(() => store.enqueue([full('f3', 5)]), overlap, 'a full run beside an active one');
  assert.throws(() => store.enqueue([queued('ok', 5), full('f3', 5), stagedRun('l2', 5, 'large', ASTRA)]), overlap, 'one batch');
  assert.deepEqual([store.get('ok'), store.get('f3')], [undefined, undefined]);
  store.enqueue([stagedRun('l2', 6, 'large', ASTRA, { mode: 'large' })]);
  assert.equal(store.get('l2')?.status, 'queued', 'runs without full still share a case');
});

test('a full run continues across a reopen and stops on a restart', t => {
  const file = tempFile(t);
  const server = openStore(file);
  server.setDefaults(undefined, []);
  server.enqueue([full('f', 1)]);
  const run = server.claim('T')!;
  server.close();
  const runner = openStore(file);
  runner.finish({ ...run, status: 'passed', actualModel: ASTRA, endedAt: new Date().toISOString() });
  runner.close();
  const next = openStore(file);
  t.after(() => next.close());
  const [small] = childrenOf(next, 'f');
  assert.deepEqual([small.mode, small.chain, small.requiredReviewModels, small.target, small.model],
    ['full', { smallModel: LUNA, playwright: true }, [], 'T', LUNA]);
  const claimed = next.claim('T')!;
  next.interrupt();
  next.finish({ ...claimed, status: 'passed', actualModel: LUNA, endedAt: new Date().toISOString() });
  assert.equal(next.get(small.id)?.status, 'interrupted');
  assert.deepEqual(childrenOf(next, small.id), []);
});

test('finish keeps mode, chain, continuation, batch, hash and frozen reviewers, [] included, from the queued row', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setPolicies([SCENARIO], { reviews: [] });
  const forged: Partial<Run> = { mode: 'small', chain: { smallModel: GLM, playwright: false }, continuedFrom: 'forged', batchId: 'forged',
    hash: 'e'.repeat(64), requiredReviewModels: ['fable'] };
  pass(store, full('f', 1), forged);
  const stored = store.get('f')!;
  assert.deepEqual([stored.mode, stored.chain, stored.continuedFrom, stored.batchId, stored.hash, stored.requiredReviewModels],
    ['full', { smallModel: LUNA, playwright: true }, undefined, 'batch-f', HASH, []]);
  const [small] = childrenOf(store, 'f');
  assert.deepEqual([small.model, small.chain, small.requiredReviewModels], [LUNA, { smallModel: LUNA, playwright: true }, []]);
  const other = 'cases/t.yaml';
  pass(store, stagedRun('plain', 2, 'large', ASTRA, { casePath: other }), { mode: 'full', chain: { smallModel: LUNA, playwright: true } });
  assert.deepEqual([store.get('plain')?.mode, store.get('plain')?.chain], [undefined, undefined]);
  assert.equal(store.list().filter((run) => run.casePath === other).length, 1, 'a forged mode starts no chain');
});

test('mode large and full repeat stage large after it passed, mode small waits for large on the current version', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  assert.throws(() => store.enqueue([stagedRun('s0', 1, 'small', LUNA, { mode: 'small' })]), /run s0: the case needs stage large/);
  pass(store, stagedRun('l1', 1, 'large', ASTRA, { mode: 'large' }));
  pass(store, stagedRun('l2', 2, 'large', ASTRA, { mode: 'large' }));
  assert.throws(() => store.enqueue([stagedRun('l3', 3, 'large', ASTRA)]), /needs stage small/, 'without a mode, no downgrade as before');
  pass(store, stagedRun('s1', 3, 'small', LUNA, { mode: 'small' }));
  pass(store, stagedRun('s2', 4, 'small', GLM, { mode: 'small' }));
  assert.equal(nextIn(store), 'playwright');
  pass(store, replayRun('p', 5));
  assert.equal(nextIn(store), 'complete');
  // A clock that moves, so the repeated large ends strictly after small started.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  pass(store, stagedRun('l3', 6, 'large', ASTRA, { mode: 'large' }));
  assert.equal(nextIn(store), 'small', 'a repeated large starts small over');
  const v2 = 'd'.repeat(64);
  assert.throws(() => store.enqueue([stagedRun('v', 7, 'small', LUNA, { mode: 'small', hash: v2 })]), /run v: the case needs stage large/);
  store.enqueue([full('f', 8, true, { hash: v2 })]);
  assert.equal(store.get('f')?.mode, 'full');
});

test('enqueue checks mode, chain and continuation and writes none of the batch', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setPolicies([SCENARIO], { runModel: GLM });
  const chain = { smallModel: GLM, playwright: true };
  const bad: [string, Run, RegExp][] = [
    ['continuation on a plain run', { ...queued('x', 2), continuedFrom: 'f' }, /continuedFrom/],
    ['continuation on a full run', full('x', 2, true, { chain, continuedFrom: 'f' }), /continuedFrom/],
    ['unknown mode', stagedRun('x', 2, 'large', ASTRA, { mode: 'medium' as never }), /unknown mode medium/],
    ['mode without a stage', { ...queued('x', 2), casePath: SCENARIO, hash: HASH, mode: 'large' }, /unknown stage/],
    ['chain without full', stagedRun('x', 2, 'large', ASTRA, { mode: 'large', chain }), /only a full run has a chain/],
    ['chain without a mode', stagedRun('x', 2, 'large', ASTRA, { chain }), /only a full run has a chain/],
    ['full without chain', full('x', 2, true, { chain: undefined }), /chain/],
    ['full with a large small model', full('x', 2, true, { chain: { smallModel: ASTRA, playwright: true } }), /chain/],
    ['full with an unknown small model', full('x', 2, true, { chain: { smallModel: 'm1', playwright: true } }), /chain/],
    ['full with Playwright unset', full('x', 2, true, { chain: { smallModel: GLM } as never }), /chain/],
    ['full off the saved small model', full('x', 2, true), /case requires model sub\/glm-5\.3-flash/],
    ['full without db checks', full('x', 2, true, { chain, verifyDb: false }), /checks the database/],
    ['full with db checks unset', full('x', 2, true, { chain, verifyDb: undefined }), /checks the database/],
    ['full on stage small', full('x', 2, true, { chain, stage: 'small', model: GLM }), /mode full runs stage large/],
    ['mode large on stage small', stagedRun('x', 2, 'small', GLM, { mode: 'large' }), /mode large runs stage large/],
    ['mode small on stage large', stagedRun('x', 2, 'large', ASTRA, { mode: 'small' }), /mode small runs stage small/],
    ['replay with a mode', replayRun('x', 2, { mode: 'full' }), /Playwright takes no stage/],
    ['replay with a chain', replayRun('x', 2, { chain }), /Playwright takes no stage/],
  ];
  for (const [why, run, reason] of bad) {
    assert.throws(() => store.enqueue([queued('ok', 1), run]), (error: Error) => error.message.startsWith('run x: ') && reason.test(error.message), why);
  }
  assert.deepEqual(store.list(), []);
  store.enqueue([full('x', 2, true, { chain })]);
  assert.deepEqual(store.get('x')?.chain, chain);
});
