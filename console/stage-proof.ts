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
import { TRIAGE, GEMINI, STUDIO, GEMINI_THRESHOLD } from './models.ts';
import { triageEvidence } from '../nodes/triage.ts';

const Decision = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^gen-[\w-]{1,150}$/)),
  model: Schema.Literal(GEMINI),
  provider: Schema.Literal(STUDIO),
  score: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  mode: Schema.Literals(['record', 'viewport']),
  digest: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  opusTrace: Schema.optional(Schema.String.check(Schema.isUUID())),
  opusAccepted: Schema.optional(Schema.Boolean),
});
const isDecision = Schema.is(Decision);
function validDecision(d: unknown): d is typeof Decision.Type {
  return isDecision(d) && (d.mode === 'viewport') === !!d.digest &&
    (d.score < GEMINI_THRESHOLD) === !!d.opusTrace && !!d.opusTrace === (d.opusAccepted !== undefined);
}

/** Recheck stored decisions before a full run can continue or a Playwright export can open. */
export const acceptedDecision = (d: unknown) => validDecision(d) && d.opusAccepted !== false;

const StageProof = Schema.Struct({
  model: Schema.String,
  hash: Schema.String,
  kind: Schema.Literals(['execution', 'visual', 'agent-visual', 'triage']),
  decision: Schema.optional(Decision),
  runLogSha256: Schema.optional(Schema.String),
});
export type StageProof = typeof StageProof.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(StageProof));

// The agent-run log as child.ts left it: runDir/haiku.jsonl, a regular file.
function runLogSha256(runDir: string): string {
  const file = join(runDir, 'haiku.jsonl');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('haiku.jsonl missing');
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** For child.ts, with checkClaudeRuns on the same runDir: a claude-opus-5-5 run with no Midscene call counted and no
 * deterministic plan. `metricModels`, the summary's models, may name no other model. */
export function agentVisualProof(runDir: string, hash: string, metricModels: readonly string[]): StageProof {
  if (metricModels.some((name) => name !== OPUS)) throw new Error(`the Midscene metrics name another model than ${OPUS}`);
  return { model: OPUS, hash, kind: 'agent-visual', runLogSha256: runLogSha256(runDir) };
}

// The proof when it is a regular file that names the requested model and hash; otherwise throws why it proves nothing.
export function readStageProof(runDir: string, expected: { model: string; hash: string }, summaryModel: string | undefined): StageProof {
  const file = join(runDir, 'stage-proof.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error('stage-proof.json missing');
  if (!stat.isFile()) throw new Error('stage-proof.json is not a regular file');
  const proof = Option.getOrUndefined(decode(readFileSync(file, 'utf8')));
  if (!proof) throw new Error('stage-proof.json is malformed');
  if (proof.model !== expected.model) throw new Error(`stage-proof.json names ${proof.model}, not the requested ${expected.model}`);
  if (proof.hash !== expected.hash) throw new Error('stage-proof.json is for another case hash');
  if (proof.model === TRIAGE || proof.kind === 'triage' || proof.decision) {
    const d = proof.decision;
    if (proof.model !== TRIAGE || proof.kind !== 'triage' || !validDecision(d) || summaryModel !== undefined)
      throw new Error('invalid Gemini or Opus proof');
    const evidence = triageEvidence(runDir);
    if (d.mode !== evidence.mode || d.digest !== evidence.digest) throw new Error('triage: screenshot changed');
  }
  if (proof.kind === 'visual' && summaryModel !== proof.model)
    throw new Error(`visual run proves ${proof.model} but its summary names ${summaryModel ?? 'no model'}`);
  if (proof.kind !== 'visual' && summaryModel !== undefined && summaryModel !== proof.model)
    throw new Error(`${proof.kind} run proves ${proof.model} but its summary names ${summaryModel}`);
  if (proof.kind === 'agent-visual' && proof.model !== OPUS) throw new Error(`agent-visual run proves ${proof.model}, not ${OPUS}`);
  if (proof.kind === 'agent-visual' && proof.runLogSha256 !== runLogSha256(runDir))
    throw new Error('haiku.jsonl is not the agent-run log child.ts checked');
  return proof;
}
