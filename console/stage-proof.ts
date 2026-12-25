// The proof child.ts writes in runDir/stage-proof.json for a staged run: the model that ran and the case hash it ran on.
// A visual run is Midscene's own model, which the summary names too; an execution run only executes, so its summary names
// no other model. An agent-visual run is Midscene on claude-opus-5-5 through opusClient, which reports no usage, so the
// summary counts no call; its proof binds the haiku.jsonl that child.ts checked with checkClaudeRuns.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { OPUS } from '../nodes/opus-client.ts';
import { askDecisions, askOnlyOpus, askProof } from './rattle.ts';
import { triageEvidence } from '../nodes/triage.ts';

// Shapes only: rattle/rules/01-calificare/tp2_model says whether a decision or a proof holds.
const Decision = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  provider: Schema.String,
  score: Schema.Number,
  mode: Schema.String,
  digest: Schema.optional(Schema.String),
  opusTrace: Schema.optional(Schema.String),
  opusAccepted: Schema.optional(Schema.Boolean),
});

/** Recheck stored decisions before a full run can continue or a Playwright export can open. */
export const acceptedDecision = (d: unknown) => askDecisions([d])[0];

const Shape = Schema.Struct({
  model: Schema.String,
  hash: Schema.String,
  kind: Schema.String,
  decision: Schema.optional(Decision),
  runLogSha256: Schema.optional(Schema.String),
});
export type StageProof = typeof Shape.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Shape));

// The agent-run log as child.ts left it: runDir/haiku.jsonl, a regular file.
function runLogSha256(runDir: string): string {
  const file = join(runDir, 'haiku.jsonl');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('haiku.jsonl missing');
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** For child.ts, with checkClaudeRuns on the same runDir: a claude-opus-5-5 run with no Midscene call counted and no
 * deterministic plan. `metricModels`, the summary's models, may name no other model. */
export function agentVisualProof(runDir: string, hash: string, metricModels: readonly string[]): StageProof {
  if (!askOnlyOpus(metricModels)) throw new Error(`the Midscene metrics name another model than ${OPUS}`);
  return { model: OPUS, hash, kind: 'agent-visual', runLogSha256: runLogSha256(runDir) };
}

const observe = <T>(read: () => T): { value?: T; error?: unknown } => {
  try {
    return { value: read() };
  } catch (error) {
    return { error };
  }
};

// The proof when it is a regular file that names the requested model and hash; otherwise throws why it proves nothing.
export function readStageProof(runDir: string, expected: { model: string; hash: string }, summaryModel: string | undefined): StageProof {
  const file = join(runDir, 'stage-proof.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error('stage-proof.json missing');
  if (!stat.isFile()) throw new Error('stage-proof.json is not a regular file');
  const proof = Option.getOrUndefined(decode(readFileSync(file, 'utf8')));
  if (!proof) throw new Error('stage-proof.json is malformed');
  const capture = observe(() => triageEvidence(runDir));
  const log = observe(() => runLogSha256(runDir));
  const flaw = askProof({ proof, expected, summary: summaryModel, capture: capture.value, log: log.value });
  if (flaw === undefined) return proof;
  // A flaw that is a missing file keeps the reading's own error.
  if (flaw === 'no-capture') throw capture.error;
  if (flaw === 'no-log') throw log.error;
  throw new Error({
    malformed: 'stage-proof.json is malformed',
    'other-model': `stage-proof.json names ${proof.model}, not the requested ${expected.model}`,
    'other-hash': 'stage-proof.json is for another case hash',
    'invalid-triage': 'invalid Gemini or Opus proof',
    'other-capture': 'triage: screenshot changed',
    'visual-summary': `visual run proves ${proof.model} but its summary names ${summaryModel ?? 'no model'}`,
    'other-summary': `${proof.kind} run proves ${proof.model} but its summary names ${summaryModel}`,
    'not-opus': `agent-visual run proves ${proof.model}, not ${OPUS}`,
    'other-log': 'haiku.jsonl is not the agent-run log child.ts checked',
  }[flaw]);
}
