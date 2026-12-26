// Console HTTP contract, in memory: POST /runs and its refusals, rerun, POST /cases/group, report links, screenshots,
// the state lock.
// No listening server, browser or model.
//   pnpm exec tsx --test console/http.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import { automationResponse, automationToken, correctionToken } from './automation-api.ts';
import { ARCHIVE } from './categories.ts';
import { ConsoleState, consoleRoutes, openState, reportLink, reportRoutes, runId } from './http.ts';
import { playwrightSpec } from './playwright-plan.ts';
import { scheduler } from './scheduler.ts';
import { openStore, scenarioState, type Run, type Store } from './store.ts';
import { TEST_URL } from './views.ts';

const HOST = '127.0.0.1:7417';
const REPORT_HOST = '127.0.0.2:7417';
const csrf = 'c'.repeat(64);

type Catalog = ReturnType<ConsoleState['Service']['cases']>;
const setup = (t: TestContext, targets = ['T1', 'T2'], fake = (store: Store): Store => store, cases: Catalog = [
  { path: 'cases/a.yaml', title: 'A', tags: [], hash: 'hash-a' },
  { path: 'cases/b.yaml', title: 'B', tags: [], hash: 'hash-b' },
  { path: 'cases/broken.yaml', title: 'Broken', tags: [], hash: 'hash-x', error: 'bad yaml' },
], models = ['model-1', 'model-2']) => {
  const dir = mkdtempSync(join(tmpdir(), 'console-http-'));
  // A file, so a test can open it again and see what was written.
  const store = openStore(join(dir, 'history.sqlite'));
  const state = ConsoleState.of({
    store: fake(store),
    dir,
    port: 7417,
    version: '0.1.0',
    csrf,
    key: randomBytes(32),
    // The layout of main.ts: console runs under the state dir, `pnpm test` reports under midscene_run/report.
    roots: [join(dir, 'runs'), join(dir, 'midscene_run', 'report')],
    cases: () => cases,
    models,
    targets,
  });
  const provided = Layer.succeed(ConsoleState, state);
  const pages = HttpRouter.toWebHandler(consoleRoutes.pipe(Layer.provideMerge(provided)), { disableLogger: true });
  const reports = HttpRouter.toWebHandler(reportRoutes.pipe(Layer.provideMerge(provided)), { disableLogger: true });
  t.after(async () => {
    await pages.dispose();
    await reports.dispose();
    store.close();
    rmSync(dir, { recursive: true });
  });

  const send = (path: string, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string | undefined> }) => {
    const headers = Object.entries({ host: HOST, ...init.headers }).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return pages.handler(new Request(`http://${HOST}${path}`, { ...init, headers }));
  };
  const get = (path: string, headers: Record<string, string | undefined> = {}) => send(path, { headers });
  const post = (path: string, fields: string[][], headers: Record<string, string | undefined> = {}) =>
    send(path, {
      method: 'POST',
      headers: { origin: `http://${HOST}`, 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  const report = (url: string, host = REPORT_HOST) => reports.handler(new Request(url, { headers: { host } }));
  return { dir, store, cases, state, get, post, report };
};

type Fields = Record<string, string | string[]>;
const form = (fields: Fields = {}) =>
  Object.entries({ csrf, requestId: randomUUID(), casePath: 'cases/a.yaml', model: 'model-1', target: '', ...fields }).flatMap(([name, value]) =>
    [value].flat().map((one) => [name, one]),
  );
const without = (name: string) => form().filter(([field]) => field !== name);

const finished = (id: string, report: string): Run => ({
  id,
  casePath: 'cases/a.yaml',
  title: 'A',
  status: 'passed',
  queuedAt: new Date().toISOString(),
  report,
});

test('POST /runs queues one run per case under ids from requestId and case; a resent form queues nothing new', async (t) => {
  const { store, post } = setup(t);
  const requestId = randomUUID();
  const fields = form({ requestId, casePath: ['cases/a.yaml', 'cases/b.yaml', 'cases/a.yaml'], target: 'T2' });

  const first = await post('/runs', fields);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get('location'), '/runs');
  assert.equal((await post('/runs', fields)).status, 303);

  assert.equal(store.list().length, 2);
  const run = store.get(runId(requestId, 'cases/a.yaml'));
  assert.match(run?.id ?? '', /^[0-9a-f]{32}$/);
  assert.match(run?.queuedAt ?? '', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  assert.deepEqual({ ...run, queuedAt: undefined }, {
    id: runId(requestId, 'cases/a.yaml'),
    casePath: 'cases/a.yaml',
    title: 'A',
    status: 'queued',
    queuedAt: undefined,
    model: 'model-1',
    target: 'T2',
    hash: 'hash-a',
    batchId: requestId,
    requiredReviewModels: [],
    verifyDb: true,
  });

  const single = await post('/runs', form({ requestId: randomUUID(), casePath: 'cases/b.yaml' }));
  assert.equal(single.status, 303);
  const id = single.headers.get('location')?.replace('/runs/', '') ?? '';
  assert.equal(store.get(id)?.target, undefined, "target '' is Auto");
});

test('POST /runs/unblock releases only the selected target after restart, even from a filtered history', async t => {
  const target = 'https://app-test.example.test';
  const { get, post, store } = setup(t, [target, 'T2']);
  store.enqueue(['a', 'b', 'next'].map(id => ({ ...finished(id, ''), status: 'queued' })));
  store.claim(target);
  store.claim('T2');
  store.interrupt();
  const path = '/runs/unblock';
  const fields = [['csrf', csrf], ['target', target], ['runId', 'a']];
  for (const url of ['/', '/dashboard', '/runs?status=passed']) {
    const body = await (await get(url)).text();
    assert.match(body, /<form class="callout warn queue" method="post" action="\/runs\/unblock">/);
    assert.ok(body.includes('name="csrf" value="' + csrf + '"'));
    assert.ok(body.includes('name="target" value="' + target + '"'));
    assert.match(body, /name="runId" value="a"/);
    assert.match(body, /Ținta .*app-test.* e blocată de .*o rulare întreruptă/);
    assert.equal(body.match(/Deblochează coada/g)?.length, 2);
  }
  assert.equal((await post(path, fields.slice(1))).status, 403);
  assert.equal((await post(path, fields, { origin: 'https://other.example' })).status, 403);
  assert.equal((await post(path, [['csrf', csrf]])).status, 400);
  assert.equal((await post(path, [['csrf', csrf], ['target', 'unknown']])).status, 400);
  assert.equal((await post(path, [...fields, ['target', 'T2']])).status, 400);
  assert.equal(store.claim(target), undefined);
  const response = await post(path, fields);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/runs');
  assert.equal(store.get('a')?.status, 'interrupted');
  assert.equal(store.get('b')?.blocked, true);
  assert.equal(store.claim(target)?.id, 'next');
  assert.equal((await (await get('/runs')).text()).match(/Deblochează coada/g)?.length, 1);
  store.interrupt();
  await post(path, fields);
  assert.equal(store.get('next')?.blocked, true, 'a stale form cannot release a later block');
});

test('POST /runs refuses foreign requests and invalid forms, and queues nothing', async (t) => {
  const { store, post } = setup(t);
  const refusals: [string, number, Promise<Response>][] = [
    ['foreign Host', 403, post('/runs', form(), { host: 'evil.example:7417' })],
    ['localhost Host', 403, post('/runs', form(), { host: 'localhost:7417' })],
    ['foreign Origin', 403, post('/runs', form(), { origin: 'http://evil.example' })],
    ['opaque Origin', 403, post('/runs', form(), { origin: 'null' })],
    ['no Origin', 403, post('/runs', form(), { origin: undefined })],
    ['wrong csrf', 403, post('/runs', form({ csrf: 'd'.repeat(64) }))],
    ['no csrf', 403, post('/runs', without('csrf'))],
    ['two csrf', 403, post('/runs', form({ csrf: [csrf, csrf] }))],
    ['not a form', 415, post('/runs', form(), { 'content-type': 'text/plain' })],
    ['body over the limit', 413, post('/runs', form(), { 'content-length': String(256 * 1024 + 1) })],
    ['bad requestId', 400, post('/runs', form({ requestId: '../../x' }))],
    ['unknown model', 400, post('/runs', form({ model: 'gpt-free' }))],
    ['two models', 400, post('/runs', form({ model: ['model-1', 'model-2'] }))],
    ['unknown target', 400, post('/runs', form({ target: 'T9' }))],
    ['no target field', 400, post('/runs', without('target'))],
    ['unknown case', 400, post('/runs', form({ casePath: '../secrets.yaml' }))],
    ['case that does not parse', 400, post('/runs', form({ casePath: 'cases/broken.yaml' }))],
    ['no case', 400, post('/runs', without('casePath'))],
    ['parent that does not exist', 404, post('/runs', form({ parentId: 'nope' }))],
  ];
  for (const [name, status, response] of refusals) assert.equal((await response).status, status, name);
  assert.deepEqual(store.list(), []);
});

test('a requestId sent again after the case model changed is refused, not answered with the first run', async (t) => {
  const { store, post } = setup(t);
  const fields = form({ model: 'auto' });
  assert.equal((await post('/runs', fields)).status, 303);
  store.setDefaults('model-2', []);
  assert.equal((await post('/runs', fields)).status, 409);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].model, 'model-1');
});

test('a requestId sent again with another lot or parent is refused before any of it is queued', async (t) => {
  const { store, post } = setup(t);
  const grown = randomUUID();
  assert.equal((await post('/runs', form({ requestId: grown }))).status, 303);
  assert.equal((await post('/runs', form({ requestId: grown, casePath: ['cases/a.yaml', 'cases/b.yaml'] }))).status, 409, 'more cases');
  const shrunk = randomUUID();
  assert.equal((await post('/runs', form({ requestId: shrunk, casePath: ['cases/a.yaml', 'cases/b.yaml'] }))).status, 303);
  assert.equal((await post('/runs', form({ requestId: shrunk }))).status, 409, 'fewer cases');
  assert.equal(store.list().length, 3, 'case b of the grown lot was not queued');

  const [first, second] = ['p1', 'p2'];
  for (const id of [first, second]) store.importRun(finished(id, ''));
  const rerun = randomUUID();
  assert.equal((await post(`/runs/${first}/rerun`, form({ requestId: rerun }))).status, 303);
  assert.equal((await post(`/runs/${second}/rerun`, form({ requestId: rerun }))).status, 409, 'another parent');
  assert.equal(store.get(runId(rerun, 'cases/a.yaml'))?.parentId, first);
  assert.equal(store.list().length, 6);
});

test('a resent Auto form stays idempotent after the scheduler gave its run a target', async (t) => {
  const { store, post } = setup(t);
  const fields = form();
  assert.equal((await post('/runs', fields)).status, 303);
  assert.equal(store.claim('T1')?.target, 'T1');
  assert.equal((await post('/runs', fields)).status, 303);
  assert.equal(store.list().length, 1);
});

test('with no target the console refuses every POST, Auto included, and queues nothing', async (t) => {
  const { store, post } = setup(t, []);
  store.importRun(finished('done', ''));
  assert.equal((await post('/runs', form())).status, 409, 'Auto');
  assert.equal((await post('/runs/done/rerun', form())).status, 409, 'rerun');
  assert.equal((await post('/runs', form({ csrf: 'd'.repeat(64) }))).status, 403, 'csrf comes first');
  assert.deepEqual(store.list().map((run) => run.id), ['done']);
});

test('rerun queues the case of its run, with the case hash of now and the run as parent', async (t) => {
  const { store, cases, post } = setup(t);
  const parentId = (await post('/runs', form())).headers.get('location')?.replace('/runs/', '') ?? '';
  cases[0].hash = 'hash-a-edited';

  const rerun = await post(`/runs/${parentId}/rerun`, form({ parentId }));
  assert.equal(rerun.status, 303);
  const run = store.get(rerun.headers.get('location')?.replace('/runs/', '') ?? '');
  assert.equal(run?.parentId, parentId);
  assert.equal(run?.hash, 'hash-a-edited');
  assert.equal(run?.casePath, 'cases/a.yaml');

  assert.equal((await post(`/runs/${parentId}/rerun`, form({ casePath: 'cases/b.yaml' }))).status, 400, 'another case');
  assert.equal((await post(`/runs/${parentId}/rerun`, form({ parentId: 'other' }))).status, 400, 'another parent');
  assert.equal((await post('/runs/missing/rerun', form())).status, 404, 'unknown run');
  assert.equal(store.list().length, 2);
});

test('verifyDb: exactly true or false once, true when absent, inherited by a rerun from its parent, never on an evaluation', async t => {
  const { cases, post, state, store } = setup(t);
  const queued = async (fields: string[][], path = '/runs') => {
    const response = await post(path, fields);
    assert.equal(response.status, 303);
    return store.get(response.headers.get('location')!.replace('/runs/', ''))!;
  };
  assert.equal((await queued(form({ verifyDb: 'true' }))).verifyDb, true, 'explicit true');
  const off = await queued(form({ verifyDb: 'false' }));
  assert.equal(off.verifyDb, false, 'explicit false');
  assert.equal((await queued(form())).verifyDb, true, 'absent is true');

  const invalid: [string, string | string[]][] = [['TRUE', 'TRUE'], ['1', '1'], ['empty', ''], ['twice', ['true', 'true']], ['both', ['true', 'false']]];
  for (const [name, value] of invalid) {
    assert.equal((await post('/runs', form({ verifyDb: value }))).status, 400, name);
  }
  assert.equal(store.list().length, 3, 'a refused verifyDb queues nothing');

  assert.equal((await queued(form(), `/runs/${off.id}/rerun`)).verifyDb, false, 'rerun inherits false');
  assert.equal((await queued(form({ parentId: off.id }))).verifyDb, false, 'parentId on /runs inherits too');
  assert.equal((await queued(form({ verifyDb: 'true' }), `/runs/${off.id}/rerun`)).verifyDb, true, 'explicit beats the parent');
  store.importRun(finished('legacy', ''));
  assert.equal((await queued(form(), '/runs/legacy/rerun')).verifyDb, true, 'a parent from before verifyDb is true');

  cases.push({ path: 'cases/eval/q.yaml', title: 'Q', tags: [], hash: 'hash-q' });
  state.models.push('claude-haiku-5-5');
  assert.equal('verifyDb' in (await queued(form({ model: 'auto', casePath: 'cases/eval/q.yaml', verifyDb: 'false' }))), false, 'evaluation');
});

test('a requestId sent again with another verifyDb is refused; a run stored without it counts as true', async t => {
  const { store, post } = setup(t);
  const requestId = randomUUID();
  assert.equal((await post('/runs', form({ requestId, verifyDb: 'false' }))).status, 303);
  assert.equal((await post('/runs', form({ requestId, verifyDb: 'false' }))).status, 303, 'same mode resent');
  assert.equal((await post('/runs', form({ requestId }))).status, 409, 'absent means true');
  assert.equal((await post('/runs', form({ requestId, verifyDb: 'true' }))).status, 409, 'explicit true');

  const legacy = randomUUID();
  store.enqueue([{ id: runId(legacy, 'cases/a.yaml'), casePath: 'cases/a.yaml', title: 'A', status: 'queued',
    queuedAt: new Date().toISOString(), model: 'model-1', hash: 'hash-a', batchId: legacy }]);
  assert.equal((await post('/runs', form({ requestId: legacy, verifyDb: 'true' }))).status, 303, 'legacy is true');
  assert.equal((await post('/runs', form({ requestId: legacy, verifyDb: 'false' }))).status, 409, 'legacy is not false');
  assert.equal(store.list().length, 2);
  assert.equal(store.get(runId(requestId, 'cases/a.yaml'))?.verifyDb, false);
});

test('Run and Re-run posted for one URL run serially on the real scheduler: the second waits, then starts on its own', async (t) => {
  const url = 'https://app-test.example.test';
  const { dir, store, post } = setup(t, [url]);
  store.importRun({ ...finished('done', ''), model: 'model-1' });

  const posted = [await post('/runs', form({ target: url })), await post('/runs/done/rerun', form({ target: url }))];
  assert.deepEqual(posted.map((response) => response.status), [303, 303]);
  const [first, second] = posted.map((response) => response.headers.get('location')?.replace('/runs/', '') ?? '');
  const stored = (id: string) => {
    const { status, model, target, parentId } = store.get(id) ?? {};
    return { status, model, target, parentId };
  };
  assert.deepEqual(stored(first), { status: 'queued', model: 'model-1', target: url, parentId: undefined });
  assert.deepEqual(stored(second), { status: 'queued', model: 'model-1', target: url, parentId: 'done' });

  // The first run waits for the test, or for the abort when the fiber stops early; the second passes at once.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const firstRunning = new Promise<void>((resolve) => (started = resolve));
  let ended!: () => void;
  const bothEnded = new Promise<void>((resolve) => (ended = resolve));
  const calls: string[] = [];
  let active = 0;
  let mostActive = 0;
  const execute = async (run: Run, _dir: string, signal: AbortSignal): Promise<Run> => {
    calls.push(run.id);
    mostActive = Math.max(mostActive, ++active);
    if (calls.length === 1) {
      signal.addEventListener('abort', release);
      started();
      await held;
    }
    active--;
    return { ...run, status: 'passed', endedAt: new Date().toISOString(), durationMs: 1 };
  };
  const finishes: string[] = [];
  const watched: Store = {
    ...store,
    finish: (run) => {
      store.finish(run);
      if (finishes.push(run.id) === 2) ended();
    },
  };

  const fiber = Effect.runFork(scheduler(watched, dir, { targets: [url], execute }, join(dir, 'midscene_run'), 5));
  try {
    await firstRunning;
    assert.equal(stored(first).status, 'running');
    assert.equal(stored(second).status, 'queued', 'the URL is busy');

    release();
    await bothEnded;
    assert.deepEqual(calls, [first, second]);
    assert.equal(mostActive, 1, 'never two runs at once');
    assert.deepEqual([stored(first), stored(second)].map((run) => run.status), ['passed', 'passed']);
    assert.ok((store.get(second)?.startedAt ?? '') >= (store.get(first)?.endedAt ?? 'z'), 'the second started after the first ended');
  } finally {
    // Before setup's t.after closes the store.
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
});

const groupForm = (fields: Fields = {}) =>
  Object.entries({ csrf, casePath: 'cases/a.yaml', zone: 'Vânzări', ...fields }).flatMap(([name, value]) => [value].flat().map((one) => [name, one]));

test('triage persists, changes only the active KPI and zones, and restores from either page', async t => {
  const { dir, get, post, store, cases } = setup(t);
  cases[0].tags = ['zona:Retrase'];
  store.importRun({ ...finished('bad', ''), status: 'failed' });
  store.importRun({ ...finished('ok', ''), casePath: cases[1].path });
  const hide = [['csrf', csrf], ['casePath', cases[0].path], ['status', 'useless']];
  const restore = [['csrf', csrf], ['casePath', cases[0].path], ['status', 'active']];
  const page = async (path: string) => (await get(path)).text();
  assert.match(await page('/'), /Pass rate<\/span><strong>50%/);
  const target = '/cases/triage';
  for (const fields of [hide.slice(0, 2), [...hide, ['casePath', cases[1].path]], [...hide, ['runId', 'ok']],
    [...hide, ['status', 'active']], [['csrf', csrf], ['casePath', '../a'], ['status', 'useless']]]) {
    assert.equal((await post(target, fields)).status, 400);
  }
  assert.equal((await post(target, hide.slice(1))).status, 403);
  assert.equal((await post(target, hide, { origin: 'https://other.invalid' })).status, 403);
  assert.equal(store.useless().size, 0);
  const res = await post(target, hide);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/cases');
  const reopened = openStore(join(dir, 'history.sqlite'));
  try { assert.deepEqual([...reopened.useless()], [cases[0].path]); } finally { reopened.close(); }
  const active = await page('/cases');
  assert.match(active, /TestPigeon v0\.1\.0/);
  assert.match(active, /href="\/cases\?useless=1"[^]*?Inutile<b class="">1<\/b>/);
  assert.doesNotMatch(active, /value="cases\/a.yaml"/);
  const hidden = await page('/cases?useless=1');
  assert.match(hidden, /form="triage" name="casePath" value="cases\/a.yaml">Restaurează/);
  assert.doesNotMatch(hidden, /value="cases\/b.yaml"/);
  const dashboard = await page('/');
  assert.match(dashboard, /Pass rate<\/span><strong>100%/);
  assert.doesNotMatch(dashboard, /zone=Retrase/);
  assert.match(await page('/runs'), /href="\/runs\/bad"/);
  assert.match(await page('/runs/bad'), /Restaurează/);
  assert.equal((await post(target, restore)).headers.get('location'), '/cases?useless=1');
  assert.match(await page('/'), /zone=Retrase/);
  for (const fields of [hide, restore]) {
    assert.equal((await post(target, [...fields, ['runId', 'bad']])).headers.get('location'), '/runs/bad');
  }
  assert.equal(store.useless().size, 0);
  assert.equal(store.list().length, 2);
});

test('direct forms on each page post the original target and the case model of now and redirect to distinct children', async t => {
  const { get, post, store } = setup(t);
  store.importRun({ ...finished('original', ''), model: 'model-1', target: 'T2' });
  store.setPolicies(['cases/a.yaml'], { runModel: 'model-2' });
  const pages = await Promise.all(['/cases', '/runs', '/runs/original'].map(async path => (await get(path)).text()));
  for (const page of pages) {
    const direct = /<form method="post" action="(\/runs\/original\/rerun)" class="direct">([^]*?)<\/form>/.exec(page)!;
    const fields = [...direct[2].matchAll(/name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]);
    const response = await post(direct[1], fields);
    assert.equal(response.status, 303);
    const child = store.get(response.headers.get('location')!.slice('/runs/'.length))!;
    assert.equal(child.parentId, 'original');
    assert.equal(child.model, 'model-2');
    assert.equal(child.target, 'T2');
    assert.equal(child.status, 'queued');
  }
  assert.equal(store.reruns('original').length, 3);
});

test('run detail joins v3 result files, recorder images and AI tasks, masking secrets and escaping untrusted text', async t => {
  const { get, state, store } = setup(t);
  store.importRun({ ...finished('real', ''), midsceneId: 'm1', status: 'failed' });
  const root = join(state.roots[0], 'real/test-results/m1');
  const dir = join(root, 'records');
  mkdirSync(join(dir, 'screenshots'), { recursive: true });
  const file = 'f'.repeat(64) + '.png';
  writeFileSync(join(dir, 'screenshots', file), 'png');
  const json = (path: string, value: unknown) => writeFileSync(join(root, path), JSON.stringify(value));
  json('summary.json', { projects: [{ cases: [{ attempts: [{ resultFile: 'attempt.json' }] }] }] });
  json('attempt.json', { steps: [
    { node: 'gotoUrl', status: 'success', input: { url: 'https://test.invalid/?token=hiddenValue' } },
    { node: 'save', status: 'failed', durationMs: 42, input: { prompt: 'Salvează formularul' },
      report: { sources: [{ dumpPath: '/original/records/one.json' }] }, error: { message: 'x'.repeat(2200) + 'END_ERROR' } },
  ] });
  json('records/one.json', { executions: [{ name: 'Click', tasks: [{
    type: 'Action', subType: 'Tap', status: 'failed', param: { prompt: 'Buton <script>bad</script>', password: 'secretValue' },
    thought: 'Verific salvarea', output: { result: 'Refuzat' }, errorMessage: 'Nu am găsit butonul', timing: { cost: 37 },
    recorder: [{ screenshot: { storage: 'file', path: './screenshots/' + file, capturedAt: 123 } }],
  }] }] });
  const page = await (await get('/runs/real')).text();
  assert.match(page, /Salvează formularul/);
  assert.match(page, /Click · Tap/);
  assert.match(page, /Buton &#60;script&#62;bad/);
  assert.match(page, /Verific salvarea/);
  assert.match(page, /Refuzat/);
  assert.match(page, /37 ms/);
  assert.match(page, /END_ERROR/);
  assert.match(page, /Nu am găsit butonul/);
  assert.match(page, /data-shot="0" data-title="save"/);
  assert.match(page, /class="step-shots"><a [^>]+data-enlarge="0" data-title="save"/);
  assert.doesNotMatch(page, /secretValue|hiddenValue|<script>bad/);
});

test('POST /cases/group moves a lot of cases to a zone and group on disk, reset moves them back, and no run is queued', async (t) => {
  const { dir, store, cases, get, post } = setup(t);
  const moved = await post('/cases/group', groupForm({ casePath: ['cases/a.yaml', 'cases/broken.yaml', 'cases/a.yaml'], zone: '  Vânzări ', group: ' Facturi ' }));
  assert.equal(moved.status, 303);
  assert.equal(moved.headers.get('location'), '/cases');
  const reopened = openStore(join(dir, 'history.sqlite'));
  t.after(() => reopened.close());
  assert.deepEqual(reopened.groups(), new Map([
    ['cases/a.yaml', { zone: 'Vânzări', group: 'Facturi' }],
    ['cases/broken.yaml', { zone: 'Vânzări', group: 'Facturi' }],
  ]));

  const long = 'z'.repeat(64);
  assert.equal((await post('/cases/group', groupForm({ casePath: ['cases/a.yaml', 'cases/b.yaml'], zone: long }))).status, 303, 'no group field');
  assert.deepEqual(store.groups().get('cases/b.yaml'), { zone: long, group: '' });
  assert.equal((await post('/cases/group', groupForm({ casePath: 'cases/a.yaml', reset: '1', zone: [] }))).status, 303, 'reset needs no zone');
  assert.deepEqual(store.groups(), new Map([
    ['cases/broken.yaml', { zone: 'Vânzări', group: 'Facturi' }],
    ['cases/b.yaml', { zone: long, group: '' }],
  ]));

  assert.equal((await get('/cases')).status, 200);
  assert.ok(cases.every((entry) => !('placement' in entry)), 'the page leaves the catalog entries as they were');
  assert.deepEqual(store.list(), []);
});

test('POST /cases/group refuses foreign requests and invalid forms, and changes nothing', async (t) => {
  const { store, post } = setup(t);
  store.setGroups(['cases/b.yaml'], { zone: 'Admin', group: '' });
  const before = store.groups();
  const refusals: [string, number, Promise<Response>][] = [
    ['foreign Origin', 403, post('/cases/group', groupForm(), { origin: 'http://evil.example' })],
    ['foreign Host', 403, post('/cases/group', groupForm(), { host: 'evil.example:7417' })],
    ['wrong csrf', 403, post('/cases/group', groupForm({ csrf: 'd'.repeat(64) }))],
    ['two csrf', 403, post('/cases/group', groupForm({ csrf: [csrf, csrf] }))],
    ['not a form', 415, post('/cases/group', groupForm(), { 'content-type': 'text/plain' })],
    ['body over the limit', 413, post('/cases/group', groupForm(), { 'content-length': String(256 * 1024 + 1) })],
    ['no case', 400, post('/cases/group', groupForm({ casePath: [] }))],
    ['one unknown case in the lot', 400, post('/cases/group', groupForm({ casePath: ['cases/b.yaml', '../secrets.yaml'] }))],
    ['no zone', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', zone: [] }))],
    ['blank zone', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', zone: '   ' }))],
    ['zone over 64', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', zone: 'z'.repeat(65) }))],
    ['group over 64', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', group: 'g'.repeat(65) }))],
    ['control character in zone', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', zone: 'A\u0000B' }))],
    ['control character in group', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', group: 'A\nB' }))],
    ['two zones', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', zone: ['A', 'B'] }))],
    ['two groups', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', group: ['A', 'B'] }))],
    ['two resets', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', reset: ['1', '1'] }))],
    ['reset other than 1', 400, post('/cases/group', groupForm({ casePath: 'cases/b.yaml', reset: 'yes' }))],
  ];
  for (const [name, status, response] of refusals) assert.equal((await response).status, status, name);
  assert.deepEqual(store.groups(), before);
  assert.deepEqual(store.list(), []);
});

test('POST /cases/group reads a selection past the old 64 KiB form limit', async (t) => {
  const { store, post } = setup(t);
  // 4000 copies of one path, ~96 KB: about what a selection of 1000 cases with longer paths weighs.
  const big = groupForm({ casePath: Array<string>(4000).fill('cases/a.yaml') });
  assert.ok(new URLSearchParams(big).toString().length > 64 * 1024);
  assert.equal((await post('/cases/group', big)).status, 303);
  assert.deepEqual(store.groups(), new Map([['cases/a.yaml', { zone: 'Vânzări', group: '' }]]));
});

test('GET pages answer only on the console host, with a CSP, and render a missing run as 404', async (t) => {
  const { get } = setup(t);
  const page = await get('/cases');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  // no-referrer would make the browser send Origin: null on the HTML form POST, which the guard refuses
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  assert.ok((await page.text()).includes(csrf), 'the run form carries the token');
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/runs')).status, 200);
  assert.equal((await get('/runs/nope')).status, 404);

  const rebound = await get('/cases', { host: 'attacker.example:7417' });
  assert.equal(rebound.status, 403);
  assert.ok(!(await rebound.text()).includes(csrf));
  assert.equal((await get('/runs', { origin: 'http://evil.example' })).status, 403);
});

test('a report opens through a signed link on 127.0.0.2, as HTML that may reach no network', async (t) => {
  const { dir, store, state, get, report } = setup(t);
  mkdirSync(join(dir, 'runs', 'r1', 'report'), { recursive: true });
  const html = '<!doctype html><p>report</p>';
  writeFileSync(join(dir, 'runs', 'r1', 'report', 'r1.html'), html);
  store.importRun(finished('r1', join(dir, 'runs', 'r1', 'report', 'r1.html')));
  mkdirSync(join(dir, 'midscene_run', 'report'), { recursive: true });
  writeFileSync(join(dir, 'midscene_run', 'report', 'pilot.html'), html);
  store.importRun(finished('pilot', join(dir, 'midscene_run', 'report', 'pilot.html')));
  assert.equal((await get('/runs/pilot/report')).status, 303, 'a `pnpm test` report');

  const redirect = await get('/runs/r1/report');
  assert.equal(redirect.status, 303);
  const link = redirect.headers.get('location') ?? '';
  assert.match(link, /^http:\/\/127\.0\.0\.2:7417\/report\/r1\?expires=\d+&sig=[0-9a-f]{64}$/);

  const opened = await report(link);
  assert.equal(opened.status, 200);
  assert.equal(await opened.text(), html);
  assert.match(opened.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(opened.headers.get('content-security-policy') ?? '', /default-src 'none'.*connect-src data: blob:/);
  assert.equal(opened.headers.get('referrer-policy'), 'no-referrer', 'the signed link leaks through no Referer');

  assert.equal((await report(link, HOST)).status, 403, 'console host');
  assert.equal((await report(link.replace(/sig=../, 'sig=00'))).status, 403, 'forged signature');
  assert.equal((await report(link.replace('/report/r1?', '/report/r2?'))).status, 403, 'link of another run');
  assert.equal((await report(reportLink(state, 'r1', Date.now() - 120_000))).status, 403, 'expired');
});

test('reports behind a symlink, outside report/, outside the roots or not HTML are refused', async (t) => {
  const { dir, store, get } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'console-outside-'));
  t.after(() => rmSync(outside, { recursive: true }));
  const real = join(dir, 'runs', 'real');
  const html = [
    join(real, 'report', 'real.html'),
    join(real, 'data', 'page.html'),
    join(real, 'page.html'),
    join(real, 'test-results', 'report', 'deep.html'),
    join(dir, 'midscene_run', 'report', 'nested', 'x.html'),
    join(dir, 'report.html'),
    join(dir, 'report', 'x.html'),
    join(outside, 'report.html'),
  ];
  for (const path of html) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '<p>x</p>');
  }
  writeFileSync(join(real, 'report', 'data.json'), '{}');
  for (const name of ['link', 'escape', 'dirlink']) mkdirSync(join(dir, 'runs', name));
  symlinkSync(join(real, 'report', 'real.html'), join(dir, 'runs', 'link', 'report.html'));
  symlinkSync(join(real, 'report'), join(dir, 'runs', 'dirlink', 'report'));
  symlinkSync(real, join(dir, 'runs', 'linked'));
  mkdirSync(join(dir, 'runs', 'escape', 'report'));
  symlinkSync(join(outside, 'report.html'), join(dir, 'runs', 'escape', 'report', 'escape.html'));

  const reports: [string, string][] = [
    ['symlinked file', join(dir, 'runs', 'link', 'report.html')],
    ['symlinked report dir', join(dir, 'runs', 'dirlink', 'report', 'real.html')],
    ['symlinked run dir', join(dir, 'runs', 'linked', 'report', 'real.html')],
    ['symlink out of the root', join(dir, 'runs', 'escape', 'report', 'escape.html')],
    ['HTML a test wrote to data/', join(real, 'data', 'page.html')],
    ['HTML beside report/', join(real, 'page.html')],
    ['report/ deeper in the run', join(real, 'test-results', 'report', 'deep.html')],
    ['subdir of the pilot reports', join(dir, 'midscene_run', 'report', 'nested', 'x.html')],
    ['state dir outside runs/', join(dir, 'report.html')],
    ['report/ beside runs/', join(dir, 'report', 'x.html')],
    ['file outside the roots', join(outside, 'report.html')],
    ['dot-dot out of the root', `${join(dir, 'runs', 'real', 'report')}/../../../report.html`],
    ['not HTML', join(real, 'report', 'data.json')],
    ['missing file', join(real, 'report', 'gone.html')],
  ];
  for (const [name, path] of reports) {
    const id = `run-${reports.findIndex(([other]) => other === name)}`;
    store.importRun(finished(id, path));
    assert.equal((await get(`/runs/${id}/report`)).status, 404, name);
  }
});

test('a manual run lists its screenshots and serves each as an image on the console host', async (t) => {
  const { state, store, get } = setup(t);
  // A `pnpm test` run: its id is the Midscene run id, its records sit beside the pilot reports.
  const id = '20261216180000-50152b8e';
  const shots = join(dirname(state.roots[1]), 'test-results', id, 'records', 'screenshots');
  const file = `${'a'.repeat(64)}.jpeg`;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(shots, file), jpeg);
  store.importRun({ ...finished(id, ''), midsceneId: id });

  const page = await get(`/runs/${id}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /img-src 'self' data:;/);
  assert.ok((await page.text()).includes(file), 'the run page names the screenshot');

  const image = await get(`/runs/${id}/screenshots/${file}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
});

test('screenshots off the console host, of another run, outside screenshots/ or behind a symlink are refused', async (t) => {
  const { state, store, get } = setup(t);
  const results = join(dirname(state.roots[1]), 'test-results');
  const name = (char: string) => `${char.repeat(64)}.jpeg`;
  const [mine, theirs] = ['20261216180000-0000aaaa', '20261216180000-0000bbbb'];
  const own = join(results, mine, 'records', 'screenshots');
  const other = join(results, theirs, 'records', 'screenshots');
  for (const path of [own, other]) mkdirSync(path, { recursive: true });
  writeFileSync(join(own, name('a')), 'jpeg');
  writeFileSync(join(own, 'short.jpeg'), 'jpeg');
  writeFileSync(join(other, name('b')), 'jpeg');
  writeFileSync(join(results, mine, 'records', name('c')), 'jpeg');
  const outside = mkdtempSync(join(tmpdir(), 'console-outside-'));
  t.after(() => rmSync(outside, { recursive: true }));
  writeFileSync(join(outside, 'secret.jpeg'), 'secret');
  symlinkSync(join(outside, 'secret.jpeg'), join(own, name('d')));
  for (const id of [mine, theirs]) store.importRun({ ...finished(id, ''), midsceneId: id });

  const refusals: [string, number, string, Record<string, string>?][] = [
    ['foreign Host', 403, `/runs/${mine}/screenshots/${name('a')}`, { host: 'evil.example:7417' }],
    ['foreign Origin', 403, `/runs/${mine}/screenshots/${name('a')}`, { origin: 'http://evil.example' }],
    ['unknown run', 404, `/runs/nope/screenshots/${name('a')}`],
    ['missing file', 404, `/runs/${mine}/screenshots/${name('e')}`],
    ['screenshot of another run', 404, `/runs/${mine}/screenshots/${name('b')}`],
    ['name that is not 64 hex', 404, `/runs/${mine}/screenshots/short.jpeg`],
    ['file beside screenshots/', 404, `/runs/${mine}/screenshots/..%2F${name('c')}`],
    ['symlink out of the root', 404, `/runs/${mine}/screenshots/${name('d')}`],
  ];
  for (const [what, status, path, headers] of refusals) assert.equal((await get(path, headers)).status, status, what);
  assert.equal((await get(`/runs/${mine}/screenshots/${name('a')}`)).status, 200, 'its own screenshot opens');
});

test('openState keeps the state dir private and lets one coordinator hold it at a time', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'console-state-'));
  t.after(() => rmSync(parent, { recursive: true }));
  const dir = join(parent, 'midscene');
  const first = openState(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.throws(() => openState(dir), /another console coordinates/);
  first.close();
  openState(dir).close();
});

test('sidebar totals, links and detail follow the kind of test regardless of the assigned zone', async t => {
  const { get, post, cases, store } = setup(t);
  cases[1].path = 'cases/eval/chat/answer.yaml';
  cases[1].tags = ['zona:Chat'];
  cases[0].tags = ['zona:Formulare'];
  store.importRun(finished('browser', ''));
  store.setRunMedia('browser', { hasVideo: true, screenshotCount: 2 });
  store.importRun({ ...finished('answer', ''), casePath: cases[1].path, status: 'failed' });
  for (const path of ['/cases?kind=eval', '/runs?kind=eval', '/runs/answer?kind=browser']) {
    const body = await (await get(path)).text();
    for (const id of ['desktop-nav', 'mobile-nav']) {
      const nav = body.split(`id="${id}"`)[1].split('</nav>')[0];
      assert.match(nav, /href="\/cases\?kind=eval"[^>]*><svg.*<\/svg>Scenarii<b class="">1</);
      assert.match(nav, /href="\/runs\?kind=eval"[^>]*><svg.*<\/svg>Rulări<b class="">1</);
      assert.match(nav, /href="\/runs\?status=failed&#38;kind=eval"><svg.*<\/svg>Picate<b class="">1</);
      assert.match(nav, /Cu foto<b class="">0</);
      assert.match(nav, /data-category="Chat"/);
      assert.doesNotMatch(nav, /Formulare/);
    }
    if (path.includes('/answer')) assert.match(body, /class="crumb"><a href="\/runs\?kind=eval">/);
  }
  const nav = (await (await get('/runs/browser')).text()).split('id="desktop-nav"')[1].split('</nav>')[0];
  assert.match(nav, /Picate<b class="">0</);
  assert.match(nav, /Cu foto<b class="">1</);
  // The browser tree keeps its own links; only its Chat entry opens the evaluations tab, with their count.
  assert.doesNotMatch(nav, /data-category="Chat"/);
  assert.equal(nav.match(/kind=eval/g)?.length, 1);
  assert.match(nav, /href="\/cases\?kind=eval"[^>]*>(?:(?!<\/a>)[^])*Chat(?:(?!<\/a>)[^])*<b>1<\/b>/);
  const move = await post('/cases/group', groupForm({ casePath: cases[1].path, zone: 'Altele' }));
  assert.equal(move.headers.get('location'), '/cases?kind=eval');
  const triage = await post('/cases/triage', [['csrf', csrf], ['casePath', cases[1].path], ['status', 'useless']]);
  assert.equal(triage.headers.get('location'), '/cases?kind=eval');
});

test('an archived cases/e2e/ case leaves /cases and its counts, opens under ?zone=Arhivă, launches by hand and keeps its runs', async t => {
  const { get, post, cases, state, store } = setup(t);
  const port = 'cases/e2e/port.yaml';
  cases.push({ path: port, title: 'Port', tags: ['zona:E2E', 'grup:invoicing'], hash: 'hash-p' });
  state.models.push('claude-haiku-5-5');
  const page = async (path: string) => (await get(path)).text();
  const active = await page('/cases');
  assert.doesNotMatch(active, /value="cases\/e2e\/port.yaml"/);
  assert.match(active, /data-total="3"/);
  assert.match(active, /href="\/cases\?zone=Arhiv%C4%83"><span>Arhivă<\/span><b>1<\/b>/);
  const health = (await page('/')).split('Sănătate pe categorii')[1].split('</section>')[0];
  assert.doesNotMatch(health, /Arhiv/, 'the dashboard groups only active cases');

  const archive = await page('/cases?zone=Arhiv%C4%83');
  assert.match(archive, /form="batch" name="casePath" value="cases\/e2e\/port.yaml"/);
  assert.match(archive, /href="\/cases\?zone=Arhiv%C4%83&#38;group=Facturare"[^>]*><span>Facturare<\/span><b>1<\/b>/);
  const launched = await post('/runs', form({ model: 'auto', casePath: port }));
  assert.equal(launched.status, 303);
  const id = launched.headers.get('location')!.replace('/runs/', '');
  assert.equal(store.get(id)?.casePath, port);
  assert.ok((await page('/runs')).includes(`data-href="/runs/${id}"`), '/runs keeps the history of archived cases');

  assert.equal((await post('/cases/triage', [['csrf', csrf], ['casePath', port], ['status', 'useless']])).status, 303);
  assert.match(await page('/cases?useless=1'), /form="triage" name="casePath" value="cases\/e2e\/port.yaml">Restaurează/);
  assert.doesNotMatch(await page('/cases?zone=Arhiv%C4%83'), /value="cases\/e2e\/port.yaml"/);
});

test('sidebar follows the current page and a move immediately changes history and status counts', async t => {
  const { get, post, cases, store } = setup(t);
  cases[0].tags = ['zona:E2E', 'grup:crm'];
  cases[1].tags = ['zona:Evaluri', 'grup:crm'];
  cases[2].tags = ['settings'];
  store.importRun(finished('film', ''));
  store.importRun({ ...finished('picture', ''), status: 'failed' });
  store.importRun({ ...finished('chat', ''), casePath: cases[1].path, status: 'failed' });
  store.setRunMedia('film', { hasVideo: true, screenshotCount: 0 });
  store.setRunMedia('picture', { hasVideo: false, screenshotCount: 3 });
  const page = async (path: string) => (await get(path)).text();
  for (const path of ['/', '/dashboard', '/cases', '/runs']) {
    const body = await page(path);
    const nav = body.split('id="desktop-nav"')[1].split('</nav>')[0];
    assert.match(nav, /<h2>Categorii/);
    assert.match(nav, /href="\/runs\?video=1"><svg.*<\/svg>Cu video<b class="">1</);
    assert.match(nav, /href="\/runs\?photo=1"><svg.*<\/svg>Cu foto<b class="">1</);
    assert.doesNotMatch(nav, /🎬|📷/);
    assert.doesNotMatch(body, /\?media=1|Cu capturi|Doar cu capturi|Fără video|Fără foto|<select[^>]+name="(?:zone|group)"/);
    // Every page groups the catalog, not the runs: one case in E2E, on /runs too.
    assert.ok(nav.includes('href="/cases?zone=E2E"><span>E2E</span><b>1</b>'));
    assert.ok(nav.includes('href="/cases?zone=E2E&#38;group=CRM"'));
  }
  const filtered = await page('/runs?zone=E2E&group=CRM&video=1');
  assert.match(filtered, /<details data-category="E2E" open>/);
  assert.match(filtered, /href="\/cases\?zone=E2E&#38;group=CRM" aria-current="page"/);
  assert.match(filtered, /name="zone" value="E2E"/);
  assert.match(filtered, /name="group" value="CRM"/);
  assert.match(filtered, /<b>0<\/b> Picate/);
  assert.match(filtered, /data-href="\/runs\/film"/);
  assert.doesNotMatch(filtered, /data-href="\/runs\/(picture|chat)"|Ascunde evaluri/);
  const photos = await page('/runs?photo=1');
  assert.match(photos, /data-href="\/runs\/picture"/);
  assert.doesNotMatch(photos, /data-href="\/runs\/(film|chat)"/);
  const visual = await page('/runs?hideEvals=1');
  assert.doesNotMatch(visual, /Evaluri ascunse/);
  assert.match(visual, /<b>2<\/b> Picate/);
  assert.match(visual, /data-href="\/runs\/chat"/, 'a browser test in zone Evaluri is still a browser test');
  assert.equal((await post('/cases/group', groupForm({ zone: 'Setări', group: 'Profil' }))).status, 303);
  assert.match(await page('/runs?zone=E2E'), /Nicio rulare pentru filtrele alese/);
  const moved = await page('/runs?zone=Set%C4%83ri&group=Profil');
  assert.match(moved, /<b>2<\/b> Toate/);
  assert.match(moved, /<b>1<\/b> Picate/);
  assert.match(moved, /href="\/cases\?zone=Set%C4%83ri&#38;group=Profil" aria-current="page"/);
});

test('dashboard aliases, CSP hashes, lazy rerun fragment and filtered history', async (t) => {
  const { get, store } = setup(t);
  store.importRun(finished('done', ''));
  store.setRunMedia('done', { hasVideo: true, screenshotCount: 0 });
  for (const path of ['/', '/dashboard']) {
    const response = await get(path);
    const page = await response.text();
    const policy = response.headers.get('content-security-policy')!;
    assert.match(page, /<h1>Dashboard<\/h1>/);
    assert.match(page, /href="\/runs\/done#video"/);
    assert.match(policy, /media-src 'self'/);
    assert.doesNotMatch(policy, /unsafe-inline/);
    for (const [, , source] of page.matchAll(/<(style|script)>([^]*?)<\/\1>/g)) {
      assert.ok(policy.includes('sha256-' + createHash('sha256').update(source).digest('base64')));
    }
  }
  const list = await (await get('/runs?media=1')).text();
  assert.match(list, /data-rerun="\/runs\/done\/rerun"/);
  assert.doesNotMatch(list, /<dialog id="rerun-/);
  const fragment = await (await get('/runs/done/rerun')).text();
  assert.match(fragment, /^<dialog id="rerun-done"/);
  assert.ok(fragment.includes(csrf));
  assert.equal((await get('/runs/nope/rerun')).status, 404);
  assert.equal((await get('/runs/done/rerun', { origin: 'https://other.invalid' })).status, 403);
  assert.equal(store.list().length, 1);
});

test('guide uses the console identity and only offers completed local recordings', async t => {
  const { dir, get, store } = setup(t);
  const home = await (await get('/')).text();
  assert.match(home, /href="\/guide"/);
  assert.match(home, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,/);
  assert.match(home, /<svg class="logo"/);
  const empty = await get('/guide');
  assert.equal(empty.status, 200);
  assert.match(await empty.text(), /După primul verdict/);
  const folder = join(dir, 'runs', 'clip', 'video');
  const file = 'a'.repeat(32) + '.webm';
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), 'fixture');
  store.importRun({ ...finished('clip', ''), title: 'A < B' });
  store.setRunMedia('clip', { hasVideo: true, screenshotCount: 0 });
  assert.doesNotMatch(await (await get('/guide')).text(), /<video /);
  writeFileSync(join(folder, '.complete'), '');
  const page = await (await get('/guide')).text();
  assert.match(page, /1 din 1 cu verdict de succes/);
  assert.match(page, /A &#60; B/);
  assert.ok(page.includes('src="/runs/clip/videos/' + file + '"'));
  assert.ok(page.includes('download href="/runs/clip/videos/' + file + '"'));
  assert.ok(page.includes('download href="/runs/clip/videos/' + file.replace(/\.webm$/, '.mp4') + '"'));
});

test('WebM streaming: whole, multipart fallback, bounded, open, suffix and unsatisfiable ranges', async (t) => {
  const { dir, get, store } = setup(t);
  const name = 'page@' + '1'.repeat(32) + '.webm';
  const video = join(dir, 'runs', 'done', 'video');
  const url = '/runs/done/videos/' + name;
  mkdirSync(video, { recursive: true });
  writeFileSync(join(video, name), '0123456789');
  store.importRun(finished('done', ''));
  assert.equal((await get(url)).status, 404);
  writeFileSync(join(video, '.complete'), '');
  for (const range of [undefined, 'bytes=0-2,5-7']) {
    const res = await get(url, { range });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-length'), '10');
    assert.equal(res.headers.get('content-type'), 'video/webm');
    assert.equal(await res.text(), '0123456789');
  }
  for (const [range, content, slice] of [['2-4','234','2-4'],['8-','89','8-9'],['-3','789','7-9'],['5-99','56789','5-9'],['-15','0123456789','0-9']]) {
    const res = await get(url, { range: 'bytes=' + range });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), 'bytes ' + slice + '/10');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-length'), String(content.length));
    assert.equal(await res.text(), content);
  }
  for (const range of ['10-', '4-2', '-0', '-', 'abc']) {
    const res = await get(url, { range: 'bytes=' + range });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
  }
  assert.equal((await get(url, { host: REPORT_HOST })).status, 403);
  assert.equal((await get(url.replace('@', '%40'), { origin: 'https://other.invalid' })).status, 403);
  const encoded = await get(url.replace('@', '%40'));
  assert.equal(encoded.status, 200);
  assert.equal(await encoded.text(), '0123456789');
  // Corrupt WebM cannot be transcoded to MP4.
  assert.equal((await get(url.replace(/\.webm$/, '.mp4'))).status, 500);
});

test('MP4 video download: on-demand transcoding, caching, range streaming and refusals', async (t) => {
  const { dir, get, store } = setup(t);
  const base = 'page@' + '2'.repeat(32);
  const webmName = base + '.webm';
  const mp4Name = base + '.mp4';
  const video = join(dir, 'runs', 'done', 'video');
  const mp4Url = '/runs/done/videos/' + mp4Name;
  mkdirSync(video, { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=0.1',
    '-c:v', 'libvpx', '-an', join(video, webmName),
  ], { stdio: 'pipe' });
  store.importRun(finished('done', ''));
  assert.equal((await get(mp4Url)).status, 404);
  writeFileSync(join(video, '.complete'), '');

  const whole = await get(mp4Url);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'video/mp4');
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  const bytes = Buffer.from(await whole.arrayBuffer());
  assert.ok(bytes.length > 16);
  assert.equal(bytes.subarray(4, 8).toString('ascii'), 'ftyp');
  assert.equal(whole.headers.get('content-length'), String(bytes.length));

  const part = await get(mp4Url, { range: 'bytes=0-7' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.equal(part.headers.get('content-range'), `bytes 0-7/${bytes.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(0, 8));

  const badRange = await get(mp4Url, { range: `bytes=${bytes.length}-` });
  assert.equal(badRange.status, 416);
  assert.equal((await get(mp4Url, { host: REPORT_HOST })).status, 403);
  assert.equal((await get('/runs/done/videos/' + '3'.repeat(32) + '.mp4')).status, 404);
});

const archiveForm = (archiveKey: string | string[]) => [['csrf', csrf], ...[archiveKey].flat().map((key) => ['archiveKey', key])];

test('POST /runs/archive moves every finished run of both kinds out of the current history and deletes nothing', async t => {
  const { dir, state, store, get, post } = setup(t);
  // A run the console queued, ran and finished: its form, sent again after the archive, must still queue nothing.
  const sent = form();
  const posted = (await post('/runs', sent)).headers.get('location')!.replace('/runs/', '');
  store.finish({ ...store.claim('T1')!, status: 'passed', endedAt: new Date().toISOString() });
  // Interrupted while it held T2, so blocked; then one running on T1 and one queued behind it.
  store.enqueue([{ ...finished('stuck', ''), status: 'queued', target: 'T2' }]);
  store.claim('T2');
  store.interrupt();
  store.enqueue([{ ...finished('busy', ''), status: 'queued', target: 'T1' }]);
  store.claim('T1');
  store.enqueue([{ ...finished('wait', ''), status: 'queued', target: 'T1' }]);
  // Finished browser runs, one with a report, a screenshot and a video, and a finished evaluation.
  const runDir = join(state.roots[0], 'pass');
  const shots = join(runDir, 'test-results', 'mp', 'records', 'screenshots');
  const shot = 'e'.repeat(64) + '.png';
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(shots, shot), 'png');
  mkdirSync(join(runDir, 'report'));
  writeFileSync(join(runDir, 'report', 'pass.html'), '<p>report</p>');
  store.importRun({ ...finished('pass', join(runDir, 'report', 'pass.html')), midsceneId: 'mp' });
  const media = { hasVideo: true, screenshotCount: 1, firstScreenshot: shot };
  store.setRunMedia('pass', media);
  store.importRun({ ...finished('fail', ''), status: 'failed' });
  store.importRun({ ...finished('gone', ''), status: 'interrupted' });
  store.importRun({ ...finished('eval', ''), casePath: 'cases/eval/chat/q.yaml' });

  const archived = ['eval', 'fail', 'gone', 'pass', posted].sort();
  const kept = ['busy', 'stuck', 'wait'];
  const rows = () => [store.list().length, store.mediaMap().size];
  const before = rows();
  const pass = store.get('pass');
  assert.equal(store.get('stuck')?.blocked, true);
  assert.equal(store.get('busy')?.status, 'running');
  const key = createHash('sha256').update(archived.join('\n')).digest('hex');
  assert.deepEqual(store.archiveBatch(), { archiveCount: 5, archiveKey: key });

  const response = await post('/runs/archive', archiveForm(key));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/runs');
  assert.deepEqual(rows(), before, 'no run and no media row deleted');
  assert.deepEqual(store.get('pass'), pass, 'the run itself is unchanged');
  assert.deepEqual(store.archiveBatch(), { archiveCount: 0 });
  assert.deepEqual([...archived, ...kept].filter((id) => store.isArchived(id)), archived);

  const page = async (path: string) => (await get(path)).text();
  const listed = async (path: string) => [...new Set([...(await page(path)).matchAll(/data-href="\/runs\/([^"/]+)"/g)].map(([, id]) => id))].sort();
  assert.deepEqual(await listed('/runs'), kept);
  assert.deepEqual(await listed('/runs?status=passed'), []);
  assert.deepEqual(await listed('/runs?kind=eval'), []);
  assert.deepEqual(await listed('/runs?archive=1'), archived.filter((id) => id !== 'eval'));
  assert.deepEqual(await listed('/runs?archive=1&kind=eval'), ['eval']);
  assert.deepEqual(await listed('/runs?archive=1&video=1'), ['pass']);
  for (const path of ['/runs?archive=1', '/runs/pass']) {
    const nav = (await page(path)).split('id="desktop-nav"')[1].split('</nav>')[0];
    assert.match(nav, /Rulări<b class="[^"]*">3</);
    assert.match(nav, /Arhivă rulări<b class="">4</);
    assert.match(nav, /href="\/runs\?archive=1&#38;video=1"><svg.*<\/svg>Cu video<b class="">1</);
    assert.match(nav, /href="\/runs\?archive=1&#38;photo=1"><svg.*<\/svg>Cu foto<b class="">1</);
    assert.match(nav, /href="\/runs\?archive=1&#38;status=failed"><svg.*<\/svg>Picate<b class="">1</);
    assert.match(nav, /href="\/cases\?zone=/);
    assert.doesNotMatch(nav, /zone=[^"]*archive=1/, 'the archive groups the catalog too');
  }
  const dashboard = await page('/');
  assert.match(dashboard, /<span>Rulări<\/span><strong>3<\/strong>/);
  assert.match(dashboard, /<span>Evaluri<\/span><strong>0<\/strong>/);
  assert.doesNotMatch(dashboard, /href="\/runs\/pass#video"/, 'no archived run among the latest films');
  assert.match(dashboard, /<\/svg>Rulări<b class="[^"]*">3</);
  assert.match(dashboard, /<\/svg>Cu video<b class="">0</);
  assert.match(await page('/cases'), /Istoric 7</, "the case's whole history, archived runs included");

  // Details, report and media of an archived run.
  const detail = await get('/runs/pass');
  assert.equal(detail.status, 200);
  assert.ok((await detail.text()).includes(shot));
  assert.equal((await get(`/runs/pass/screenshots/${shot}`)).status, 200);
  assert.equal((await get('/runs/pass/report')).status, 303);
  assert.deepEqual(store.mediaMap(['pass']).get('pass'), media);

  // A re-run of an archived run is a current run.
  const rerun = await post('/runs/pass/rerun', form());
  assert.equal(rerun.status, 303);
  const child = rerun.headers.get('location')!.replace('/runs/', '');
  assert.equal(store.get(child)?.parentId, 'pass');
  assert.equal(store.isArchived(child), false);
  assert.deepEqual(await listed('/runs'), [...kept, child].sort());

  // The queue and the form dedup still see every run.
  assert.equal((await post('/runs', sent)).status, 303);
  assert.equal(store.list().length, before[0] + 1, 'the resent form of an archived run queued nothing');
  assert.equal(store.claim('T1'), undefined, 'busy still holds T1');
  store.finish({ ...store.get('busy')!, status: 'passed' });
  assert.equal(store.claim('T1')?.id, 'wait');

  const reopened = openStore(join(dir, 'history.sqlite'));
  try {
    assert.deepEqual([...archived, ...kept, child].filter((id) => reopened.isArchived(id)), archived);
    assert.equal(reopened.listRuns({ archive: '1' }).total, 4);
    assert.deepEqual(reopened.archiveBatch().archiveCount, 1, 'busy finished after the archive');
  } finally {
    reopened.close();
  }
});

test('POST /runs/archive refuses foreign, invalid and stale forms and archives nothing', async t => {
  const { store, post } = setup(t);
  store.importRun(finished('first', ''));
  const key = store.archiveBatch().archiveKey!;
  const refusals: [string, number, Promise<Response>][] = [
    ['foreign Origin', 403, post('/runs/archive', archiveForm(key), { origin: 'http://evil.example' })],
    ['no csrf', 403, post('/runs/archive', [['archiveKey', key]])],
    ['wrong csrf', 403, post('/runs/archive', [['csrf', 'd'.repeat(64)], ['archiveKey', key]])],
    ['no key', 400, post('/runs/archive', [['csrf', csrf]])],
    ['two keys', 400, post('/runs/archive', archiveForm([key, key]))],
    ['key that is not a SHA-256', 400, post('/runs/archive', archiveForm('x' + key.slice(1)))],
  ];
  for (const [name, status, response] of refusals) assert.equal((await response).status, status, name);
  assert.equal(store.isArchived('first'), false);

  // A run finished after the page was drawn: the key of that page no longer names the set.
  store.importRun({ ...finished('late', ''), status: 'failed' });
  assert.equal((await post('/runs/archive', archiveForm(key))).status, 409);
  assert.deepEqual(['first', 'late'].filter((id) => store.isArchived(id)), []);
  const fresh = store.archiveBatch();
  assert.equal(fresh.archiveCount, 2);
  assert.equal((await post('/runs/archive', archiveForm(fresh.archiveKey!))).status, 303);
  assert.equal((await post('/runs/archive', archiveForm(fresh.archiveKey!))).status, 409, 'a double click archives nothing more');
  assert.deepEqual(['first', 'late'].filter((id) => store.isArchived(id)), ['first', 'late']);
  assert.equal(store.list().length, 2);
});

test('POST /runs/cancel ends only the named batch, keeps its runs in the history and refuses a second click', async t => {
  const { store, post } = setup(t);
  const waiting = (id: string, batchId: string): Run => ({ ...finished(id, ''), status: 'queued', endedAt: undefined, batchId });
  store.enqueue([waiting('a1', 'a'), waiting('a2', 'a'), waiting('b1', 'b')].map((run) => ({ ...run, casePath: `cases/${run.id}.yaml` })));
  const form = (batchId: string) => [['csrf', csrf], ['batchId', batchId]];
  const refusals: [string, number, Promise<Response>][] = [
    ['foreign Origin', 403, post('/runs/cancel', form('a'), { origin: 'http://evil.example' })],
    ['no csrf', 403, post('/runs/cancel', [['batchId', 'a']])],
    ['no batch', 400, post('/runs/cancel', [['csrf', csrf]])],
    ['unknown batch', 409, post('/runs/cancel', form('zzz'))],
  ];
  for (const [name, status, response] of refusals) assert.equal((await response).status, status, name);
  assert.deepEqual(store.activeBatches().map(({ id, queued, running }) => [id, queued, running]), [['a', 2, 0], ['b', 1, 0]]);

  assert.equal((await post('/runs/cancel', form('a'))).status, 303);
  assert.deepEqual(['a1', 'a2', 'b1'].map((id) => store.get(id)?.status), ['interrupted', 'interrupted', 'queued']);
  assert.deepEqual([store.get('a1')?.error, store.get('a1')?.blocked], ['Anulată din consolă', undefined]);
  assert.equal((await post('/runs/cancel', form('a'))).status, 409, 'a double click cancels nothing more');
});

// requestReviews faked: it records every call with all its arguments and answers `answer`; the store's own checks
// (terminal, browser, non-eval, models) belong to store.test.ts.
const reviewSetup = (t: TestContext, answer = 1) => {
  const calls: unknown[][] = [];
  const env = setup(t, undefined, (store) => ({
    ...store,
    requestReviews: (...args: [string[], string[]]) => (calls.push(args), answer),
  }));
  return { ...env, calls };
};
const reviewForm = (fields: Fields = {}) =>
  Object.entries({ csrf, runId: 'done', model: 'fable', ...fields }).flatMap(([name, value]) => [value].flat().map((one) => [name, one]));

test('POST /runs/review refuses foreign, invalid and verdict-carrying forms and asks the store nothing', async t => {
  const { calls, post } = reviewSetup(t);
  const path = '/runs/review';
  const refusals: [string, number, Promise<Response>][] = [
    ['foreign Origin', 403, post(path, reviewForm(), { origin: 'http://evil.example' })],
    ['no Origin', 403, post(path, reviewForm(), { origin: undefined })],
    ['foreign Host', 403, post(path, reviewForm(), { host: 'evil.example:7417' })],
    ['no csrf', 403, post(path, reviewForm({ csrf: [] }))],
    ['wrong csrf', 403, post(path, reviewForm({ csrf: 'd'.repeat(64) }))],
    ['not a form', 415, post(path, reviewForm(), { 'content-type': 'text/plain' })],
    ['no run', 400, post(path, reviewForm({ runId: [] }))],
    ['51 runs', 400, post(path, reviewForm({ runId: Array.from({ length: 51 }, (_, i) => `r${i}`) }))],
    ['no model', 400, post(path, reviewForm({ model: [] }))],
    ['unknown model', 400, post(path, reviewForm({ model: 'model-1' }))],
    ['an unknown model among known ones', 400, post(path, reviewForm({ model: ['fable', 'gpt-free'] }))],
    ['verdict', 400, post(path, reviewForm({ verdict: 'passed' }))],
    ['text', 400, post(path, reviewForm({ text: 'Arată bine' }))],
    ['agent id', 400, post(path, reviewForm({ agentId: 'agent-1' }))],
    ['detail with two runs', 400, post(path, reviewForm({ runId: ['done', 'other'], detail: '1' }))],
    ['detail other than 1', 400, post(path, reviewForm({ detail: 'yes' }))],
    ['two details', 400, post(path, reviewForm({ detail: ['1', '1'] }))],
    ['archive other than 1', 400, post(path, reviewForm({ archive: '0' }))],
  ];
  for (const [name, status, response] of refusals) assert.equal((await response).status, status, name);
  assert.match(await (await post(path, reviewForm({ model: 'gpt-free' }))).text(), /Model necunoscut/);
  assert.deepEqual(calls, []);
});

test('POST /runs/review passes the chosen runs and models to the store and goes back to the list, the archive or the run', async t => {
  const { calls, post } = reviewSetup(t);
  const sent: [string[][], string][] = [
    [reviewForm({ runId: ['a', 'b', 'a'], model: ['gpt-6-astra', 'fable', 'claude-opus-5-5', 'fable'] }), '/runs'],
    [reviewForm({ runId: ['a', 'b'], archive: '1' }), '/runs?archive=1'],
    [reviewForm({ runId: 'odd/id', model: 'claude-opus-5-5', detail: '1' }), '/runs/odd%2Fid'],
  ];
  for (const [fields, location] of sent) {
    const response = await post('/runs/review', fields);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), location);
  }
  assert.deepEqual(calls, [
    [['a', 'b'], ['gpt-6-astra', 'fable', 'claude-opus-5-5']],
    [['a', 'b'], ['fable']],
    [['odd/id'], ['claude-opus-5-5']],
  ]);
});

test('POST /runs/review says why when the store accepts nothing, as for an evaluation or a run still active', async t => {
  const { calls, store, post } = reviewSetup(t, 0);
  store.importRun({ ...finished('eval', ''), casePath: 'cases/eval/chat/q.yaml' });
  store.enqueue([{ ...finished('busy', ''), status: 'queued', target: 'T1' }]);
  store.claim('T1');
  for (const runId of ['eval', 'busy']) {
    const response = await post('/runs/review', reviewForm({ runId, detail: '1' }));
    assert.equal(response.status, 409, runId);
    assert.match(await response.text(), /Nicio verificare nouă/);
  }
  assert.deepEqual(calls, [[['eval'], ['fable']], [['busy'], ['fable']]]);
});

test('a rerun gets its own review request, apart from its parent', async t => {
  const { calls, store, post } = reviewSetup(t);
  store.importRun(finished('parent', ''));
  store.importRun({ ...finished('child', ''), parentId: 'parent' });
  assert.equal((await post('/runs/review', reviewForm({ runId: 'child', detail: '1' }))).headers.get('location'), '/runs/child');
  assert.equal((await post('/runs/review', reviewForm({ runId: 'parent' }))).status, 303);
  assert.deepEqual(calls, [[['child'], ['fable']], [['parent'], ['fable']]]);
});

test('POST /runs/review never changes a verdict: the store gets only run ids and models', async t => {
  const { calls, store, post } = reviewSetup(t);
  store.importRun({ ...finished('done', ''), status: 'failed' });
  const before = store.get('done');
  assert.equal((await post('/runs/review', reviewForm({ status: 'passed' }))).status, 400);
  assert.equal((await post('/runs/review', reviewForm())).status, 303);
  assert.deepEqual(calls, [[['done'], ['fable']]], 'two arguments and nothing else from the form');
  assert.deepEqual(store.get('done'), before);
  assert.deepEqual(store.list().map((run) => run.id), ['done'], 'nothing queued');
});

const settingsForm = (fields: Fields = {}) =>
  Object.entries({ csrf, intent: 'auto-review', model: ['claude-opus-5-5', 'fable'], ...fields }).flatMap(([name, value]) =>
    [value].flat().map((one) => [name, one]),
  );

test('POST /settings saves the auto-review models on disk, in order, and no model turns it off', async t => {
  const { dir, get, post } = setup(t);
  assert.equal((await get('/settings')).status, 200);

  const saved = await post('/settings', settingsForm());
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get('location'), '/settings?saved=1');
  const reopened = openStore(join(dir, 'history.sqlite'));
  t.after(() => reopened.close());
  assert.deepEqual(reopened.autoReviewModels(), ['claude-opus-5-5', 'fable']);
  const page = await (await get('/settings?saved=1')).text();
  assert.match(page, /Setările s-au salvat/);
  assert.match(page, /value="fable" checked/);

  const off = await post('/settings', settingsForm({ model: [] }));
  assert.equal(off.status, 303);
  assert.equal(off.headers.get('location'), '/settings?saved=1');
  assert.deepEqual(reopened.autoReviewModels(), []);
});

test('POST /settings refuses foreign, invalid and unknown-model forms and keeps the saved choice', async t => {
  const { store, post } = setup(t);
  store.setAutoReviewModels(['fable']);
  const path = '/settings';
  for (const [name, status, response] of [
    ['foreign Origin', 403, post(path, settingsForm(), { origin: 'http://evil.example' })],
    ['no csrf', 403, post(path, settingsForm({ csrf: [] }))],
    ['unknown model', 400, post(path, settingsForm({ model: ['fable', 'model-1'] }))],
    ['duplicate model', 400, post(path, settingsForm({ model: ['fable', 'fable'] }))],
    ['extra field', 400, post(path, settingsForm({ runId: 'a' }))],
    ['wrong intent', 400, post(path, settingsForm({ intent: 'review' }))],
    ['no intent', 400, post(path, settingsForm({ intent: [] }))],
  ] as const) {
    assert.equal((await response).status, status, name);
  }
  assert.deepEqual(store.autoReviewModels(), ['fable']);
});

test('GET /automation answers only the stdio client, with what automationResponse gives for the request URL', async t => {
  const { state, store, get } = setup(t);
  store.setAutoReviewModels(['fable']);
  assert.equal((await get('/automation')).status, 404);
  assert.equal((await get('/automation', { 'x-midscene-client': 'browser' })).status, 404);

  const response = await get('/automation', { 'x-midscene-client': 'stdio' });
  const direct = automationResponse(state, new URL(`http://${HOST}/automation`));
  assert.equal(response.status, direct.status);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.csrf, automationToken(state), 'the adapter gets its launch token, never the console csrf');
  assert.notEqual(body.csrf, csrf);
  assert.deepEqual(body.models, state.models);
  assert.deepEqual(body.autoReviewModels, ['fable']);
  // The query reaches automationResponse: a malformed batchId is its 400, not the router's.
  assert.equal((await get('/automation?batchId=nope', { 'x-midscene-client': 'stdio' })).status, 400);
});

test('POST /settings saves the global run model with the reviewers; an omitted runModel keeps it and "" makes it automatic', async t => {
  const { post, store } = setup(t);
  const on = await post('/settings', settingsForm({ runModel: 'model-2', mode: 'on', model: ['gpt-6-astra', 'fable', 'claude-opus-5-5'] }));
  assert.equal(on.status, 303);
  assert.equal(on.headers.get('location'), '/settings?saved=1');
  assert.equal(store.defaultModel(), 'model-2');
  assert.deepEqual(store.autoReviewModels(), ['gpt-6-astra', 'fable', 'claude-opus-5-5']);
  assert.equal((await post('/settings', settingsForm({ mode: 'off', model: [] }))).status, 303);
  assert.equal(store.defaultModel(), 'model-2', 'no runModel field keeps the saved model');
  assert.deepEqual(store.autoReviewModels(), []);
  assert.equal((await post('/settings', settingsForm({ runModel: '', mode: 'on', model: 'fable' }))).status, 303);
  assert.equal(store.defaultModel(), undefined);
  assert.deepEqual(store.autoReviewModels(), ['fable']);
});

test('POST /settings refuses a global model native cases cannot run, mode without its reviewers, repeats and the adapter', async t => {
  const { post, state, store } = setup(t);
  // An agent-run model the console offers for cases/e2e/ only, and Opus 5.5, which native cases also take.
  state.models.push('claude-sonnet-5-5', 'claude-opus-5-5');
  store.setDefaults('model-1', ['fable']);
  const refusals: [string, number, string[][], Record<string, string>?][] = [
    ['E2E-only model globally', 400, settingsForm({ runModel: 'claude-sonnet-5-5' })],
    ['model the console does not offer', 400, settingsForm({ runModel: 'model-9' })],
    ['on without reviewers', 400, settingsForm({ mode: 'on', model: [] })],
    ['off with reviewers', 400, settingsForm({ mode: 'off' })],
    ['unknown mode', 400, settingsForm({ mode: 'inherit' })],
    ['two modes', 400, settingsForm({ mode: ['on', 'off'] })],
    ['two run models', 400, settingsForm({ runModel: ['model-1', 'model-2'] })],
    ['two intents', 400, settingsForm({ intent: ['auto-review', 'auto-review'] })],
    ['forged reviewers field', 400, settingsForm({ requiredReviewModels: 'fable' })],
    ['adapter header', 403, settingsForm(), { 'x-midscene-client': 'stdio' }],
    ['any adapter header', 403, settingsForm(), { 'x-midscene-client': 'browser' }],
    ['adapter token', 403, settingsForm({ csrf: automationToken(state) })],
  ];
  for (const [name, status, fields, headers] of refusals) assert.equal((await post('/settings', fields, headers)).status, status, name);
  assert.equal(store.defaultModel(), 'model-1');
  assert.deepEqual(store.autoReviewModels(), ['fable']);
  assert.equal((await post('/settings', settingsForm({ runModel: 'claude-opus-5-5' }))).status, 303, 'Opus 5.5 globally');
  assert.equal(store.defaultModel(), 'claude-opus-5-5');
});

const caseForm = (fields: Fields = {}) =>
  Object.entries({ csrf, intent: 'case-review', casePath: 'cases/a.yaml', mode: 'on', model: 'fable', ...fields }).flatMap(([name, value]) =>
    [value].flat().map((one) => [name, one]),
  );
const policy = (store: Store, path: string) => ({ runModel: store.caseModels().get(path), reviews: store.caseReviews().get(path) });

test('case settings: runModel absent keeps, "" inherits, an id requires; mode on, off, inherit and keep', async t => {
  const { post, store } = setup(t);
  const path = '/settings/case-review';
  const a = 'cases/a.yaml';
  const on = await post(path, caseForm({ runModel: 'model-2', model: ['gpt-6-astra', 'fable', 'claude-opus-5-5'] }));
  assert.equal(on.status, 303);
  assert.equal(on.headers.get('location'), '/settings?case=cases%2Fa.yaml&saved=1');
  assert.deepEqual(policy(store, a), { runModel: 'model-2', reviews: ['gpt-6-astra', 'fable', 'claude-opus-5-5'] });
  assert.equal((await post(path, caseForm({ mode: 'off', model: [] }))).status, 303);
  assert.deepEqual(policy(store, a), { runModel: 'model-2', reviews: [] }, 'off is an explicit [] and the model stays');
  assert.equal((await post(path, caseForm({ runModel: 'model-1', mode: 'keep', model: [] }))).status, 303);
  assert.deepEqual(policy(store, a), { runModel: 'model-1', reviews: [] }, 'keep leaves the reviewers');
  assert.equal((await post(path, caseForm({ mode: 'inherit', model: [] }))).status, 303);
  assert.deepEqual(policy(store, a), { runModel: 'model-1', reviews: undefined });
  assert.equal((await post(path, caseForm({ runModel: '', mode: 'inherit', model: [] }))).status, 303);
  assert.deepEqual(policy(store, a), { runModel: undefined, reviews: undefined });
  assert.equal(store.caseModels().size + store.caseReviews().size, 0);
});

test('case settings refuse invalid forms, the adapter and its token, and change nothing', async t => {
  const { cases, post, state, store } = setup(t);
  cases.push({ path: 'cases/e2e/flow.yaml', title: 'Flow', tags: [], hash: 'hash-f' });
  state.models.push('claude-sonnet-5-5', 'claude-opus-5-5');
  store.setPolicies(['cases/a.yaml'], { runModel: 'model-2', reviews: ['fable'] });
  const before = [store.caseModels(), store.caseReviews()];
  const path = '/settings/case-review';
  const refusals: [string, number, string[][], Record<string, string>?][] = [
    ['foreign Origin', 403, caseForm(), { origin: 'https://other.example' }],
    ['no csrf', 403, caseForm({ csrf: [] })],
    ['adapter token', 403, caseForm({ csrf: automationToken(state) })],
    ['adapter header', 403, caseForm(), { 'x-midscene-client': 'stdio' }],
    ['on without reviewers', 400, caseForm({ model: [] })],
    ['duplicate reviewer', 400, caseForm({ model: ['fable', 'fable'] })],
    ['unknown reviewer', 400, caseForm({ model: ['fable', 'model-1'] })],
    ['reviewers with keep', 400, caseForm({ mode: 'keep' })],
    ['reviewers with inherit', 400, caseForm({ mode: 'inherit' })],
    ['no mode', 400, caseForm({ mode: [] })],
    ['old required field', 400, caseForm({ mode: [], required: '1' })],
    ['two modes', 400, caseForm({ mode: ['on', 'on'] })],
    ['two run models', 400, caseForm({ runModel: ['model-1', 'model-1'] })],
    ['run model the console does not offer', 400, caseForm({ runModel: 'model-9' })],
    ['agent-run model on a native case', 400, caseForm({ runModel: 'claude-sonnet-5-5' })],
    ['keep placeholder sent as a model', 400, caseForm({ runModel: '@keep' })],
    ['evaluation', 400, caseForm({ casePath: 'cases/eval/a.yaml' })],
    ['broken case', 400, caseForm({ casePath: 'cases/broken.yaml' })],
    ['missing case', 400, caseForm({ casePath: 'cases/missing.yaml' })],
    ['no case', 400, caseForm({ casePath: [] })],
    ['wrong intent', 400, caseForm({ intent: 'auto-review' })],
    ['forged field', 400, caseForm({ requiredReviewModels: 'fable' })],
    ['back to another origin', 400, caseForm({ back: 'https://evil.example/cases' })],
    ['back protocol-relative', 400, caseForm({ back: '//evil.example/cases' })],
    ['back to another page', 400, caseForm({ back: '/runs' })],
    ['back with a newline', 400, caseForm({ back: '/cases?q=a\nb' })],
    ['two backs', 400, caseForm({ back: ['/cases', '/cases'] })],
    // One case of the selection no model may run: none of them changes.
    ['bulk with a model E2E refuses', 400, caseForm({ casePath: ['cases/b.yaml', 'cases/e2e/flow.yaml'], runModel: 'model-1' })],
    ['bulk with an evaluation', 400, caseForm({ casePath: ['cases/b.yaml', 'cases/eval/a.yaml'] })],
  ];
  for (const [name, status, fields, headers] of refusals) assert.equal((await post(path, fields, headers)).status, status, name);
  assert.deepEqual([store.caseModels(), store.caseReviews()], before);
  assert.equal((await post(path, caseForm({ runModel: 'claude-opus-5-5' }))).status, 303, 'Opus 5.5 on a native case');
  assert.equal(store.caseModels().get('cases/a.yaml'), 'claude-opus-5-5');
});

test('case settings save a selection in one write, go back to its cases page and may only reset a case gone from the catalog', async t => {
  const { cases, post, state, store } = setup(t);
  cases.push({ path: 'cases/e2e/flow.yaml', title: 'Flow', tags: [], hash: 'hash-f' });
  state.models.push('claude-opus-5-5');
  const path = '/settings/case-review';
  const bulk = await post(path, caseForm({ casePath: ['cases/a.yaml', 'cases/b.yaml', 'cases/a.yaml'], runModel: 'model-2', back: '/cases?q=crm&zone=E2E' }));
  assert.equal(bulk.status, 303);
  assert.equal(bulk.headers.get('location'), '/cases?q=crm&zone=E2E');
  for (const casePath of ['cases/a.yaml', 'cases/b.yaml']) assert.deepEqual(policy(store, casePath), { runModel: 'model-2', reviews: ['fable'] });
  assert.equal((await post(path, caseForm({ casePath: 'cases/e2e/flow.yaml', runModel: 'claude-opus-5-5', back: '/cases' }))).status, 303);
  assert.equal(store.caseModels().get('cases/e2e/flow.yaml'), 'claude-opus-5-5');

  store.setPolicies(['cases/old.yaml'], { runModel: 'model-1', reviews: ['fable'] });
  for (const fields of [{ mode: 'on' }, { mode: 'off', model: [] }, { mode: 'keep', model: [], runModel: 'model-1' }] as Fields[]) {
    assert.equal((await post(path, caseForm({ casePath: 'cases/old.yaml', ...fields }))).status, 400, JSON.stringify(fields));
  }
  assert.equal((await post(path, caseForm({ casePath: 'cases/missing.yaml', mode: 'inherit', model: [], runModel: '' }))).status, 400, 'nothing saved');
  const reset = await post(path, caseForm({ casePath: 'cases/old.yaml', mode: 'inherit', model: [], runModel: '' }));
  assert.equal(reset.status, 303);
  assert.equal(reset.headers.get('location'), '/settings?saved=1');
  assert.deepEqual(policy(store, 'cases/old.yaml'), { runModel: undefined, reviews: undefined });
});

const mcp = { 'x-midscene-client': 'stdio' };

test('the adapter token launches only POST /runs with the stdio header; forged fields and other forms are refused', async t => {
  const { post, state, store } = setup(t);
  store.importRun(finished('done', ''));
  const token = automationToken(state);
  const launch = (fields: Fields = {}) => form({ csrf: token, model: 'auto', ...fields });
  const refusals: [string, number, string, string[][], Record<string, string | undefined>?][] = [
    ['token without the header', 403, '/runs', launch()],
    ['token with another client', 403, '/runs', launch(), { 'x-midscene-client': 'browser' }],
    ['console csrf from the adapter', 403, '/runs', form({ model: 'auto' }), mcp],
    ['token on a rerun', 403, '/runs/done/rerun', launch(), mcp],
    ['token on a review', 403, '/runs/review', reviewForm({ csrf: token }), mcp],
    ['token on a move', 403, '/cases/group', groupForm({ csrf: token }), mcp],
    ['token on archive', 403, '/runs/archive', archiveForm('0'.repeat(64)).map(([name, value]) => [name, name === 'csrf' ? token : value]), mcp],
    ['foreign Origin', 403, '/runs', launch(), { ...mcp, origin: 'http://evil.example' }],
    ['no Origin', 403, '/runs', launch(), { ...mcp, origin: undefined }],
    ['forged run model', 400, '/runs', launch({ runModel: 'model-2' }), mcp],
    ['forged reviewers', 400, '/runs', launch({ requiredReviewModels: 'fable' }), mcp],
    ['forged reviewer list', 400, '/runs', launch({ reviewers: ['fable', 'gpt-6-astra'] }), mcp],
  ];
  for (const [name, status, path, fields, headers] of refusals) assert.equal((await post(path, fields, headers)).status, status, name);
  assert.deepEqual(store.list().map((run) => run.id), ['done']);

  const requestId = randomUUID();
  const queued = await post('/runs', launch({ requestId, casePath: ['cases/a.yaml', 'cases/b.yaml'] }), mcp);
  assert.equal(queued.status, 303);
  assert.deepEqual(store.batch(requestId).map((run) => run.model), ['model-1', 'model-1']);
});

test('model=auto runs each case of a mixed selection with its own model; an explicit model must be the model of every case', async t => {
  const { cases, post, state, store } = setup(t);
  cases.push({ path: 'cases/eval/q.yaml', title: 'Q', tags: [], hash: 'hash-q' });
  store.setPolicies(['cases/b.yaml'], { runModel: 'model-2' });
  const requestId = randomUUID();
  assert.equal((await post('/runs', form({ requestId, model: 'auto', casePath: ['cases/a.yaml', 'cases/b.yaml'] }))).status, 303);
  assert.deepEqual(store.batch(requestId).map((run) => [run.casePath, run.model]), [['cases/a.yaml', 'model-1'], ['cases/b.yaml', 'model-2']]);
  store.importRun({ ...finished('b-done', ''), casePath: 'cases/b.yaml', model: 'model-1' });

  const conflicts: [string, string[][]][] = [
    ['explicit model of only one case', form({ model: 'model-1', casePath: ['cases/a.yaml', 'cases/b.yaml'] })],
    ['explicit model other than the case model', form({ model: 'model-1', casePath: 'cases/b.yaml' })],
    ['explicit model on an evaluation', form({ model: 'model-1', casePath: 'cases/eval/q.yaml' })],
  ];
  for (const [name, fields] of conflicts) assert.equal((await post('/runs', fields)).status, 400, name);
  assert.equal((await post('/runs/b-done/rerun', form({ model: 'model-1', casePath: 'cases/b.yaml' }))).status, 400, 'rerun with the old model');
  assert.equal((await post('/runs', form({ model: 'auto', casePath: 'cases/eval/q.yaml' }))).status, 409, 'Haiku not offered');
  const before = store.list().length;
  assert.equal(before, 3);

  const rerun = await post('/runs/b-done/rerun', form({ model: 'auto', casePath: 'cases/b.yaml' }));
  assert.equal(rerun.status, 303);
  assert.equal(store.get(rerun.headers.get('location')!.replace('/runs/', ''))?.model, 'model-2');
  assert.equal((await post('/runs', form({ model: 'model-2', casePath: 'cases/b.yaml' }))).status, 303, 'explicit model that matches');
  state.models.push('claude-haiku-5-5');
  const evaluation = await post('/runs', form({ model: 'auto', casePath: 'cases/eval/q.yaml' }));
  assert.equal(evaluation.status, 303);
  assert.equal(store.get(evaluation.headers.get('location')!.replace('/runs/', ''))?.model, 'claude-haiku-5-5');
});

test('a selection with one case whose model or reviewers are unavailable queues none of it', async t => {
  let reviewers: string[] = [];
  const { post, store } = setup(t, undefined, (real) => ({ ...real, autoReviewModels: () => reviewers }));
  store.setPolicies(['cases/b.yaml'], { runModel: 'model-gone' });
  const both = form({ model: 'auto', casePath: ['cases/a.yaml', 'cases/b.yaml'] });
  assert.equal((await post('/runs', both)).status, 409, 'case model no longer offered');
  store.setPolicies(['cases/b.yaml'], { runModel: null });
  store.setDefaults('model-gone', []);
  assert.equal((await post('/runs', both)).status, 409, 'global model no longer offered');
  store.setDefaults(undefined, []);
  reviewers = ['fable', 'reviewer-gone'];
  assert.equal((await post('/runs', both)).status, 409, 'global reviewer no longer available');
  reviewers = [];
  // The store rule is read as saved; a reviewer that disappears after saving reaches the form check, not enqueue.
  const rules = setup(t, undefined, (real) => ({ ...real, caseReviews: () => new Map([['cases/b.yaml', ['reviewer-gone']]]) }));
  const refused = await rules.post('/runs', both);
  assert.equal(refused.status, 409, 'case reviewer no longer available');
  assert.match(await refused.text(), /nu mai este disponibil/);
  assert.deepEqual([store.list(), rules.store.list()], [[], []]);
  assert.equal((await post('/runs', both)).status, 303);
});

test('the rerun dialog and the settings page show the saved policies', async t => {
  const { get, store } = setup(t);
  store.importRun(finished('done', ''));
  store.setPolicies(['cases/a.yaml'], { runModel: 'model-2' });
  assert.match(await (await get('/runs/done/rerun')).text(), /name="model" value="model-2"/);
  store.setDefaults('model-2', ['fable']);
  const settings = await (await get('/settings')).text();
  assert.match(settings, /value="model-2" selected/);
  assert.match(settings, /value="fable" checked/);
});

const correction = (fields: Record<string, string> = {}) =>
  Object.entries({ csrf, casePath: 'cases/a.yaml', hash: 'a'.repeat(64), author: ' QA ', body: ' Butonul s-a mutat în meniu. ', ...fields });

test('/cases?case= shows one case history, archived runs too; POST /cases/correction appends to the current YAML revision only', async t => {
  const { get, post, cases, store } = setup(t);
  cases[0].hash = 'a'.repeat(64);
  store.importRun(finished('old', ''));
  store.importRun({ ...finished('other', ''), casePath: 'cases/b.yaml' });
  store.importRun({ ...finished('gone', ''), casePath: 'cases/removed.yaml' });
  assert.ok(store.archive(store.archiveBatch().archiveKey!));
  store.importRun(finished('new', ''));

  const shown = async (path: string) => {
    const response = await get(path);
    return [response.status, [...(await response.text()).matchAll(/>Rulare (\w+)<\/a>/g)].map(([, id]) => id)];
  };
  assert.deepEqual(await shown('/cases?case=cases%2Fa.yaml'), [200, ['new', 'old']]);
  assert.deepEqual(await shown('/cases?case=cases%2Fremoved.yaml'), [200, ['gone']], 'a path gone from the catalog keeps its history');
  assert.deepEqual(await shown('/cases?case=cases%2Fbroken.yaml'), [200, []], 'a catalog case without runs opens');
  assert.equal((await get('/cases?case=cases%2Fnope.yaml')).status, 404);

  const path = '/cases/correction';
  const refused: [string, number, string[][], Record<string, string>?][] = [
    ['no csrf', 403, correction().filter(([name]) => name !== 'csrf')],
    ['wrong csrf', 403, correction({ csrf: 'x'.repeat(64) })],
    ['foreign Origin', 403, correction(), { origin: 'https://other.example' }],
    ['stdio header with the console csrf', 403, correction(), { 'x-midscene-client': 'stdio' }],
    ['missing body', 400, correction().filter(([name]) => name !== 'body')],
    ['extra field', 400, [...correction(), ['requestId', randomUUID()]]],
    ['author twice', 400, [...correction(), ['author', 'B']]],
    ['blank author', 400, correction({ author: '   ' })],
    ['long author', 400, correction({ author: 'x'.repeat(101) })],
    ['long body', 400, correction({ body: 'x'.repeat(1201) })],
    ['case without YAML', 400, correction({ casePath: 'cases/removed.yaml' })],
    ['another revision', 409, correction({ hash: 'b'.repeat(64) })],
  ];
  for (const [what, status, fields, headers] of refused) assert.equal((await post(path, fields, headers)).status, status, what);
  assert.deepEqual(store.scenario('cases/a.yaml').corrections, [], 'a refusal writes nothing');

  for (const count of [1, 2]) {
    const response = await post(path, correction());
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/cases?case=cases%2Fa.yaml');
    assert.equal(store.scenario('cases/a.yaml').corrections.length, count, 'a resent form appends, it never replaces');
  }
  const [latest] = store.scenario('cases/a.yaml').corrections;
  assert.deepEqual({ ...latest, createdAt: '' }, { hash: 'a'.repeat(64), author: 'QA', body: 'Butonul s-a mutat în meniu.', createdAt: '' });
  assert.match(await (await get('/cases?case=cases%2Fa.yaml')).text(), /Butonul s-a mutat în meniu\./);

  // The YAML changed after the page was read: the note was written against the old file.
  cases[0].hash = 'f'.repeat(64);
  assert.equal((await post(path, correction())).status, 409);
  assert.equal(store.scenario('cases/a.yaml').corrections.length, 2);

  cases[1].path = 'cases/eval/chat/answer.yaml';
  cases[1].hash = 'd'.repeat(64);
  const evaluation = await post(path, correction({ casePath: cases[1].path, hash: cases[1].hash }));
  assert.equal(evaluation.headers.get('location'), '/cases?case=cases%2Feval%2Fchat%2Fanswer.yaml&kind=eval');
});

test('the adapter appends a correction with the catalog token and hash under the stdio header only; the token opens no launch or settings', async t => {
  const { get, post, cases, state, store } = setup(t);
  cases[0].hash = 'a'.repeat(64);
  cases[2].hash = 'd'.repeat(64);
  store.setDefaults('model-1', ['fable']);
  const catalog = await (await get('/automation', mcp)).json();
  const token: string = catalog.correctionCsrf;
  const { hash } = catalog.cases.find((entry: { path: string }) => entry.path === 'cases/a.yaml');
  assert.equal(token, correctionToken(state));
  assert.ok(token !== catalog.csrf && token !== csrf, 'its own token, neither the launch token nor the console csrf');
  assert.equal(hash, 'a'.repeat(64));

  const path = '/cases/correction';
  const note = (fields: Record<string, string> = {}) => correction({ csrf: token, hash, ...fields });
  const refused: [string, number, string[][], Record<string, string | undefined>?][] = [
    ['correction token without the header', 403, note()],
    ['correction token with another client', 403, note(), { 'x-midscene-client': 'browser' }],
    ['console csrf with another client', 403, correction({ hash }), { 'x-midscene-client': 'browser' }],
    ['console csrf from the adapter', 403, correction({ hash }), mcp],
    ['launch token from the adapter', 403, note({ csrf: automationToken(state) }), mcp],
    ['wrong token', 403, note({ csrf: 'x'.repeat(64) }), mcp],
    ['no token', 403, note().filter(([name]) => name !== 'csrf'), mcp],
    ['foreign Origin', 403, note(), { ...mcp, origin: 'http://evil.example' }],
    ['no Origin', 403, note(), { ...mcp, origin: undefined }],
    ['missing body', 400, note().filter(([name]) => name !== 'body'), mcp],
    ['extra field', 400, [...note(), ['requestId', randomUUID()]], mcp],
    ['author twice', 400, [...note(), ['author', 'B']], mcp],
    ['blank author', 400, note({ author: '   ' }), mcp],
    ['long body', 400, note({ body: 'x'.repeat(1201) }), mcp],
    ['case without YAML', 400, note({ casePath: 'cases/removed.yaml' }), mcp],
    ['another revision', 409, note({ hash: 'b'.repeat(64) }), mcp],
    ['case that does not parse, from the adapter', 400, note({ casePath: 'cases/broken.yaml', hash: 'd'.repeat(64) }), mcp],
    ['case that does not parse, from the page', 400, correction({ casePath: 'cases/broken.yaml', hash: 'd'.repeat(64) })],
    ['case that does not parse, stale hash', 409, note({ casePath: 'cases/broken.yaml', hash: 'b'.repeat(64) }), mcp],
  ];
  for (const [what, status, fields, headers] of refused) assert.equal((await post(path, fields, headers)).status, status, what);
  assert.deepEqual(store.scenario('cases/a.yaml').corrections, [], 'a refusal writes nothing');
  assert.deepEqual(store.scenario('cases/broken.yaml').corrections, [], 'a case that does not parse takes no note');

  for (const count of [1, 2]) {
    const response = await post(path, note(), mcp);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/cases?case=cases%2Fa.yaml');
    assert.equal(store.scenario('cases/a.yaml').corrections.length, count, 'a resent note appends, it never replaces');
  }
  assert.equal((await post(path, correction({ hash }))).status, 303, 'the console page still writes with its csrf');
  assert.equal(store.scenario('cases/a.yaml').corrections.length, 3);

  // The YAML changed after the catalog was read: the hash is checked against the catalog of now.
  cases[0].hash = 'f'.repeat(64);
  assert.equal((await post(path, note(), mcp)).status, 409);
  assert.equal(store.scenario('cases/a.yaml').corrections.length, 3);

  const elsewhere: [string, string, string[][], Record<string, string>?][] = [
    ['launch', '/runs', form({ csrf: token, model: 'auto' }), mcp],
    ['launch from the page', '/runs', form({ csrf: token, model: 'auto' })],
    ['settings', '/settings', settingsForm({ csrf: token })],
    ['settings from the adapter', '/settings', settingsForm({ csrf: token }), mcp],
    ['case settings', '/settings/case-review', caseForm({ csrf: token })],
  ];
  for (const [what, at, fields, headers] of elsewhere) assert.equal((await post(at, fields, headers)).status, 403, what);
  assert.deepEqual(store.list(), []);
  assert.deepEqual([store.defaultModel(), store.autoReviewModels()], ['model-1', ['fable']]);
  assert.equal(store.caseModels().size + store.caseReviews().size, 0);
});

// Staged cases: root paths and SHA-256 hashes, as the catalog gives them; models of each stage class from store.ts.
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
// The only large model chosen without a saved one; Astra stays a large model a case may name explicitly.
const LARGE = 'claude-opus-5-5';
const ASTRA = 'sub/gpt-6-astra';
const SMALL = 'sub/gpt-5.6-luna';
const DET = 'cases/det.yaml';
const STAGED: Catalog = [
  { path: DET, title: 'Det', tags: [], hash: sha('det'), playwright: true },
  { path: 'cases/det-two.yaml', title: 'Det 2', tags: [], hash: sha('det-two'), playwright: true },
  { path: 'cases/visual.yaml', title: 'Visual', tags: [], hash: sha('visual'), playwright: false },
  { path: 'cases/old.yaml', title: 'Old', tags: [], hash: sha('old') },
];
const staged = (t: TestContext) => setup(t, [TEST_URL], undefined, STAGED, [LARGE, SMALL]);
const midscene = (fields: Fields = {}) => form({ model: 'auto', target: TEST_URL, ...fields });
const deterministic = (fields: Fields = {}) => form({ engine: 'playwright', model: 'auto', target: TEST_URL, verifyDb: 'true', ...fields });
const everyReady = (fields: Fields = {}) => deterministic(fields).filter(([name]) => name !== 'casePath').concat([['playwrightAll', '1']]);
const requestOf = (fields: string[][]) => fields.find(([name]) => name === 'requestId')![1];
// The scheduler's part: claim the oldest queued run and record a strict pass with the model it asked for.
const passNext = (store: Store) => {
  const run = store.claim(TEST_URL)!;
  store.finish({ ...run, status: 'passed', actualModel: run.model, endedAt: new Date().toISOString() });
  return run;
};
const qualify = async (post: ReturnType<typeof setup>['post'], store: Store, path: string) => {
  for (const stage of ['large', 'small']) {
    assert.equal((await post('/runs', midscene({ casePath: path }))).status, 303);
    assert.equal(passNext(store).stage, stage);
  }
};

test('a staged case runs large, then small once large passed; a resent form never starts the next stage; playwright absent keeps its model', async t => {
  const { store, post } = staged(t);
  const first = midscene({ casePath: [DET, 'cases/old.yaml'] });
  assert.equal((await post('/runs', first)).status, 303);
  const large = store.get(runId(requestOf(first), DET));
  assert.deepEqual([large?.stage, large?.model, large?.engine], ['large', LARGE, undefined]);
  const old = store.get(runId(requestOf(first), 'cases/old.yaml'));
  assert.deepEqual([old?.stage, old?.model], [undefined, SMALL]);

  passNext(store);
  passNext(store);
  assert.equal((await post('/runs', first)).status, 303, 'the same form again');
  assert.equal(store.list().length, 2);

  const second = await post('/runs', midscene({ casePath: DET }));
  const small = store.get(second.headers.get('location')!.replace('/runs/', ''));
  assert.deepEqual([small?.stage, small?.model], ['small', SMALL]);
});

test('an explicit model must be the stage model of the case: the other stage class is refused and nothing queued', async t => {
  const { store, post } = staged(t);
  assert.equal((await post('/runs', midscene({ casePath: DET, model: SMALL }))).status, 400);
  assert.equal((await post('/runs', midscene({ casePath: 'cases/visual.yaml', model: SMALL }))).status, 400);
  assert.deepEqual(store.list(), []);
  const ok = await post('/runs', midscene({ casePath: 'cases/visual.yaml', model: LARGE }));
  assert.equal(ok.status, 303);
  assert.equal(store.get(ok.headers.get('location')!.replace('/runs/', ''))?.stage, 'large');
});

test('with Astra and Opus offered and no saved model the large stage runs Opus and refuses Astra; a saved Astra stays', async t => {
  const { store, post } = setup(t, [TEST_URL], undefined, STAGED, [ASTRA, LARGE, SMALL]);
  const astra = await post('/runs', midscene({ casePath: DET, model: ASTRA }));
  assert.equal(astra.status, 400);
  assert.match(await astra.text(), /Modelul ales nu e modelul din setările cazurilor/);
  assert.deepEqual(store.list(), []);

  const auto = midscene({ casePath: DET });
  assert.equal((await post('/runs', auto)).status, 303);
  const run = store.get(runId(requestOf(auto), DET));
  assert.deepEqual([run?.stage, run?.model], ['large', LARGE]);

  store.setPolicies(['cases/det-two.yaml'], { runModel: ASTRA });
  const saved = midscene({ casePath: 'cases/det-two.yaml' });
  assert.equal((await post('/runs', saved)).status, 303);
  const explicit = store.get(runId(requestOf(saved), 'cases/det-two.yaml'));
  assert.deepEqual([explicit?.stage, explicit?.model], ['large', ASTRA]);
});

test('without Opus the large stage has no model: Astra never stands in and nothing is queued', async t => {
  const { store, post } = setup(t, [TEST_URL], undefined, STAGED, [ASTRA, SMALL]);
  const refused = await post('/runs', midscene({ casePath: DET }));
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Modelul pentru cases\/det\.yaml nu este disponibil/);
  assert.equal((await post('/runs', midscene({ casePath: DET, model: ASTRA }))).status, 400);
  assert.deepEqual(store.list(), []);
});

test('engine=playwright queues a run without model on app-test after both stages passed; a resent form queues nothing, another engine is refused', async t => {
  const { store, post } = staged(t);
  await qualify(post, store, DET);
  const fields = deterministic({ casePath: DET });
  const sent = await post('/runs', fields);
  assert.equal(sent.status, 303);
  const run = store.get(runId(requestOf(fields), DET))!;
  assert.equal(sent.headers.get('location'), `/runs/${run.id}`);
  assert.deepEqual([run.engine, run.model, run.stage, run.target, run.verifyDb, run.hash], ['playwright', undefined, undefined, TEST_URL, true, sha('det')]);

  passNext(store);
  assert.equal(scenarioState(STAGED[0], store.list()).next, 'complete');
  assert.equal((await post('/runs', fields)).status, 303, 'the same form after the run passed');
  assert.equal(store.list().length, 3);
  const midsceneUnderSameKey = midscene({ casePath: DET, requestId: requestOf(fields) });
  assert.equal((await post('/runs', midsceneUnderSameKey)).status, 409);
  assert.equal(store.list().length, 3);
});

test('engine=playwright refuses visual, unplanned, early, useless and archived cases, a model, another target, no DB check and mixed forms', async t => {
  const { store, post } = staged(t);
  const refused = async (fields: string[][], status: number, message?: RegExp) => {
    const response = await post('/runs', fields);
    assert.equal(response.status, status, JSON.stringify(fields.filter(([name]) => name !== 'csrf')));
    if (message) assert.match(await response.text(), message);
  };
  await refused(deterministic({ casePath: 'cases/visual.yaml' }), 409, /este vizual/);
  await refused(deterministic({ casePath: 'cases/old.yaml' }), 409, /nu are test Playwright/);
  await refused(deterministic({ casePath: DET }), 409, /etapele Midscene/);
  await qualify(post, store, DET);
  const before = store.list().length;
  store.setUseless(DET, true);
  await refused(deterministic({ casePath: DET }), 409, /marcat inutil/);
  store.setUseless(DET, false);
  store.setGroups([DET], { zone: ARCHIVE, group: '' });
  await refused(deterministic({ casePath: DET }), 409, /în Arhivă/);
  store.setGroups([DET], null);

  await refused(deterministic({ casePath: DET, model: LARGE }), 400);
  await refused(deterministic({ casePath: DET, target: '' }), 400);
  await refused(deterministic({ casePath: DET, verifyDb: 'false' }), 400);
  await refused(deterministic({ casePath: DET, engine: 'midscene' }), 400);
  await refused(deterministic({ casePath: DET, engine: ['playwright', 'playwright'] }), 400);
  await refused(deterministic({ casePath: [DET, 'cases/visual.yaml'] }), 409, /este vizual/);
  await refused(everyReady().concat([['casePath', DET]]), 400);
  await refused(everyReady().filter(([name]) => name !== 'engine'), 400);
  await refused(everyReady().map(([name, value]) => [name, name === 'playwrightAll' ? '2' : value]), 400);
  await refused(everyReady({ parentId: 'p' }), 400);
  assert.equal(store.list().length, before);
  assert.equal(store.list().some((run) => run.engine), false);
});

test('playwrightAll=1 queues every case ready for Playwright and nothing else; with none ready it queues nothing', async t => {
  const { store, post } = staged(t);
  assert.equal((await post('/runs', everyReady())).status, 409);
  for (const path of [DET, 'cases/det-two.yaml', 'cases/visual.yaml']) await qualify(post, store, path);
  store.setUseless('cases/det-two.yaml', true);
  const fields = everyReady();
  assert.equal((await post('/runs', fields)).status, 303);
  assert.deepEqual(store.batch(requestOf(fields)).map((run) => [run.casePath, run.engine]), [[DET, 'playwright']]);
});

test('playwrightAll=1 skips a case whose Playwright run is already queued, a full chain continuation included, and queues the other', async t => {
  const { store, post } = staged(t);
  await qualify(post, store, 'cases/det-two.yaml');
  assert.equal((await post('/runs', withMode('full', { casePath: DET }))).status, 303);
  passNext(store);
  passNext(store);
  const pending = store.list().find((run) => run.casePath === DET && run.engine === 'playwright')!;
  assert.deepEqual([pending.status, pending.mode, pending.continuedFrom !== undefined], ['queued', 'full', true]);

  const fields = everyReady();
  assert.equal((await post('/runs', fields)).status, 303);
  assert.deepEqual(store.batch(requestOf(fields)).map((run) => [run.casePath, run.engine]), [['cases/det-two.yaml', 'playwright']]);
});

test('a Playwright run reruns only as Playwright; a Midscene rerun of a staged case takes the stage the case needs now', async t => {
  const { store, post } = staged(t);
  await qualify(post, store, DET);
  const largeId = store.list().find((run) => run.stage === 'large')!.id;
  const launch = deterministic({ casePath: DET });
  await post('/runs', launch);
  const parent = runId(requestOf(launch), DET);
  passNext(store);

  const downgrade = await post(`/runs/${parent}/rerun`, midscene({ casePath: DET, parentId: parent }));
  assert.equal(downgrade.status, 400);
  assert.match(await downgrade.text(), /tot cu Playwright/);
  const again = deterministic({ casePath: DET, parentId: parent });
  assert.equal((await post(`/runs/${parent}/rerun`, again.filter(([name]) => name !== 'verifyDb'))).status, 303);
  const child = store.get(runId(requestOf(again), DET));
  assert.deepEqual([child?.engine, child?.parentId, child?.verifyDb, child?.model], ['playwright', parent, true, undefined]);
  passNext(store);

  const rerun = midscene({ casePath: DET, parentId: largeId });
  assert.equal((await post(`/runs/${largeId}/rerun`, rerun)).status, 303);
  assert.deepEqual([store.get(runId(requestOf(rerun), DET))?.stage, store.get(runId(requestOf(rerun), DET))?.model], ['small', SMALL]);
});

test('GET /cases/playwright downloads the spec of a case ready for Playwright; unknown, visual and early cases get none', async t => {
  const { store, post, get } = staged(t);
  assert.equal((await get('/cases/playwright?case=cases%2Fmissing.yaml')).status, 404);
  assert.equal((await get('/cases/playwright?case=cases%2Fvisual.yaml')).status, 409);
  assert.equal((await get('/cases/playwright?case=cases%2Fdet.yaml')).status, 409);
  await qualify(post, store, DET);
  const spec = await get('/cases/playwright?case=cases%2Fdet.yaml');
  assert.equal(spec.status, 200);
  assert.match(spec.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(spec.headers.get('content-disposition'), 'attachment; filename="det.spec.ts"');
  assert.equal(await spec.text(), playwrightSpec(DET, sha('det')));
});

test('/runs and a run page propose the small stage when the large pass is off the page or archived, and POST accepts it', async t => {
  const { store, post, get } = staged(t);
  assert.equal((await post('/runs', midscene({ casePath: DET }))).status, 303);
  const large = passNext(store);
  // 49 newer runs of another case push the large pass to page 2; the small run below stays on page 1.
  for (let i = 0; i < 49; i++) {
    store.importRun({ id: `old-${i}`, casePath: 'cases/old.yaml', title: 'Old', status: 'passed', queuedAt: new Date().toISOString(), model: SMALL });
  }
  assert.equal((await post('/runs', midscene({ casePath: DET }))).status, 303);
  const small = store.claim(TEST_URL)!;
  store.finish({ ...small, status: 'failed', actualModel: small.model, endedAt: new Date().toISOString() });
  const proposed = async (path: string) => {
    const html = await (await get(path)).text();
    return new RegExp(`action="/runs/${small.id}/rerun" class="direct">[\\s\\S]*?name="model" value="([^"]+)"`).exec(html)?.[1];
  };
  assert.equal(await proposed('/runs'), SMALL, 'large pass on page 2');
  assert.equal(store.archiveIds([large.id]), 1);
  assert.equal(await proposed('/runs'), SMALL, 'large pass archived');
  assert.equal(await proposed(`/runs/${small.id}`), SMALL, 'run page');
  assert.match(await (await get(`/runs/${small.id}/rerun`)).text(), new RegExp(`name="model" value="${SMALL}"`));

  const rerun = midscene({ casePath: DET, parentId: small.id, model: SMALL });
  assert.equal((await post(`/runs/${small.id}/rerun`, rerun)).status, 303);
  assert.equal(store.get(runId(requestOf(rerun), DET))?.stage, 'small');
});

test('a saved model of the stage class the console no longer offers is refused and nothing queued; one of the other class gives way', async t => {
  const { store, post } = staged(t);
  store.setPolicies([DET], { runModel: 'sub/glm-5.3-flash' });
  const large = await post('/runs', midscene({ casePath: DET }));
  assert.equal(large.status, 303);
  assert.equal(passNext(store).model, LARGE);

  const refused = await post('/runs', midscene({ casePath: DET }));
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Modelul pentru cases\/det\.yaml nu este disponibil/);
  // stageModel gives '' instead of another small model, so an explicit one is not the case's model.
  const explicit = await post('/runs', midscene({ casePath: DET, model: SMALL }));
  assert.equal(explicit.status, 400);
  assert.match(await explicit.text(), /Modelul ales nu e modelul din setările cazurilor/);
  assert.equal(store.list().length, 1);
});

// Explicit modes, posted as the console page posts them: model=auto, app-test, verifyDb=true.
const GLM = 'sub/glm-5.3-flash';
const withMode = (mode: string | string[], fields: Fields = {}) => midscene({ mode, verifyDb: 'true', ...fields });

test('mode large queues the large stage marked large; mode small queues small once large passed on this version', async t => {
  const { store, post } = staged(t);
  const large = withMode('large', { casePath: DET });
  const sent = await post('/runs', large);
  assert.equal(sent.status, 303);
  const run = store.get(runId(requestOf(large), DET))!;
  assert.equal(sent.headers.get('location'), `/runs/${run.id}`);
  assert.deepEqual([run.stage, run.model, run.mode, run.chain, run.engine], ['large', LARGE, 'large', undefined, undefined]);

  passNext(store);
  const small = withMode('small', { casePath: DET });
  assert.equal((await post('/runs', small)).status, 303);
  const next = store.get(runId(requestOf(small), DET))!;
  assert.deepEqual([next.stage, next.model, next.mode, next.chain], ['small', SMALL, 'small', undefined]);
});

test('mode large and full start over at large after both stages passed, with the saved model of the large class', async t => {
  const { store, post } = setup(t, [TEST_URL], undefined, STAGED, [ASTRA, LARGE, SMALL]);
  await qualify(post, store, DET);
  for (const mode of ['large', 'full']) {
    const fields = withMode(mode, { casePath: DET });
    assert.equal((await post('/runs', fields)).status, 303, mode);
    const run = store.get(runId(requestOf(fields), DET))!;
    assert.deepEqual([run.stage, run.model, run.mode], ['large', LARGE, mode]);
    passNext(store);
  }
  store.setPolicies(['cases/det-two.yaml'], { runModel: ASTRA });
  const saved = withMode('large', { casePath: 'cases/det-two.yaml' });
  assert.equal((await post('/runs', saved)).status, 303);
  const astra = store.get(runId(requestOf(saved), 'cases/det-two.yaml'));
  assert.deepEqual([astra?.stage, astra?.model], ['large', ASTRA]);
});

test('mode full freezes each case chain, Playwright only for a deterministic one, and opens the scenario or the run list', async t => {
  const { store, post } = staged(t);
  const both = withMode('full', { casePath: [DET, 'cases/visual.yaml'] });
  const sent = await post('/runs', both);
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.get('location'), '/runs');
  assert.deepEqual(store.batch(requestOf(both)).map((run) => [run.casePath, run.stage, run.model, run.mode, run.chain, run.target, run.verifyDb]), [
    [DET, 'large', LARGE, 'full', { smallModel: SMALL, playwright: true }, TEST_URL, true],
    ['cases/visual.yaml', 'large', LARGE, 'full', { smallModel: SMALL, playwright: false }, TEST_URL, true],
  ]);

  const one = await post('/runs', withMode('full', { casePath: 'cases/det-two.yaml' }));
  assert.equal(one.status, 303);
  assert.equal(one.headers.get('location'), '/cases?case=cases%2Fdet-two.yaml');
});

test('mode playwright queues the engine=playwright run: no model, no stage and no mode on it', async t => {
  const { store, post } = staged(t);
  await qualify(post, store, DET);
  const fields = withMode('playwright', { casePath: DET });
  const sent = await post('/runs', fields);
  assert.equal(sent.status, 303);
  const run = store.get(runId(requestOf(fields), DET))!;
  assert.equal(sent.headers.get('location'), `/runs/${run.id}`);
  assert.deepEqual([run.engine, run.model, run.stage, run.mode, run.chain, run.verifyDb], ['playwright', undefined, undefined, undefined, undefined, true]);
});

test('a resent full form compares only its roots, with mode and chain; another mode or small model under its key is refused', async t => {
  const { store, post } = setup(t, [TEST_URL], undefined, STAGED, [LARGE, SMALL, GLM]);
  const fields = withMode('full', { casePath: DET });
  assert.equal((await post('/runs', fields)).status, 303);
  passNext(store);
  // finish queued the chain's next run in the same batch.
  assert.deepEqual(store.batch(requestOf(fields)).map((run) => [run.stage, run.continuedFrom === undefined]), [['large', true], ['small', false]]);
  assert.equal((await post('/runs', fields)).status, 303, 'the same form while the chain goes on');
  assert.equal(store.list().length, 2);

  const asLarge = await post('/runs', fields.map(([name, value]) => [name, name === 'mode' ? 'large' : value]));
  assert.equal(asLarge.status, 409);
  assert.match(await asLarge.text(), /trimis deja cu alte alegeri/);
  const plain = await post('/runs', fields.filter(([name]) => name !== 'mode'));
  assert.equal(plain.status, 409, 'the same key without mode');
  store.setPolicies([DET], { runModel: GLM });
  const otherSmall = await post('/runs', fields);
  assert.equal(otherSmall.status, 409, 'the small model of the chain changed since');
  assert.match(await otherSmall.text(), /trimis deja cu alte alegeri/);
  assert.equal(store.list().length, 2);
});

test('a mode refuses other fields, a model, another target or DB choice, unstaged, nested, inactive and early cases, and queues nothing', async t => {
  const NESTED = 'cases/e2e/det.yaml';
  const catalog = [...STAGED, { path: NESTED, title: 'Nested', tags: [], hash: sha('nested'), playwright: true }];
  const { store, post } = setup(t, [TEST_URL, 'T2'], undefined, catalog, [LARGE, SMALL]);
  const refused = async (fields: string[][], status: number, message?: RegExp, path = '/runs') => {
    const response = await post(path, fields);
    assert.equal(response.status, status, JSON.stringify(fields.filter(([name]) => name !== 'csrf')));
    if (message) assert.match(await response.text(), message);
  };
  await refused(withMode('medium', { casePath: DET }), 400);
  await refused(withMode('', { casePath: DET }), 400);
  await refused(withMode(['large', 'large'], { casePath: DET }), 400);
  await refused(withMode('playwright', { casePath: DET, engine: 'playwright' }), 400, /nu se amestecă/);
  await refused(withMode('large', { casePath: DET, parentId: 'p' }), 400, /nu se amestecă/);
  await refused(withMode('large', { casePath: DET }), 400, /nu se amestecă/, '/runs/missing/rerun');
  await refused(withMode('playwright', { casePath: DET, playwrightAll: '1' }), 400, /nu se amestecă/);
  await refused(withMode('large', { casePath: DET, model: LARGE }), 400, /model=auto/);
  for (const mode of ['full', 'playwright']) {
    await refused(withMode(mode, { casePath: DET, target: '' }), 400, /app-test/);
    await refused(withMode(mode, { casePath: DET, target: 'T2' }), 400, /app-test/);
    await refused(withMode(mode, { casePath: DET, verifyDb: 'false' }), 400, /verifyDb=true/);
    await refused(withMode(mode, { casePath: DET }).filter(([name]) => name !== 'verifyDb'), 400, /verifyDb=true/);
  }
  await refused(withMode('large', { casePath: 'cases/old.yaml' }), 409, /nu e un scenariu de calificare/);
  await refused(withMode('full', { casePath: NESTED }), 409, /nu e un scenariu de calificare/);
  await refused(withMode('large', { casePath: [DET, 'cases/old.yaml'] }), 409, /cases\/old\.yaml nu e un scenariu/);
  await refused(withMode('small', { casePath: DET }), 409, /etapa mare/);
  await refused(withMode('playwright', { casePath: DET }), 409, /etapele Midscene/);
  store.setUseless(DET, true);
  await refused(withMode('full', { casePath: DET }), 409, /marcat inutil/);
  store.setUseless(DET, false);
  store.setGroups([DET], { zone: ARCHIVE, group: '' });
  await refused(withMode('large', { casePath: DET }), 409, /în Arhivă/);
  assert.deepEqual(store.list(), []);
});

test('mode full needs its small model offered now: without one it queues nothing, while mode large still runs', async t => {
  const { store, post } = setup(t, [TEST_URL], undefined, STAGED, [LARGE]);
  const full = await post('/runs', withMode('full', { casePath: DET }));
  assert.equal(full.status, 409);
  assert.match(await full.text(), /Modelul pentru cases\/det\.yaml nu este disponibil/);
  assert.deepEqual(store.list(), []);
  assert.equal((await post('/runs', withMode('large', { casePath: DET }))).status, 303);
});

test('the adapter may not name a mode, with its token or the console csrf; without mode it still launches', async t => {
  const { state, store, post } = staged(t);
  const token = automationToken(state);
  const adapter = await post('/runs', withMode('large', { casePath: DET, csrf: token }), mcp);
  assert.equal(adapter.status, 403);
  assert.match(await adapter.text(), /doar din pagina consolei/);
  assert.equal((await post('/runs', withMode('large', { casePath: DET }), { 'x-midscene-client': 'browser' })).status, 403);
  assert.deepEqual(store.list(), []);
  assert.equal((await post('/runs', midscene({ casePath: DET, csrf: token }), mcp)).status, 303);
});

test('a full chain never overlaps another queued or running run of its case; plain runs still may', async t => {
  const { store, post } = staged(t);
  const VISUAL = 'cases/visual.yaml';
  assert.equal((await post('/runs', midscene({ casePath: DET }))).status, 303);
  assert.equal((await post('/runs', midscene({ casePath: DET }))).status, 303, 'two plain runs of a case, as before');
  const behindPlain = await post('/runs', withMode('full', { casePath: [VISUAL, DET] }));
  assert.equal(behindPlain.status, 409);
  assert.match(await behindPlain.text(), /cases\/det\.yaml are deja o rulare/);
  passNext(store);
  passNext(store);

  const chain = withMode('full', { casePath: VISUAL });
  assert.equal((await post('/runs', chain)).status, 303);
  assert.equal((await post('/runs', midscene({ casePath: VISUAL }))).status, 409, 'a plain run behind a queued full');
  const root = store.claim(TEST_URL)!;
  assert.equal((await post('/runs', withMode('large', { casePath: VISUAL }))).status, 409, 'a mode behind a running full');
  // finish queues the chain's small run.
  store.finish({ ...root, status: 'passed', actualModel: root.model, endedAt: new Date().toISOString() });
  assert.equal((await post('/runs', midscene({ casePath: VISUAL }))).status, 409, 'a plain run behind the next run of the chain');
  passNext(store);
  assert.equal((await post('/runs', midscene({ casePath: VISUAL }))).status, 303, 'free again once the chain ended');
});

test('Portal local runs from the group or MCP without claiming a shared target', async t => {
  const local = ['shared', 'cold'].map(name => ({
    path: 'cases/local/invitation-' + name + '.ts', title: name, tags: ['zona:Portal local', 'grup:Invitații'], hash: 'a'.repeat(64),
  }));
  const cases = [...local, { path: 'cases/a.yaml', title: 'A', tags: [], hash: 'b'.repeat(64) }];
  const { get, post, store } = setup(t, [TEST_URL], undefined, cases, []);
  const html = await (await get('/cases?zone=Portal+local&group=Invita%C8%9Bii')).text();
  assert.ok(html.includes('Playwright local'));
  assert.ok(html.includes('data-group-run'));
  assert.ok(!html.includes('Rulează E2E ·'));
  const casePath = local.map(entry => entry.path);
  assert.equal((await post('/runs', form({ casePath, model: 'auto', verifyDb: 'false' }))).status, 409);
  assert.equal((await post('/runs', form({ casePath, model: 'auto', target: 'other' }))).status, 400);
  assert.equal((await post('/runs', form({ casePath, model: 'auto' }))).status, 303);
  assert.equal(store.claim(TEST_URL), undefined);
  for (const path of casePath) {
    const run = store.claim('portal-local')!;
    assert.equal(run.casePath, path);
    assert.equal(run.engine, 'playwright');
    assert.equal(run.model, undefined);
    assert.deepEqual(run.requiredReviewModels, []);
    assert.equal(run.verifyDb, true);
    store.finish({ ...run, status: 'passed', endedAt: new Date().toISOString() });
  }
  assert.equal((await post('/runs', form({ casePath, model: 'auto', engine: 'playwright', target: TEST_URL }))).status, 303);
  assert.equal(store.claim(TEST_URL), undefined);
  assert.equal(store.claim('portal-local')?.engine, 'playwright');
});

test('portal-local never takes an auto-targeted Midscene run', async t => {
  const { post, store } = setup(t);
  assert.equal((await post('/runs', form())).status, 303);
  assert.equal(store.claim('portal-local'), undefined);
  assert.ok(store.claim('T1'));
});

// Explicit opt-in. The regular offline suite needs neither an app build nor the infrastructure checkout.
if (process.env.MSQA_INVITATION_E2E === '1') test('local portal group from Chromium to chat and history', async t => {
  const { chromium } = await import('playwright');
  const { invitations, LOCAL } = await import('./invitations.ts');
  const { execute } = await import('./runner.ts');
  const cases = invitations();
  const { runArtifacts, videos } = await import('./screenshots.ts');
  assert.equal(cases.filter(c => !c.error).length, 8);
  const { get, post, store, dir, state } = setup(t, [TEST_URL], undefined, cases, []);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const base = 'http://' + HOST;
  const groups = ['Portal+local&group=Invita%C8%9Bii', 'Portal+local&group=Acces', 'Portal+local&group=Clien%C8%9Bi', 'Admin+local&group=Roluri'];
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (req.method() === 'POST' && url.pathname === '/runs') {
      const answer = await post('/runs', [...new URLSearchParams(req.postData()!)]);
      return route.fulfill({ status: answer.status === 303 ? 204 : answer.status });
    }
    if (!req.isNavigationRequest()) return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: await (await get(url.pathname + url.search)).text() });
  });
  for (const group of groups) {
    await page.goto(base + '/cases?zone=' + group);
    const posted = page.waitForResponse(r => r.request().method() === 'POST');
    await page.locator('[data-group-run]').click();
    assert.equal((await posted).status(), 204);
  }
  assert.equal(store.list().length, cases.length);
  assert.equal(store.claim(TEST_URL), undefined);
  for (const entry of cases) {
    const claimed = store.claim(LOCAL)!;
    const run = await execute(claimed, dir, new AbortController().signal);
    store.finish(run);
    assert.equal(run.status, 'passed', run.casePath + ' ' + run.error);
    const saved = store.get(run.id)!;
    const media = runArtifacts(state.roots, saved);
    const clips = videos(state.roots, saved);
    assert.equal(media.steps.length, saved.steps?.length);
    assert.ok(media.steps.every(step => step.shots?.length === 1), run.casePath);
    assert.ok(clips.length > 0, run.casePath);
    for (const {file} of clips) {
      const video = await get('/runs/' + run.id + '/videos/' + file);
      assert.equal(video.headers.get('content-type'), 'video/webm');
      assert.ok((await video.arrayBuffer()).byteLength > 1024);
    }
    for (const {file} of media.screenshots) {
      const shot = await get('/runs/' + run.id + '/screenshots/' + file);
      assert.equal(shot.headers.get('content-type'), 'image/png');
      assert.ok((await shot.arrayBuffer()).byteLength > 1024);
    }
    const detail = await get('/cases?case=' + encodeURIComponent(entry.path));
    assert.ok((await detail.text()).includes('Rulează local cu Playwright'));
  }
  const batches = new Set(store.list().map(run => run.batchId));
  assert.equal(batches.size, groups.length);
  for (const batch of batches) {
    const status = await (await get('/automation?batchId=' + batch, mcp)).json();
    assert.equal(status.counts.passed, store.list().filter(run => run.batchId === batch).length);
    assert.equal(status.done, true);
    assert.equal(status.engine, 'playwright');
  }
  await page.goto(base + '/cases');
  const all = page.waitForResponse(r => r.request().method() === 'POST');
  await page.locator('#local-all button').click();
  assert.equal((await all).status(), 204);
  assert.equal(store.claim(TEST_URL), undefined);
  assert.deepEqual(store.list().filter(r => r.status === 'queued' && r.target === LOCAL).map(r => r.casePath).sort(),
    cases.map(c => c.path).sort());
});
