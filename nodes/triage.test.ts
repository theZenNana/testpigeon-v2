import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Page } from 'playwright';
import { ARCHIVE } from '../console/categories.ts';
import { GEMINI, LUNA, STUDIO, TRIAGE, eligibleModels, isFlowModel, isReviewModel } from '../console/models.ts';
import { site } from '../console/site.ts';
import { readStageProof, type StageProof } from '../console/stage-proof.ts';
import { scenarioState, stageModel, type Run } from '../console/store.ts';
import { executionRecord } from './haiku.ts';
import { OPUS } from './opus-client.ts';
import { captureTriage } from './triage-capture.ts';
import { triage, triageEvidence } from './triage.ts';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const entry = { path: 'cases/26-settings-fields-inspect.yaml', tags: ['settings'], playwright: true, hash: 'a'.repeat(64) };
const jpeg = Buffer.from([255, 216, 255, 217]);
const signal = new AbortController().signal;
const key = () => 'fixture-only';
const plan = { steps: [{ phase: 'case', node: 'app.browser', input: { action: 'fill', value: 'PRIVATE' } }] };
const step = { name: 'app.browser', durationMs: 42, status: 'passed' };
const record = executionRecord(plan, [step]);
const result = (score: number) => ({ id: 'gen-dec-123', model: GEMINI, provider: STUDIO, answers: { ok: { type: 'noul', noul: score } } });
const page = (url: string, count = 0, text = '') => ({
  url: () => url, locator: () => ({ count: async () => count, ariaSnapshot: async () => text }), getByRole: () => ({ count: async () => 0 }),
  screenshot: async () => jpeg,
}) as unknown as Page;

test('only active native deterministic cases use Gemini, only on the large stage', () => {
  const models = [TRIAGE, OPUS, LUNA];
  assert.equal(stageModel('large', models, undefined, entry), TRIAGE);
  assert.equal(stageModel('large', models, OPUS, entry), OPUS);
  assert.equal(stageModel('large', [OPUS], undefined, entry), OPUS);
  assert.equal(stageModel('large', [TRIAGE], undefined, entry), '');
  assert.equal(stageModel('small', models, undefined, entry), LUNA);
  for (const other of [
    { ...entry, path: 'cases/e2e/old.yaml' }, { ...entry, path: 'cases/eval/old.yaml' },
    { ...entry, placement: { zone: ARCHIVE, group: '' } }, { ...entry, playwright: false },
  ]) {
    assert.equal(stageModel('large', models, undefined, other), OPUS);
    assert.equal(stageModel('large', models, TRIAGE, other), OPUS);
    assert.ok(!eligibleModels(other.path, models).includes(TRIAGE));
  }
  assert.ok(!isFlowModel(TRIAGE) && !isReviewModel(TRIAGE));
});

test('sensitive cases, password fields and other targets send a value-free record only', async t => {
  assert.throws(() => executionRecord(plan, [{ ...step, status: 'failed' }]));
  assert.throws(() => executionRecord(plan, []));
  assert.ok(!record.includes('PRIVATE'));
  const hidden = temp(t);
  await captureTriage(page(site.testUrl, 0, 'token=PRIVATE'), hidden, entry.path, site.testUrl);
  assert.equal(triageEvidence(hidden).mode, 'record');
  for (const [source, url, count] of [
    ['cases/31-settings-api-keys-create-revoke.yaml', site.testUrl, 0],
    ['cases/50-auth-password-signin-and-signout.yaml', site.testUrl, 0],
    [entry.path, site.testUrl + '/pair?token=x', 0], [entry.path, site.testUrl, 1],
    [entry.path, 'https://other.invalid', 0],
  ] as const) {
    const dir = temp(t);
    await captureTriage(page(url, count), dir, source, site.testUrl);
    assert.deepEqual(triageEvidence(dir), { mode: 'record' });
    let sent;
    const answer = await triage(record, dir, signal, { key, send: async (_, init) => {
      sent = JSON.parse(String(init?.body)).state;
      return Response.json(result(0.5));
    }, second: async () => assert.fail('Gemini accepted') });
    assert.deepEqual(sent, [{ type: 'text', text: record }]);
    assert.equal(answer.mode, 'record');
  }
});

test('Gemini sees one viewport, only a rejection goes to Opus with the same evidence', async t => {
  const dir = temp(t);
  await captureTriage(page(site.testUrl + '/settings/fields'), dir, entry.path, site.testUrl);
  const image = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  for (const [score, ok] of [[0.5, false], [0.23, false], [0.23, true]] as const) {
    let calls = 0;
    const traceId = randomUUID();
    const decision = await triage(record, dir, signal, { key, send: async (target, init) => {
      assert.equal(target, 'https://openrouter.ai/api/v1/decisions');
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.provider, { only: ['google-ai-studio'], allow_fallbacks: false });
      assert.deepEqual(body.state, [{ type: 'text', text: record }, { type: 'image_url', image_url: { url: image } }]);
      return Response.json(result(score));
    }, second: async (model, prompt, images) => {
      calls++;
      assert.equal(model, OPUS);
      assert.ok(prompt.includes(record) && !prompt.includes(String(score)));
      assert.deepEqual(images, [image]);
      return { text: JSON.stringify({ ok, reason: 'checked' }), traceId };
    } });
    assert.equal(calls, score < 0.5 ? 1 : 0);
    const proof: StageProof = { hash: entry.hash, model: TRIAGE, kind: 'triage', decision };
    const file = join(dir, 'stage-proof.json');
    writeFileSync(file, JSON.stringify(proof));
    const actual = readStageProof(dir, proof, undefined);
    assert.equal(actual.decision?.opusTrace, score < 0.5 ? traceId : undefined);
    assert.throws(() => readStageProof(dir, proof, OPUS));
    const run: Run = { id: 'one', title: 'test', casePath: entry.path, queuedAt: '', hash: entry.hash,
      status: 'passed', stage: 'large', actualModel: TRIAGE, model: TRIAGE, decision };
    assert.equal(scenarioState(entry, [run]).next, score >= 0.5 || ok ? 'small' : 'large');
    assert.equal(scenarioState(entry, [{ ...run, decision: undefined }]).next, 'large');
    writeFileSync(file, JSON.stringify({ ...proof, decision: { ...decision, score: 1 - score / 2, opusTrace: traceId } }));
    assert.throws(() => readStageProof(dir, proof, undefined));
    writeFileSync(file, JSON.stringify({ ...proof, decision: { ...decision, score: 0.2, opusTrace: undefined } }));
    assert.throws(() => readStageProof(dir, proof, undefined));
    writeFileSync(file, JSON.stringify({ ...proof, decision: { ...decision, digest: 'different' } }));
    assert.throws(() => readStageProof(dir, proof, undefined));
  }
});

test('invalid files, incomplete replies and API errors cannot pass or trigger a second provider', async t => {
  const dir = temp(t);
  assert.throws(() => triageEvidence(dir));
  writeFileSync(join(dir, 'triage-text-only'), '');
  const valid = result(1);
  for (const reply of [new Response('PRIVATE', { status: 503 }), Response.json({}), Response.json(result(2)),
    Response.json({ ...valid, model: 'different' }), Response.json({ ...valid, provider: 'different' })]) {
    await assert.rejects(triage(record, dir, signal, { key, send: async () => reply,
      second: async () => assert.fail('no second opinion on API errors') }), /^Error: Gemini decision unavailable or invalid$/);
  }
  await assert.rejects(triage(record, dir, signal, { key, send: async () => Response.json(result(0)),
    second: async () => ({ text: 'PRIVATE', traceId: randomUUID() }) }), /^Error: Opus verdict is invalid$/);
  symlinkSync(join(dir, 'triage-text-only'), join(dir, 'triage.jpeg'));
  assert.throws(() => triageEvidence(dir));
});
