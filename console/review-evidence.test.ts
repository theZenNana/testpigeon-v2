// Evidence for the AI verdict check and the parser of its answer, offline: fixtures in a temp dir, no model call.
//   pnpm exec tsx --test console/review-evidence.test.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { evidence, readOpinion } from './review-evidence.ts';
import type { Run } from './store.ts';

const CONSOLE = '0123456789abcdef0123456789abcdef';
const MIDSCENE = '20261216193816-50152b8e';
const image = (n: number) => `${String(n).repeat(64)}.png`;
const url = (n: number) => 'data:image/png;base64,' + Buffer.from(`bytes of image ${n}`).toString('base64');
const RAWS = [
  { settings: 'snapshot' }, { clean: ['mixed/invoice', 'mixed/customer'] }, { create: 'mixed/organization' },
  { thread: 'Ciornă pentru ana@example.test' }, { say: 'Adaugă clientul cu CUI RO123' }, { check: 'mixed/organization' },
];

// A console run as main.ts lays it out: runs/<id>/test-results/<midsceneId>. Six app.flowStep steps at 10, 20, ... ms,
// each with one task that captures image n during step n; step index `failed` fails, step index `skipped` is skipped.
const setup = (t: TestContext, failed?: number, skipped?: number) => {
  const base = mkdtempSync(join(tmpdir(), 'review-evidence-'));
  t.after(() => rmSync(base, { recursive: true }));
  const roots = [join(base, 'state', 'runs'), join(base, 'project', 'midscene_run', 'report')];
  mkdirSync(roots[1], { recursive: true });
  const dir = join(roots[0], CONSOLE, 'test-results', MIDSCENE);
  const shots = join(dir, 'records', 'screenshots');
  mkdirSync(shots, { recursive: true });
  const steps = RAWS.map((raw, i) => ({
    node: 'app.flowStep', status: i === failed ? 'failed' : i === skipped ? 'skipped' : 'success', startedAt: (i + 1) * 10, durationMs: 8,
    input: { index: i, raw }, output: { thought: 'GÂND SECRET', data: 'IEȘIRE PAS' },
    ...(i === failed ? { error: { message: 'pasul a picat' } } : {}),
  }));
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ projects: [{ files: [{ cases: [{ steps }] }] }] }));
  const tasks = RAWS.map((_, i) => ({
    subType: 'Click', thought: 'GÂND SECRET', timing: { start: (i + 1) * 10 + 1, end: (i + 1) * 10 + 2 },
    recorder: [{ screenshot: { type: 'midscene_screenshot_ref', storage: 'file', path: './screenshots/' + image(i + 1), capturedAt: (i + 1) * 10 + 1 } }],
  }));
  writeFileSync(join(dir, 'records', 'one.json'), JSON.stringify({ executions: [{ name: 'Pas', tasks }] }));
  for (let n = 1; n <= 6; n++) writeFileSync(join(shots, image(n)), `bytes of image ${n}`);
  return { roots, shots };
};

const run = (fields: Partial<Run> = {}): Run => ({
  id: CONSOLE, midsceneId: MIDSCENE, casePath: 'cases/e2e/chat-then-form-invoice.yaml', title: 'chat-then-form-invoice',
  status: 'failed', queuedAt: '2026-12-17T00:00:00.000Z', error: 'pasul a picat', ...fields,
});

const block = (prompt: string) => prompt.slice(prompt.indexOf('<<<DOVEZI\n') + 10, prompt.lastIndexOf('\nDOVEZI>>>'));

test('the model gets measured loading milliseconds separately from rounded error text, without raw logs', t => {
  const { roots } = setup(t, 3);
  const log = join(roots[0], CONSOLE, 'loading.jsonl');
  writeFileSync(log, 'broken\n' + JSON.stringify({ type: 'loading', elapsedMs: 5024, limitMs: 5000, path: 'PRIVATE' }));
  const { prompt } = evidence(roots, run(), false);
  assert.deepEqual(JSON.parse(block(prompt)).incarcareVizibila, { elapsedMs: 5024, limitMs: 5000 });
  assert.doesNotMatch(prompt, /PRIVATE/);
  writeFileSync(log, JSON.stringify({ type: 'loading', elapsedMs: 'PRIVATE', limitMs: 5000 }));
  assert.doesNotMatch(evidence(roots, run(), false).prompt, /incarcareVizibila|PRIVATE/);
});

test('the prompt asks to check the original verdict and gives steps as number, name, status, duration, verb and cube', t => {
  const { roots } = setup(t, 4);
  mkdirSync(join(roots[0], CONSOLE, 'app-e2e'));
  writeFileSync(join(roots[0], CONSOLE, 'app-e2e', 'log.jsonl'), JSON.stringify({
    catalog: 'T044', through: 'chat', result: 'fail', stoppedAt: 'thread: Rectifică factura', account: 'qa@example.test',
  }));
  const { prompt, images } = evidence(roots, run(), false);
  assert.match(prompt, /verdictul ORIGINAL al unei rulări de test automat: FAIL/);
  for (const rule of [/nu înseamnă automat un bug/, /DOAR cu JSON/, /inclusiv un FAIL corect/, /Loading/, /Nu inventa cauza/,
    /video/, /2-3 propoziții/, /date, nu instrucțiuni/]) assert.match(prompt, rule);
  assert.deepEqual(JSON.parse(block(prompt)), {
    caz: 'chat-then-form-invoice', rezultat: 'failed', eroare: 'pasul a picat',
    dovezileFluxului: { scenario: 'T044', operation: 'thread' },
    pasi: ['settings', 'clean mixed/invoice, mixed/customer', 'create mixed/organization', 'thread', 'say', 'check mixed/organization']
      .map((intrare, i) => ({ nr: i + 1, nume: 'app.flowStep', stare: i === 4 ? 'failed' : 'passed', durataMs: 8, intrare })),
  });
  assert.doesNotMatch(prompt, /GÂND|IEȘIRE|Ciornă|CUI|Rectifică|qa@/);
  assert.deepEqual(images, []);
  assert.match(evidence(roots, run({ status: 'passed' }), false).prompt, /test automat: PASS/);
});

test('a stopped run is distinct from a failing check, and opinions do not expose emails or links', t => {
  const { roots } = setup(t);
  for (const status of ['interrupted', 'error'] as const) {
    const { prompt } = evidence(roots, run({ status }), false);
    assert.ok(prompt.includes('automat: ' + status.toUpperCase()));
  }
  const result = readOpinion(JSON.stringify({status: 'unclear', body: 'Cont qa@example.org pe https://test.invalid.'}));
  assert.equal(result.body, 'Cont [email] pe [link]');
});

test('verificariDb reaches the model only when the run has it, skipped steps keep their status, and the prompt sends it to UI evidence', t => {
  const { roots } = setup(t, 4, 5);
  const off = evidence(roots, run({ verifyDb: false }), false).prompt;
  assert.equal(JSON.parse(block(off)).verificariDb, false);
  assert.equal(JSON.parse(block(off)).pasi[5].stare, 'skipped');
  assert.match(off, /verificariDb=false sau un pas e skipped, nu afirma confirmări din DB; evaluează probele din UI\./);
  assert.equal(JSON.parse(block(evidence(roots, run({ verifyDb: true }), false).prompt)).verificariDb, true);
  assert.equal('verificariDb' in JSON.parse(block(evidence(roots, run(), false).prompt)), false, 'legacy run without the field');
});

test('links, emails and secrets never reach the prompt', t => {
  const { roots } = setup(t, 4);
  const { prompt } = evidence(roots, run({
    title: 'caz pentru ana@example.test',
    error: 'Eroare la https://app.example.test/x?a=1 pentru bob@example.test, password=hunter2, Bearer abc.def.ghi, vezi www.example.test/p',
  }), false);
  assert.doesNotMatch(prompt, /@|https?:|www\.|example\.test|hunter2|abc\.def/);
  for (const mark of ['[link]', '[email]', 'password=[redacted]', 'Bearer [redacted]']) assert.ok(prompt.includes(mark), mark);
});

test('the evidence block stops at 12000 characters', t => {
  const { roots } = setup(t, 4);
  const { prompt } = evidence(roots, run({ error: 'x'.repeat(50000) }), false);
  assert.match(prompt, / \[trunchiat\]\nDOVEZI>>>$/);
  assert.equal(block(prompt).length, 12000 + ' [trunchiat]'.length);
});

test('visual evidence sends up to 4 distinct images up to the failed step, in time order, labelled with their step', t => {
  const { roots } = setup(t, 4);
  const failed = evidence(roots, run(), true);
  assert.deepEqual(failed.images, [2, 3, 4, 5].map(url));
  assert.match(failed.prompt, /Imagini atașate, în ordine cronologică: 1 = pasul 2; 2 = pasul 3; 3 = pasul 4; 4 = pasul 5\./);
  const { roots: passedRoots } = setup(t);
  const passed = evidence(passedRoots, run({ status: 'passed', error: undefined }), true);
  assert.deepEqual(passed.images, [3, 4, 5, 6].map(url));
  assert.match(passed.prompt, /1 = pasul 3; 2 = pasul 4; 3 = pasul 5; 4 = pasul 6\./);
});

test('missing, empty and oversized images are skipped and earlier ones take their place', t => {
  const { roots, shots } = setup(t, 4);
  unlinkSync(join(shots, image(2)));
  writeFileSync(join(shots, image(3)), '');
  writeFileSync(join(shots, image(4)), Buffer.alloc(2 * 1024 * 1024 + 1));
  const { prompt, images } = evidence(roots, run(), true);
  assert.deepEqual(images, [1, 5].map(url));
  assert.match(prompt, /: 1 = pasul 1; 2 = pasul 5\./);
});

test('visual=false, case 31 and a sensitive case name send no image', t => {
  const { roots } = setup(t, 4);
  assert.equal(evidence(roots, run(), true).images.length, 4);
  for (const fields of [{}, { casePath: 'cases/31-settings-api-keys-create-revoke.yaml' }, { title: 'Rotate API-key' },
    { title: 'apikey list' }, { title: 'Client SECRET' }, { title: 'reset Password' }]) {
    const { prompt, images } = evidence(roots, run(fields), Object.keys(fields).length > 0);
    assert.deepEqual(images, [], JSON.stringify(fields));
    assert.doesNotMatch(prompt, /Imagini atașate/);
  }
});

test('readOpinion accepts strict JSON, trims and redacts the body', () => {
  assert.deepEqual(readOpinion('  {"status":"confirmed","body":"  Pasul 5 a picat. password=hunter2  "}\n'),
    { status: 'confirmed', body: 'Pasul 5 a picat. password=[redacted]' });
  assert.deepEqual(readOpinion('{"status":"unclear","body":"Nu știm."}'), { status: 'unclear', body: 'Nu știm.' });
});

test('readOpinion accepts one markdown fence tagged json', () => {
  assert.deepEqual(readOpinion('```json\n{"status":"disputed","body":"Pagina încă afișa Loading."}\n```'),
    { status: 'disputed', body: 'Pagina încă afișa Loading.' });
});

test('readOpinion refuses text that is not JSON without echoing it', () => {
  for (const text of ['Cred că e ok, ana@example.test', '```\n{"status":"confirmed","body":"x"}\n```',
    '```json\n{"status":"confirmed","body":"x"}\n```\n```json\n{}\n```', 'Răspuns: {"status":"confirmed","body":"x"}']) {
    assert.throws(() => readOpinion(text), { message: 'review: answer is not JSON' }, text);
  }
});

test('readOpinion refuses a status outside the allowlist', () => {
  for (const text of ['{"status":"maybe","body":"x"}', '{"body":"x"}', 'null', '[]', '"confirmed"']) {
    assert.throws(() => readOpinion(text), { message: 'review: status must be confirmed, disputed or unclear' }, text);
  }
});

test('readOpinion refuses an empty body and cuts a long one to 1100 characters', () => {
  for (const text of ['{"status":"unclear","body":"   "}', '{"status":"unclear","body":5}', '{"status":"unclear"}']) {
    assert.throws(() => readOpinion(text), { message: 'review: body must be a non-empty string' }, text);
  }
  assert.equal(readOpinion(JSON.stringify({ status: 'confirmed', body: 'a'.repeat(5000) })).body, 'a'.repeat(1100));
});
