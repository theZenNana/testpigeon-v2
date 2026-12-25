import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import { ConsoleState, consoleRoutes } from './http.ts';
import { ARCHIVE } from './categories.ts';
import * as client from './mcp-client.ts';
import * as Effect from 'effect/Effect';
import { reviewNext } from './reviews.ts';
import { openStore, scenarioState } from './store.ts';
import { site } from './site.ts';
import { LUNA, TRIAGE } from './models.ts';
import { TEST_URL } from './views.ts';

import * as FetchHttpClient from 'effect/http/FetchHttpClient';

const native = 'cases/example.yaml';
const ported = 'cases/e2e/catalog/t002.yaml';
const evaluation = 'cases/eval/a.yaml';
const haiku = 'claude-haiku-5-5';
// A second LiteLLM model: native cases never run with agent-run models such as Haiku.
const glm = 'sub/glm-5.3-flash';
const visual = 'cases/visual.yaml';
const astra = 'sub/gpt-6-astra';
// The large stage's model when the case names none; Astra is offered too and never stands in for it.
const opus = 'claude-opus-5-5';

// playwright: native gets a deterministic E2E stage, visual joins without one; both then run Midscene large, then small.
function setup(t: TestContext, { playwright = false } = {}) {
  const store = openStore(':memory:');
  const csrf = 'private-test-csrf';
  const staged = new Map<string, boolean>(playwright ? [[native, true], [visual, false]] : []);
  const cases = [native, ported, evaluation, 'cases/hidden.yaml', 'cases/broken.yaml', ...(playwright ? [visual] : [])].map(path => ({
    path, tags: ['zona:Probe'], hash: sha(path), title: 'Test ' + path, error: path.includes('broken') ? 'invalid' : undefined,
    ...(staged.has(path) && { playwright: staged.get(path) }),
  }));
  store.setUseless('cases/hidden.yaml', true);
  const state = ConsoleState.of({
    dir: '.', store, csrf, roots: [], targets: [TEST_URL], port: 7419, models: playwright ? [astra, opus, LUNA] : [LUNA, haiku, glm],
    key: Buffer.alloc(32), cases: () => cases,
  });
  const app = HttpRouter.toWebHandler(consoleRoutes.pipe(Layer.provideMerge(Layer.succeed(ConsoleState, state))), { disableLogger: true });
  const origin = 'http://127.0.0.1:7419';
  const send = async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    const headers = new Headers(req.headers);
    headers.set('host', '127.0.0.1:7419');
    return app.handler(new Request(origin + new URL(url).pathname + new URL(url).search, {
      method: req.method, headers, body: req.body ? await req.text() : undefined,
    }));
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(
    Effect.provideService(FetchHttpClient.Fetch, (url, init) => send(String(url), init)),
  ));
  const listCases = (input: Parameters<typeof client.listCases>[0]) => run(client.listCases(input));
  const startBatch = (input: Parameters<typeof client.startBatch>[0]) => run(client.startBatch(input));
  const batchStatus = (input: Parameters<typeof client.batchStatus>[0]) => run(client.batchStatus(input));
  const caseReview = (input: Parameters<typeof client.caseReview>[0]) => run(client.caseReview(input));
  const caseCorrection = (input: Parameters<typeof client.caseCorrection>[0]) => run(client.caseCorrection(input));
  t.after(async () => { await app.dispose(); store.close(); });
  return { store, state, cases, csrf, origin, send, listCases, startBatch, batchStatus, caseReview, caseCorrection };
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('night batch runs each case with its own model and waits for every mandatory global opinion', async t => {
  const { store, csrf, origin, send, listCases, startBatch, batchStatus } = setup(t);
  const global = ['fable', 'gpt-6-astra'];
  // Stdio clients started before requiredModel still decode a top-level defaultModel.
  const defaultModel = async () => (await (await send(origin + '/automation', { headers: { origin, 'x-midscene-client': 'stdio' } })).json()).defaultModel;
  for (const [saved, effective] of [[glm, glm], ['gone-model', ''], [undefined, LUNA]] as const) {
    store.setDefaults(saved, global);
    assert.equal(await defaultModel(), effective, String(saved));
  }
  const catalog = await listCases({});
  assert.equal(JSON.stringify(catalog).includes(csrf), false);
  assert.deepEqual(catalog.cases.map(c => [c.path, c.requiredModel, c.requiredReviewModels]), [[native, LUNA, global]]);
  // all=true no longer reaches the archived port, so the mixed batch names both cases.
  const input = { cases: [native, ported], requestId: catalog.requestId };
  const batch = await startBatch(input);
  const { batchId } = batch;
  assert.equal(batch.model, 'mixed');
  assert.deepEqual(Object.fromEntries(store.batch(batchId).map(run => [run.casePath, run.model])), { [native]: LUNA, [ported]: haiku });
  assert.equal(batch.requiredReviewCount, 2, 'the global reviewers are mandatory too');
  assert.deepEqual(batch.requiredReviewModels, global);
  assert.deepEqual(await startBatch(input), batch);
  await assert.rejects(startBatch({ requestId: batchId, cases: [native] }), /conflict/);
  assert.equal(store.list().length, 2);
  assert.equal(store.listRuns({ q: batchId }).total, 2);
  assert.equal((await batchStatus({ batchId })).counts.queued, 2);
  store.finish({ ...store.claim(TEST_URL)!, status: 'passed' });
  const second = store.claim(TEST_URL)!;
  store.finish({ ...second, status: 'failed', error: 'Loading 20 s\nuser@test.example' });
  assert.equal(store.listRuns({ q: batchId, review: 'pending' }).total, 1);
  const pending = await batchStatus({ batchId });
  assert.equal(pending.done, false);
  assert.equal(pending.unverified, 1);
  assert.equal(pending.failures.length, 1);
  assert.equal(pending.failures[0].reason, 'Loading 20 s [email]');
  assert.deepEqual(pending.failures[0].requiredReviewModels, global);
  const seen: string[] = [];
  const review = () => reviewNext(store, [], new AbortController().signal, async model => {
    seen.push(model);
    return { traceId: randomUUID(), text: JSON.stringify({ status: model === 'fable' ? 'confirmed' : 'unclear', body: 'Test.' }) };
  });
  assert.equal(await review(), true);
  assert.equal((await batchStatus({ batchId })).reviews.pending, 1);
  assert.equal(await review(), true);
  assert.equal(await review(), false);
  assert.deepEqual(seen.sort(), global);
  const final = await batchStatus({ batchId });
  assert.equal(final.reviews.attention, 1);
  assert.equal(final.unverified, 0);
  assert.equal(final.stoppedUnverified, false);
  assert.equal(final.failures[0].answers, 2);
  assert.equal(final.failures[0].opinions.length, 2);
  assert.equal(final.counts.failed, 1);
  assert.equal(final.done, true);
  assert.equal(store.listRuns({ q: batchId, review: 'attention' }).total, 1);
  assert.equal(store.get(second.id)?.status, 'failed');
  assert.deepEqual(await startBatch(input), batch);
  assert.equal(store.list().length, 2);
});

test('selection is explicit and atomic, and an explicit model must match the policy of every case', async t => {
  const { store, state, listCases, startBatch, batchStatus } = setup(t);
  const { requestId } = await listCases({ q: 'T002' });
  for (const invalid of [{}, { cases: [] }, { cases: [native, evaluation] }, { cases: [native, native] },
    { cases: [native], all: true }, { all: true, group: 'A' }, { zone: 'missing' }, { cases: ['cases/hidden.yaml'] }]) {
    await assert.rejects(startBatch({ requestId, ...invalid }), JSON.stringify(invalid));
  }
  // An explicit model is a check, never a choice: it must equal the model of every selected case.
  for (const invalid of [{ cases: [ported], model: LUNA }, { cases: [native], model: haiku },
    { cases: [native, ported], model: LUNA }, { cases: [native, ported], model: haiku }, { all: true, model: 'unknown' }]) {
    await assert.rejects(startBatch({ requestId, ...invalid }), /model nu se potrivește/);
  }
  await assert.rejects(batchStatus({ batchId: requestId }), /necunoscut/);
  await assert.rejects(listCases({ offset: -1 }));
  assert.equal(store.list().length, 0);
  assert.equal((await startBatch({ requestId, cases: [native], model: LUNA })).model, LUNA);
  store.finish({ ...store.claim(TEST_URL)!, status: 'error', blocked: true });
  // The port went to the archive zone, so only the native case is left in Probe.
  const zone = await startBatch({ requestId: randomUUID(), zone: 'Probe' });
  assert.deepEqual([zone.count, zone.model], [1, LUNA]);
  assert.equal((await batchStatus(zone)).blocked, true);
  store.setPolicies([native], { reviews: null, runModel: glm });
  await assert.rejects(startBatch({ requestId: randomUUID(), cases: [native], model: LUNA }));
  assert.equal((await startBatch({ requestId: randomUUID(), cases: [native] })).model, glm);
  // A case rule no available model satisfies stops the batch; Haiku never stands in for it.
  store.setPolicies([native], { runModel: haiku });
  await assert.rejects(startBatch({ requestId: randomUUID(), cases: [native] }), /niciun model/);
  store.setPolicies([native], { runModel: null });
  store.setDefaults(glm, []);
  await assert.rejects(startBatch({ requestId: randomUUID(), all: true, model: LUNA }));
  const same = await startBatch({ requestId: randomUUID(), all: true, model: glm });
  assert.deepEqual([same.model, same.models], [glm, [glm]]);
  state.targets.length = 0;
  await assert.rejects(startBatch({ requestId: randomUUID(), all: true }), /app-test/);
});

test('the archive stays out of the plain list and all=true, but its zone, a search and explicit paths still reach it', async t => {
  const { store, cases, origin, send, listCases, startBatch } = setup(t);
  const manual = 'cases/manual.yaml';
  cases.push({ path: manual, tags: ['zona:Probe'], hash: sha(manual), title: 'Test ' + manual, error: undefined });
  store.setGroups([manual], { zone: ARCHIVE, group: '' });
  // No available model runs it: all=true would fail with "niciun model" if it still selected this case.
  store.setPolicies([manual], { runModel: haiku });
  const old = await (await send(origin + '/automation', { headers: { origin, 'x-midscene-client': 'stdio' } })).json();
  assert.deepEqual(old.cases.map((c: { path: string }) => c.path), [native], 'an older stdio client sees only active cases');
  const active = await listCases({});
  assert.deepEqual([active.cases.map(c => c.path), active.totalEligible], [[native], 1]);
  assert.deepEqual((await listCases({ zone: ARCHIVE })).cases.map(c => [c.path, c.requiredModel]), [[ported, haiku], [manual, '']]);
  assert.deepEqual((await listCases({ q: 'T002' })).cases.map(c => c.path), [ported]);
  const all = await startBatch({ requestId: randomUUID(), all: true });
  assert.deepEqual(store.batch(all.batchId).map(run => run.casePath), [native]);
  const explicit = await startBatch({ requestId: randomUUID(), cases: [ported] });
  assert.deepEqual([explicit.count, explicit.model], [1, haiku]);
});

test('midscene_case_review only reads, and a queued run keeps the reviewers and model frozen at enqueue', async t => {
  const { store, caseReview, listCases, startBatch, batchStatus } = setup(t);
  const models = ['gpt-6-astra', 'fable'];
  store.setDefaults(undefined, ['claude-opus-5-5']);
  store.setPolicies([native], { reviews: models });
  assert.deepEqual(await caseReview({ casePath: native }), { casePath: native, hash: sha(native), models, requiredModel: LUNA });
  assert.deepEqual(await caseReview({ casePath: ported }),
    { casePath: ported, hash: sha(ported), models: ['claude-opus-5-5'], requiredModel: haiku });
  // An older client's models parameter changes nothing.
  assert.deepEqual((await caseReview({ casePath: native, models: [] } as never)).models, models);
  for (const casePath of [evaluation, 'cases/hidden.yaml', 'cases/broken.yaml', 'cases/missing.yaml']) {
    await assert.rejects(caseReview({ casePath }), casePath);
  }
  assert.equal(store.list().length, 0);
  const catalog = await listCases({ q: native });
  assert.deepEqual(catalog.cases[0].requiredReviewModels, models);
  const input = { requestId: catalog.requestId, cases: [native] };
  const batch = await startBatch(input);
  assert.equal(batch.model, LUNA);
  assert.equal(batch.requiredReviewCount, 1);
  assert.deepEqual(batch.requiredReviewModels, models);
  store.setPolicies([native], { reviews: null });
  store.setDefaults(undefined, []);
  assert.deepEqual(await startBatch(input), batch);
  store.setPolicies([native], { runModel: glm });
  const run = store.claim(TEST_URL)!;
  assert.equal(run.model, LUNA);
  store.finish({ ...run, requiredReviewModels: [], status: 'failed', error: 'Test failure' });
  const seen: string[] = [];
  const review = () => reviewNext(store, [], new AbortController().signal, async model => {
    seen.push(model);
    return { traceId: randomUUID(), text: JSON.stringify({ status: 'confirmed', body: 'Verdict confirmat.' }) };
  });
  assert.ok(await review());
  const partial = await batchStatus(batch);
  assert.equal(partial.done, false);
  assert.equal(partial.unverified, 1);
  assert.equal(partial.failures[0].answers, 1);
  assert.deepEqual(partial.failures[0].requiredReviewModels, models);
  assert.ok(await review());
  assert.equal(await review(), false);
  assert.deepEqual(seen.sort(), [...models].sort());
  const final = await batchStatus(batch);
  assert.equal(final.reviews.validated, 1);
  assert.equal(final.unverified, 0);
  assert.equal(final.failures[0].answers, 2);
  assert.equal(final.counts.failed, 1);
  assert.ok(final.done);
  store.setDefaults(undefined, ['claude-opus-5-5']);
  const inherited = await startBatch({ requestId: randomUUID(), cases: [native] });
  assert.equal(inherited.requiredReviewCount, 1, 'the inherited global reviewer is mandatory');
  assert.deepEqual(inherited.requiredReviewModels, ['claude-opus-5-5']);
  store.setPolicies([native], { reviews: [] });
  store.finish({ ...store.claim(TEST_URL)!, status: 'error' });
  assert.equal(store.claimReview()?.model, 'claude-opus-5-5');
  const off = await startBatch({ requestId: randomUUID(), cases: [native] });
  assert.deepEqual([off.requiredReviewCount, off.requiredReviewModels], [0, undefined]);
});

test('verifyDb is true unless midscene_run sends false, start and status report it, and a requestId keeps its mode', async t => {
  const { store, listCases, startBatch, batchStatus } = setup(t);
  const { requestId } = await listCases({});
  const on = await startBatch({ requestId, cases: [native] });
  assert.equal(on.verifyDb, true);
  assert.equal(store.batch(requestId)[0].verifyDb, true, 'an absent verifyDb is stored as true');
  assert.equal((await batchStatus(on)).verifyDb, true);
  await assert.rejects(startBatch({ requestId, cases: [native], verifyDb: false }), /conflict/);

  const off = await startBatch({ requestId: randomUUID(), cases: [native, ported], verifyDb: false });
  assert.equal(off.verifyDb, false);
  assert.deepEqual(store.batch(off.batchId).map(run => run.verifyDb), [false, false]);
  assert.equal((await batchStatus(off)).verifyDb, false);
  assert.deepEqual(await startBatch({ requestId: off.batchId, cases: [native, ported], verifyDb: false }), off, 'same mode resent');
  await assert.rejects(startBatch({ requestId: off.batchId, cases: [native, ported] }), /conflict/, 'absent means true');

  // A run queued before verifyDb existed checked the database.
  const legacy = randomUUID();
  store.enqueue([{ id: randomUUID(), casePath: native, title: 'Legacy', status: 'queued',
    queuedAt: new Date().toISOString(), model: LUNA, hash: sha(native), batchId: legacy }]);
  assert.equal((await batchStatus({ batchId: legacy })).verifyDb, true);
  assert.equal(store.list().length, 4);
});

test('one automatic retry per missing answer, then attention with history and manual recovery', async t => {
  const { store, startBatch, batchStatus } = setup(t);
  store.setPolicies([ported], { reviews: ['fable', 'claude-opus-5-5'] });
  const batch = await startBatch({ requestId: randomUUID(), cases: [ported] });
  const run = store.claim(TEST_URL)!;
  store.finish({ ...run, status: 'error' });
  const first = store.claimReview()!;
  store.finishReview(first.id, 'error', 'Timeout');
  const second = store.claimReview()!;
  assert.notEqual(second.model, first.model);
  store.finishReview(second.id, 'confirmed', 'Confirmat.', randomUUID());
  const retry = store.claimReview()!;
  assert.equal(retry.model, first.model);
  store.finishReview(retry.id, 'error', 'Timeout');
  assert.equal(store.claimReview(), undefined);
  const incomplete = await batchStatus(batch);
  assert.equal(incomplete.done, true);
  assert.equal(incomplete.stoppedUnverified, true);
  assert.equal(incomplete.reviews.attention, 1);
  assert.equal(incomplete.unverified, 1);
  assert.equal(incomplete.failures[0].answers, 1);
  assert.equal(store.requestReviews([run.id], [first.model, second.model]), 1);
  store.finishReview(store.claimReview()!.id, 'disputed', 'Verdict contestat.', randomUUID());
  const disputed = await batchStatus(batch);
  assert.equal(disputed.unverified, 0);
  assert.equal(disputed.stoppedUnverified, false);
  assert.equal(disputed.reviews.attention, 1);
  assert.equal(disputed.failures[0].opinions.length, 2);
  assert.equal(store.reviews([run.id]).get(run.id)?.length, 4);
});

test('the token the stdio client reads from /automation cannot change a setting', async t => {
  const { store, origin, send, caseReview } = setup(t);
  store.setDefaults(undefined, ['fable']);
  store.setPolicies([native], { reviews: ['fable', 'gpt-6-astra'] });
  const headers = { origin, 'x-midscene-client': 'stdio' };
  const { csrf: token } = await (await send(origin + '/automation', { headers })).json();
  for (const [path, fields] of [
    ['/settings', { intent: 'auto-review' }],
    ['/settings/case-review', { intent: 'case-review', casePath: native }],
  ] as const) {
    const body = new URLSearchParams({ csrf: String(token), ...fields });
    assert.notEqual((await send(origin + path, { method: 'POST', headers, body })).status, 303, path);
  }
  assert.deepEqual(store.autoReviewModels(), ['fable']);
  assert.deepEqual((await caseReview({ casePath: native })).models, ['fable', 'gpt-6-astra']);
});

test('midscene_case_correction appends to the hash it was given and is refused with 409 once the YAML changed', async t => {
  const { store, cases, origin, send, listCases, caseReview, caseCorrection } = setup(t);
  store.setDefaults(glm, ['fable']);
  store.setPolicies([native], { reviews: ['gpt-6-astra'], runModel: LUNA });
  const rules = await caseReview({ casePath: native });
  const { correctionCsrf, csrf } = await (await send(origin + '/automation', { headers: { origin, 'x-midscene-client': 'stdio' } })).json();
  const listed = (await listCases({ q: native })).cases[0];
  assert.equal(listed.hash, sha(native));
  assert.equal(rules.hash, listed.hash);

  const note = { casePath: native, hash: rules.hash, author: ' QA ', body: ' Pasul 2 așteaptă lista. ' };
  const url = 'https://' + site.consoleHost + '/cases?case=' + encodeURIComponent(native);
  for (const count of [1, 2]) {
    const saved = await caseCorrection(note);
    assert.deepEqual(saved, { casePath: native, hash: sha(native), url });
    assert.equal(store.scenario(native).corrections.length, count, 'a repeated call appends a second note');
    assert.equal(JSON.stringify(saved).includes(correctionCsrf), false);
  }
  const [latest] = store.scenario(native).corrections;
  assert.deepEqual([latest.hash, latest.author, latest.body], [sha(native), 'QA', 'Pasul 2 așteaptă lista.']);

  cases[0].hash = sha('edited ' + native);
  const refused = await caseCorrection(note).then(() => assert.fail('a stale hash was accepted'), (error: unknown) => String(error));
  assert.match(refused, /409/);
  assert.match(refused, /midscene_case_review/);
  for (const token of [correctionCsrf, csrf]) assert.equal(refused.includes(token), false);
  assert.equal(store.scenario(native).corrections.length, 2, 'the old hash is sent as given, never refreshed');
  await assert.rejects(caseCorrection({ ...note, hash: cases[0].hash, author: '  ' }), /HTTP 400/);
  await assert.rejects(caseCorrection({ ...note, casePath: 'cases/missing.yaml' }), /HTTP 400/);
  assert.equal(store.scenario(native).corrections.length, 2);

  assert.deepEqual(await caseReview({ casePath: native }), { ...rules, hash: cases[0].hash });
  assert.deepEqual([store.defaultModel(), store.autoReviewModels()], [glm, ['fable']]);
  assert.equal(store.list().length, 0);
});

test('MCP catalog and HTTP queue agree on Gemini for active deterministic scenarios only', async t => {
  const { store, state, listCases, startBatch } = setup(t, { playwright: true });
  state.models.push(TRIAGE);
  const listed = async () => (await listCases({ q: 'cases/' })).cases.map(c => [c.path, c.requiredModel]);
  store.setGroups([native], { zone: ARCHIVE, group: '' });
  assert.deepEqual(await listed(), [[native, opus], [ported, ''], [visual, opus]]);
  store.setGroups([native], null);
  assert.deepEqual(await listed(), [[native, TRIAGE], [ported, ''], [visual, opus]]);
  const batch = await startBatch({ requestId: randomUUID(), cases: [native] });
  assert.equal(store.batch(batch.batchId)[0].model, TRIAGE);
});

test('a staged case passes Midscene large then small on its current hash before Playwright, which only a deterministic case gets', async t => {
  const { store, cases, csrf, origin, send, listCases, startBatch, batchStatus } = setup(t, { playwright: true });
  const progress = (path: string) => scenarioState(cases.find(c => c.path === path)!, store.list());
  const listed = async () => (await listCases({})).cases.map(c => [c.path, c.playwright, c.next, c.requiredModel]);
  // The runner's part: every queued run passes with the model it was queued with.
  const passQueued = () => {
    for (let run = store.claim(TEST_URL); run; run = store.claim(TEST_URL)) {
      store.finish({ ...run, status: 'passed', actualModel: run.model, endedAt: new Date().toISOString() });
    }
  };
  // The console's own button: playwrightAll=1 instead of casePath.
  const playwrightAll = (requestId: string) => send(origin + '/runs', { method: 'POST', headers: { origin }, body: new URLSearchParams({
    csrf, requestId, engine: 'playwright', model: 'auto', target: TEST_URL, verifyDb: 'true', playwrightAll: '1',
  }) });

  assert.deepEqual(await listed(), [[native, true, 'large', opus], [visual, false, 'large', opus]]);
  await assert.rejects(startBatch({ engine: 'playwright', all: true, requestId: randomUUID() }), /E2E Playwright blocat/);
  await assert.rejects(startBatch({ engine: 'playwright', cases: [native], requestId: randomUUID() }), /etapa Midscene large/);
  assert.equal((await playwrightAll(randomUUID())).status, 409);
  assert.equal(store.list().length, 0, 'nothing is queued before the Midscene stages');

  await assert.rejects(startBatch({ requestId: randomUUID(), cases: [native], model: LUNA }), /model nu se potrivește/);
  await assert.rejects(startBatch({ requestId: randomUUID(), cases: [native], model: astra }), /model nu se potrivește/);
  assert.equal(store.list().length, 0, 'Astra is refused before anything is queued');
  const large = await startBatch({ requestId: randomUUID(), all: true });
  assert.equal(large.model, opus);
  assert.deepEqual(store.batch(large.batchId).map(run => [run.casePath, run.stage, run.model]),
    [[native, 'large', opus], [visual, 'large', opus]]);
  passQueued();
  assert.deepEqual(await listed(), [[native, true, 'small', LUNA], [visual, false, 'small', LUNA]]);
  await assert.rejects(startBatch({ engine: 'playwright', all: true, requestId: randomUUID() }), /E2E Playwright blocat/);

  await assert.rejects(startBatch({ requestId: randomUUID(), cases: [native], model: astra }), /model nu se potrivește/);
  const small = await startBatch({ requestId: randomUUID(), all: true, model: LUNA });
  assert.deepEqual(store.batch(small.batchId).map(run => [run.stage, run.model]), [['small', LUNA], ['small', LUNA]]);
  assert.equal((await batchStatus(small)).completeCount, 0);
  passQueued();
  assert.deepEqual([progress(native).next, progress(visual).next, progress(visual).complete], ['playwright', 'complete', true]);
  assert.equal((await batchStatus(small)).completeCount, 1, 'the visual case is complete after small');

  await assert.rejects(startBatch({ engine: 'playwright', cases: [visual], requestId: randomUUID() }), /nu are etapă Playwright/);
  const e2e = await startBatch({ engine: 'playwright', all: true, requestId: randomUUID() });
  assert.deepEqual([e2e.count, e2e.engine, e2e.model, e2e.models], [1, 'playwright', undefined, []]);
  assert.deepEqual(store.batch(e2e.batchId).map(run => [run.casePath, run.engine, run.model, run.stage, run.verifyDb]),
    [[native, 'playwright', undefined, undefined, true]]);
  passQueued();
  assert.equal(progress(native).complete, true);
  assert.deepEqual([(await batchStatus(e2e)).completeCount, (await batchStatus(small)).completeCount], [1, 2]);
  const replay = randomUUID();
  assert.equal((await playwrightAll(replay)).status, 303);
  assert.deepEqual(store.batch(replay).map(run => [run.casePath, run.engine]), [[native, 'playwright']], 'the visual case never runs Playwright');

  // A new revision of the YAML starts over at large; the visual case keeps its own.
  cases.find(c => c.path === native)!.hash = sha('edited ' + native);
  assert.deepEqual(await listed(), [[native, true, 'large', opus], [visual, false, 'complete', LUNA]]);
  await assert.rejects(startBatch({ engine: 'playwright', cases: [native], requestId: randomUUID() }), /etapa Midscene large/);
  assert.equal((await playwrightAll(randomUUID())).status, 409);
  assert.equal((await batchStatus(small)).completeCount, 1);
});
