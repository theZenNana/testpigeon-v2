// One Midscene case in its own process, started by runner.ts with a strict env and a private MIDSCENE_RUN_DIR.
//   node --import tsx console/child.ts <configPath> <casePath>, both relative to the pack (MSQA_PACK)
// A passed native case (cases/<slug>.yaml) of a large or small stage (MSQA_STAGE) must also leave MIDSCENE_RUN_DIR/stage-proof.json;
// without it, stderr gets one line, the marker of stageMarker, and nothing of the error.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTestProject } from '@midscene/test/config';
import * as Schema from 'effect/Schema';
import { checkExecution, executionRecord } from '../nodes/haiku.ts';
import { triage } from '../nodes/triage.ts';
import { OPUS } from '../nodes/opus-client.ts';
import { isLiteModel, TRIAGE } from './models.ts';
import { PACK } from './pack.ts';
import { playwrightPlan } from './playwright-plan.ts';
import { readResult } from './result.ts';
import { checkCase, checkClaudeRuns, isNativeCase, stageMarker } from './runner.ts';
import { agentVisualProof, type StageProof } from './stage-proof.ts';

const [configPath, testPath] = process.argv.slice(2);
const runDir = process.env.MIDSCENE_RUN_DIR;
if (!runDir || !configPath || !testPath) throw new Error('child.ts needs MIDSCENE_RUN_DIR, a config path and a case path');

// The IPC channel only tells us the console is gone; it must not keep the process alive.
process.channel?.unref();
// Console gone or asked to stop: exit, and Playwright's exit handler kills the Chromium it launched.
process.once('disconnect', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

// Model usage as Midscene sums it in summary.json; other fields are ignored.
const decodeMetrics = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  metrics: Schema.optional(Schema.Struct({
    modelCallCount: Schema.optional(Schema.Number),
    models: Schema.optional(Schema.Array(Schema.Struct({ modelName: Schema.String, callCount: Schema.optional(Schema.Number) }))),
  })),
})));

// Proof that the passed run was the queued file on MIDSCENE_MODEL_NAME: Midscene calls on that one model only, or, with no
// model call counted, that model's check of the real steps against the deterministic plan, or, with no plan, a
// claude-opus-5-5 run whose agent-run runs are in haiku.jsonl. Throws instead of writing otherwise.
async function proveStage(root: string, dir: string, casePath: string) {
  const model = process.env.MIDSCENE_MODEL_NAME ?? '';
  const hash = process.env.MSQA_HASH ?? '';
  const results = join(dir, 'test-results');
  const [name, ...extra] = existsSync(results) ? readdirSync(results) : [];
  if (name === undefined || extra.length) throw new Error(extra.length ? 'several summaries' : 'no summary');
  const summary = join(results, name, 'summary.json');
  const run = readResult(summary, dir);
  if (run.casePath !== casePath || run.status !== 'passed') throw new Error(`the summary is not a pass of ${casePath}`);
  checkCase(root, casePath, hash);
  const metrics = decodeMetrics(readFileSync(summary, 'utf8')).metrics;
  const models = metrics?.models ?? [];
  const count = Math.max(metrics?.modelCallCount ?? 0, ...models.map((entry) => entry.callCount ?? 0));
  const calls = count > 0;
  if (calls && (models.length !== 1 || models[0].modelName !== model)) throw new Error(`the Midscene calls were not all on ${model || 'the selected model'}`);
  let proof: StageProof = { model, hash, kind: 'visual' };
  if (model === TRIAGE) {
    const plan = playwrightPlan(casePath, readFileSync(join(root, casePath), 'utf8'));
    if (!plan || calls || models.length || process.env.MSQA_STAGE !== 'large') throw new Error('triage: no deterministic plan');
    const record = executionRecord(plan, run.steps ?? []);
    const decision = await triage(record, dir, new AbortController().signal);
    proof = { model, hash, kind: 'triage', decision };
  } else if (!calls) {
    const plan = playwrightPlan(casePath, readFileSync(join(root, casePath), 'utf8'));
    if (plan) proof = { model: await checkExecution(plan, run.steps ?? [], new AbortController().signal), hash, kind: 'execution' };
    // opusClient answers Midscene without usage, so the summary counts none of its calls; checkClaudeRuns below proves them.
    else if (model === OPUS) proof = agentVisualProof(dir, hash, models.map((entry) => entry.modelName));
    else throw new Error(`no Midscene model call and ${casePath} has no deterministic plan`);
  }
  // A model that is no LiteLLM route answered through agent-run: each call, or the one execution check, needs its own run of it.
  if (model !== TRIAGE && !isLiteModel(model)) checkClaudeRuns(dir, model, count);
  await writeFile(join(dir, 'stage-proof.json'), JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
}

// Both paths are relative to the pack: Midscene takes the directory of its midscene.config.ts as the root of cases/.
const result = await runTestProject({ cwd: PACK, configPath, testPath });
process.exitCode = result.exitCode;
const stage = process.env.MSQA_STAGE;
if (result.exitCode === 0 && (stage === 'large' || stage === 'small') && isNativeCase(testPath)) {
  try {
    await proveStage(PACK, runDir, testPath);
  } catch (error) {
    console.error(stageMarker(error));
    process.exitCode = 1;
  }
}
