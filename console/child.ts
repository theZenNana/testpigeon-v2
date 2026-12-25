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
import type { ProofKind } from '../rattle/rules/07-result/result_wire/ts/codec.ts';
import { PACK } from './pack.ts';
import { playwrightPlan } from './playwright-plan.ts';
import { askStage } from './rattle-result.ts';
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

// Proof that the passed run was the queued file on MIDSCENE_MODEL_NAME. rattle/rules/07-result says which kind of proof the
// facts allow, or why none; here the facts are read and the proof is made. Throws instead of writing otherwise.
async function proveStage(root: string, dir: string, casePath: string) {
  const model = process.env.MIDSCENE_MODEL_NAME ?? '';
  const hash = process.env.MSQA_HASH ?? '';
  const results = join(dir, 'test-results');
  const names = existsSync(results) ? readdirSync(results) : [];
  // Only a single summary is read; without one the other facts stay empty.
  const summary = names.length === 1 ? join(results, names[0], 'summary.json') : undefined;
  const run = summary === undefined ? undefined : readResult(summary, dir);
  if (run) checkCase(root, casePath, hash);
  const metrics = summary === undefined ? undefined : decodeMetrics(readFileSync(summary, 'utf8')).metrics;
  const models = metrics?.models ?? [];
  const plan = run && playwrightPlan(casePath, readFileSync(join(root, casePath), 'utf8'));
  const proven = askStage({
    summaries: names.length, path: run?.casePath ?? '', askedPath: casePath, status: run?.status ?? 'error', model, stage: process.env.MSQA_STAGE ?? '',
    hasPlan: plan !== undefined, calls: metrics?.modelCallCount, models,
  });
  if (typeof proven === 'string') {
    throw new Error({
      NoSummary: 'no summary',
      SeveralSummaries: 'several summaries',
      NotPassed: `the summary is not a pass of ${casePath}`,
      OtherCalls: `the Midscene calls were not all on ${model || 'the selected model'}`,
      NoTriagePlan: 'triage: no deterministic plan',
      OtherMetric: `the Midscene metrics name another model than ${OPUS}`,
      NoPlan: `no Midscene model call and ${casePath} has no deterministic plan`,
    }[proven]);
  }
  const proof = await proofOf(proven.kind);
  // Each call, or the one execution check, needs an agent-run run of its own.
  if (proven.needsAgentRuns) checkClaudeRuns(dir, model, proven.calls);
  await writeFile(join(dir, 'stage-proof.json'), JSON.stringify(proof), { flag: 'wx', mode: 0o600 });

  async function proofOf(kind: ProofKind): Promise<StageProof> {
    if (kind === 'Visual') return { model, hash, kind: 'visual' };
    // opusClient answers Midscene without usage, so the summary counts none of its calls; checkClaudeRuns proves them.
    if (kind === 'AgentVisual') return agentVisualProof(dir, hash, models.map((entry) => entry.modelName));
    if (!plan) throw new Error(`a ${kind} proof without a plan`);
    const steps = run?.steps ?? [];
    const { signal } = new AbortController();
    if (kind === 'Execution') return { model: await checkExecution(plan, steps, signal), hash, kind: 'execution' };
    return { model, hash, kind: 'triage', decision: await triage(executionRecord(plan, steps), dir, signal) };
  }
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
