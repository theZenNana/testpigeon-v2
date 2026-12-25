// Offline: runDir/stage-proof.json fixtures in a temp dir.
//   MSQA_OFFLINE=1 pnpm exec tsx --test console/stage-proof.test.ts
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { agentVisualProof, readStageProof } from './stage-proof.ts';

const temp = mkdtempSync(join(tmpdir(), 'midscene-stage-proof-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const model = 'sub/gpt-5.6-sol';
const hash = 'a'.repeat(64);
let count = 0;
function runDir(proof?: unknown): string {
  const dir = mkdtempSync(join(temp, `run-${count++}-`));
  if (proof !== undefined) writeFileSync(join(dir, 'stage-proof.json'), typeof proof === 'string' ? proof : JSON.stringify(proof));
  return dir;
}

test('a visual proof passes when the summary names the same model', () => {
  const dir = runDir({ model, hash, kind: 'visual' });
  assert.deepEqual(readStageProof(dir, { model, hash }, model), { model, hash, kind: 'visual' });
});

test('an execution proof passes with no model in the summary', () => {
  const dir = runDir({ model, hash, kind: 'execution' });
  assert.equal(readStageProof(dir, { model, hash }, undefined).kind, 'execution');
});

test('a missing proof is refused', () => {
  assert.throws(() => readStageProof(runDir(), { model, hash }, model), /stage-proof\.json missing/);
});

test('a symlinked proof is refused', () => {
  const dir = runDir();
  const target = join(temp, 'elsewhere.json');
  writeFileSync(target, JSON.stringify({ model, hash, kind: 'visual' }));
  symlinkSync(target, join(dir, 'stage-proof.json'));
  assert.throws(() => readStageProof(dir, { model, hash }, model), /not a regular file/);
});

test('malformed proofs are refused', () => {
  for (const proof of ['{', { model, hash }, { model, hash, kind: 'other' }, { model: 1, hash, kind: 'visual' }])
    assert.throws(() => readStageProof(runDir(proof), { model, hash }, model), /stage-proof\.json is malformed/);
});

test('a proof for another model is refused', () => {
  const dir = runDir({ model: 'sub/glm-5.3-flash', hash, kind: 'visual' });
  assert.throws(() => readStageProof(dir, { model, hash }, 'sub/glm-5.3-flash'), /names sub\/glm-5\.3-flash, not the requested sub\/gpt-5\.6-sol/);
});

test('a proof for another case hash is refused', () => {
  const dir = runDir({ model, hash: 'b'.repeat(64), kind: 'execution' });
  assert.throws(() => readStageProof(dir, { model, hash }, undefined), /another case hash/);
});

test('a visual proof needs the summary to name its model', () => {
  const dir = runDir({ model, hash, kind: 'visual' });
  assert.throws(() => readStageProof(dir, { model, hash }, undefined), /visual run.*names no model/);
  assert.throws(() => readStageProof(dir, { model, hash }, 'sub/glm-5.3-flash'), /visual run.*sub\/glm-5\.3-flash/);
});

test('an execution proof refuses a summary that names another model', () => {
  const dir = runDir({ model, hash, kind: 'execution' });
  assert.throws(() => readStageProof(dir, { model, hash }, 'sub/glm-5.3-flash'), /execution run.*sub\/glm-5\.3-flash/);
  assert.equal(readStageProof(dir, { model, hash }, model).model, model);
});

// opusClient answers Midscene through agent-run without usage: the summary counts no call, haiku.jsonl holds the runs.
const OPUS = 'claude-opus-5-5';
const OPUS_RUN = `${JSON.stringify({ run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', model: OPUS, runner: 'claude' })}\n`;
function agentRunDir(): string {
  const dir = runDir();
  writeFileSync(join(dir, 'haiku.jsonl'), OPUS_RUN);
  return dir;
}
const writeProof = (dir: string, proof: unknown) => writeFileSync(join(dir, 'stage-proof.json'), JSON.stringify(proof));

test('an agent-visual proof of claude-opus-5-5 passes on the haiku.jsonl it was written for, with no or the same summary model', () => {
  const dir = agentRunDir();
  writeProof(dir, agentVisualProof(dir, hash, []));
  assert.equal(readStageProof(dir, { model: OPUS, hash }, undefined).kind, 'agent-visual');
  assert.equal(readStageProof(dir, { model: OPUS, hash }, OPUS).model, OPUS);
});

test('agentVisualProof refuses Midscene metrics that name another model and a missing haiku.jsonl', () => {
  assert.equal(agentVisualProof(agentRunDir(), hash, [OPUS]).kind, 'agent-visual');
  assert.throws(() => agentVisualProof(agentRunDir(), hash, [OPUS, model]), /metrics name another model than claude-opus-5-5/);
  assert.throws(() => agentVisualProof(runDir(), hash, []), /haiku\.jsonl missing/);
});

test('an agent-visual proof of any model but claude-opus-5-5 is refused', () => {
  const dir = agentRunDir();
  writeProof(dir, { ...agentVisualProof(dir, hash, []), model });
  assert.throws(() => readStageProof(dir, { model, hash }, undefined), /agent-visual run proves sub\/gpt-5\.6-sol, not claude-opus-5-5/);
});

test('an agent-visual proof refuses a summary that names another model', () => {
  const dir = agentRunDir();
  writeProof(dir, agentVisualProof(dir, hash, []));
  assert.throws(() => readStageProof(dir, { model: OPUS, hash }, model), /agent-visual run proves claude-opus-5-5 but its summary names sub\/gpt-5\.6-sol/);
});

test('an agent-visual proof refuses a haiku.jsonl changed, symlinked or removed after it, and a proof bound to none', () => {
  const changed = agentRunDir();
  writeProof(changed, agentVisualProof(changed, hash, []));
  appendFileSync(join(changed, 'haiku.jsonl'), JSON.stringify({ run_id: 'chatcmpl-1', model, runner: 'litellm' }) + '\n');
  assert.throws(() => readStageProof(changed, { model: OPUS, hash }, undefined), /haiku\.jsonl is not the agent-run log child\.ts checked/);

  const linked = agentRunDir();
  writeProof(linked, agentVisualProof(linked, hash, []));
  const target = join(temp, 'elsewhere.jsonl');
  writeFileSync(target, OPUS_RUN);
  rmSync(join(linked, 'haiku.jsonl'));
  symlinkSync(target, join(linked, 'haiku.jsonl'));
  assert.throws(() => readStageProof(linked, { model: OPUS, hash }, undefined), /haiku\.jsonl missing/);

  const removed = agentRunDir();
  writeProof(removed, agentVisualProof(removed, hash, []));
  rmSync(join(removed, 'haiku.jsonl'));
  assert.throws(() => readStageProof(removed, { model: OPUS, hash }, undefined), /haiku\.jsonl missing/);

  const unbound = agentRunDir();
  writeProof(unbound, { model: OPUS, hash, kind: 'agent-visual' });
  assert.throws(() => readStageProof(unbound, { model: OPUS, hash }, undefined), /haiku\.jsonl is not the agent-run log/);
});
