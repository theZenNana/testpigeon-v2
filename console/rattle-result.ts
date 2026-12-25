// What the console asks rattle/rules/07-result: how a run ended, what proves it, and what its pages and its batch say about it.
// Each function copies facts into the generated codec and the answer out of it; the rules are in rattle/rules. A failed call throws.
import {
  operations, type FailureSource, type FileFacts, type FileFlaw, type ProofKind, type Ran, type ReviewState as WireReview, type ShotName, type Shown,
  type SkipFlag, type StageVerdict, type StartFlaw, type Status as WireStatus, type StepEnd, type Verdict,
} from '../rattle/rules/07-result/result_wire/ts/codec.ts';
import { CodecError, DomainError, InfraError } from '../rattle/transports/shared/errors.ts';
import { noCache } from './rattle-http.ts';
import { callOp } from './rattle-transport.ts';
import type { ReviewState, Status } from './store.ts';

const OPS = {
  step_statuses: noCache(operations.step_statuses),
  run_end: noCache(operations.run_end),
  run_evidence: noCache(operations.run_evidence),
  safe_file: noCache(operations.safe_file),
  summary_names: noCache(operations.summary_names),
  playwright_start: noCache(operations.playwright_start),
  fill_text: noCache(operations.fill_text),
  step_end: noCache(operations.step_end),
  prove_stage: noCache(operations.prove_stage),
  invitation_end: noCache(operations.invitation_end),
  accepts_media: noCache(operations.accepts_media),
  db_summary: noCache(operations.db_summary),
  error_summary: noCache(operations.error_summary),
};

// ---- The values of the wire, for this adapter and for rattle-timeline.ts and rattle-views.ts

export const bytes = (text: string): Uint8Array => {
  if (typeof text !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof text}`);
  return Buffer.from(text, 'utf8');
};
export const whole = (value: number): bigint => {
  if (!Number.isSafeInteger(value)) throw new TypeError('Rattle: expected a whole number');
  return BigInt(value);
};
export const textOf = (value: Uint8Array): string => Buffer.from(value.buffer, value.byteOffset, value.length).toString('utf8');
/** A number JavaScript holds exactly, or a throw. */
export function exact(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError('Rattle: a number in the reply is over 2^53 - 1');
  return number;
}
/** The wire has null where JavaScript leaves a value out. */
export const maybe = <T, R>(value: T | null | undefined, as: (value: T) => R): R | null => (value === undefined || value === null ? null : as(value));

/** For a catch that forgives unreadable files: a Rattle call that failed is not one of them, and goes on. */
export function rethrowRattle(error: unknown): void {
  if (error instanceof InfraError || error instanceof CodecError || error instanceof DomainError) throw error;
  // Each generated codec has a WireError class of its own.
  if (error instanceof Error && (error.name === 'WireError' || error.message.startsWith('Rattle: '))) throw error;
}

const STATUS: Record<Status, WireStatus> = {
  queued: 'Queued', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Error', interrupted: 'Interrupted',
};
const STATUS_OF: Record<WireStatus, Status> = {
  Queued: 'queued', Running: 'running', Passed: 'passed', Failed: 'failed', Error: 'error', Interrupted: 'interrupted',
};
const REVIEW: Record<ReviewState, WireReview> = { none: 'Unasked', pending: 'Pending', attention: 'Attention', validated: 'Validated' };

// ---- A summary on disk

export type StepFacts = { node: string; status: string; flag: SkipFlag; summary: string | undefined };
export const askStepStatuses = (steps: readonly StepFacts[]): readonly Shown[] =>
  callOp(OPS.step_statuses, steps.map(({ node, status, flag, summary }) => ({ node: bytes(node), status: bytes(status), flag, summary: maybe(summary, bytes) })));

/** The place of the first step that failed, or undefined. */
export const askFirstFailed = (statuses: readonly string[]): number | undefined =>
  maybe(callOp(operations.first_failed, statuses.map(bytes)), exact) ?? undefined;

export type CaseEnd = { status: string | undefined; reason: string | undefined };
/** The status of the run, and for each case whether its reason is worth a warning. */
export function askRunEnd(isSuccess: boolean, cases: readonly CaseEnd[]): { status: Status; diagnostics: readonly boolean[] } {
  const { status, diagnostics } = callOp(OPS.run_end, {
    is_success: isSuccess, cases: cases.map((it) => ({ status: maybe(it.status, bytes), reason: maybe(it.reason, bytes) })),
  });
  return { status: STATUS_OF[status], diagnostics };
}

/** Which of the errors at hand stands for the run. */
export const askFailureSource = (has: { step: boolean; collection: boolean; setup: boolean; reason: boolean }): FailureSource | null =>
  callOp(operations.failure_source, { has_step: has.step, has_collection: has.collection, has_setup: has.setup, has_reason: has.reason });

/** The places of the commit and of the target of the run in the two lists. */
export function askRunEvidence(commits: readonly string[], protocols: readonly string[]): { commit: number | undefined; target: number | undefined } {
  const { commit, target } = callOp(OPS.run_evidence, { commits: commits.map(bytes), protocols: protocols.map(bytes) });
  return { commit: maybe(commit, exact) ?? undefined, target: maybe(target, exact) ?? undefined };
}

export const askFile = ({ relative, ...facts }: Omit<FileFacts, 'relative'> & { relative: string }): FileFlaw | null =>
  callOp(OPS.safe_file, { relative: bytes(relative), ...facts });

export type NameFlaw = { tag: 'BadRunId' } | { tag: 'BadPath'; at: number } | { tag: 'NoPath' };
export function askSummaryNames(runId: string, paths: readonly string[]): NameFlaw | null {
  const flaw = callOp(OPS.summary_names, { run_id: bytes(runId), paths: paths.map(bytes) });
  return flaw?.tag === 'BadPath' ? { tag: 'BadPath', at: exact(flaw.value) } : flaw;
}

// ---- A run without a model

export const askPlaywrightStart = (facts: { hash: string; queuedHash: string; verifyDb: string | undefined; steps: number }): StartFlaw | null =>
  callOp(OPS.playwright_start, {
    hash: bytes(facts.hash), queued_hash: bytes(facts.queuedHash), verify_db: maybe(facts.verifyDb, bytes), steps: facts.steps,
  });

export type NodeFlaw = { tag: 'NoBaseUrl' } | { tag: 'Unknown'; at: number };
export function askPlaywrightNodes(hasBaseUrl: boolean, areKnown: readonly boolean[]): NodeFlaw | null {
  const flaw = callOp(operations.playwright_nodes, { has_base_url: hasBaseUrl, are_known: areKnown });
  return flaw?.tag === 'Unknown' ? { tag: 'Unknown', at: exact(flaw.value) } : flaw;
}

/** The text with its variables filled in; undefined when it names one the run does not have. */
export const askFilledText = (text: string, { qaId, baseUrl }: { qaId: string; baseUrl: string }): string | undefined =>
  maybe(callOp(OPS.fill_text, { text: bytes(text), qa_id: bytes(qaId), base_url: bytes(baseUrl) }), textOf) ?? undefined;

export const askStepRuns = (phase: string, failed: Iterable<string>): boolean =>
  callOp(operations.step_runs, { phase: bytes(phase), failed: [...failed].map(bytes) });

export const askStepEnd = (facts: { node: string; hasThrown: boolean; isSkipped: boolean; commit: string | undefined }): StepEnd =>
  callOp(OPS.step_end, { node: bytes(facts.node), has_thrown: facts.hasThrown, is_skipped: facts.isSkipped, commit: maybe(facts.commit, bytes) });

const RAN = { success: 'Passed', failed: 'Failed', skipped: 'Skipped' } as const satisfies Record<string, Ran>;
export function askPlaywrightEnd(steps: readonly (keyof typeof RAN)[], hasSetupError: boolean, teardownErrors: number): { isSuccess: boolean; isInfrastructure: boolean } {
  const end = callOp(operations.playwright_end, { steps: steps.map((status) => RAN[status]), has_setup_error: hasSetupError, teardown_errors: teardownErrors });
  return { isSuccess: end.is_success, isInfrastructure: end.is_infrastructure };
}

// ---- What proves a stage

export type StageFacts = {
  summaries: number; path: string; askedPath: string; status: Status; model: string; stage: string; hasPlan: boolean;
  calls: number | undefined; models: readonly { modelName: string; callCount?: number }[];
};
export type StageFlaw = Exclude<StageVerdict['tag'], 'Proven'>;
export type StageProven = { kind: ProofKind; needsAgentRuns: boolean; calls: number };
export function askStage(facts: StageFacts): StageProven | StageFlaw {
  const verdict = callOp(OPS.prove_stage, {
    summaries: facts.summaries, path: bytes(facts.path), asked_path: bytes(facts.askedPath), status: STATUS[facts.status], model: bytes(facts.model),
    stage: bytes(facts.stage), has_plan: facts.hasPlan, calls: maybe(facts.calls, whole),
    models: facts.models.map(({ modelName, callCount }) => ({ name: bytes(modelName), calls: maybe(callCount, whole) })),
  });
  if (verdict.tag !== 'Proven') return verdict.tag;
  return { kind: verdict.value.kind, needsAgentRuns: verdict.value.needs_agent_runs, calls: exact(verdict.value.calls) };
}

// ---- The local scenarios

/** The steps a scenario proves, by the names its harness prints; undefined for another path. */
export const askInvitationSteps = (path: string): string[] | undefined =>
  maybe(callOp(operations.invitation_steps, bytes(path)), (steps) => steps.map(textOf)) ?? undefined;

const STOP = { aborted: 'Aborted', timeout: 'Timeout' } as const;
export type InvitationEnd = { status: Status; steps: readonly boolean[]; flaw: 'Stopped' | 'LeftRunning' | 'Unproved' | null; isBlocked: boolean };
export function askInvitationEnd(
  path: string, lines: readonly string[], outcome: { code: number | null; stopped?: keyof typeof STOP; clean: boolean },
): InvitationEnd | undefined {
  const end = callOp(OPS.invitation_end, {
    path: bytes(path), lines: lines.map(bytes), code: maybe(outcome.code, whole), stopped: maybe(outcome.stopped, (it) => STOP[it]), is_clean: outcome.clean,
  });
  return end ? { status: STATUS_OF[end.status], steps: end.steps, flaw: end.flaw, isBlocked: end.is_blocked } : undefined;
}

export const askMediaId = (id: string): boolean => callOp(operations.is_media_id, bytes(id));

/** How many bytes of a file the rule may look at. */
export const MEDIA_HEAD = 64;
export type MediaFacts = { kind: 'Shot' | 'Film'; isClean: boolean; name: string; isFile: boolean; size: number; isReal: boolean; head: Uint8Array };
export const askMedia = ({ kind, isClean, name, isFile, size, isReal, head }: MediaFacts): boolean =>
  callOp(OPS.accepts_media, { kind, is_clean: isClean, name: bytes(name), is_file: isFile, size: whole(size), is_real: isReal, head });

export const askShotNames = (statuses: readonly string[], keys: number): readonly ShotName[] =>
  callOp(operations.shot_names, { statuses: statuses.map(bytes), keys });

export const askLacksMedia = (facts: { path: string; status: Status; films: number; keys: number; haveShots: readonly boolean[] }): boolean =>
  callOp(operations.lacks_media, { path: bytes(facts.path), status: STATUS[facts.status], films: facts.films, keys: facts.keys, have_shots: facts.haveShots });

// ---- A batch

/** For each run, whether its reviewers were asked. */
export const askReviewed = (runs: readonly { status: Status; required: number }[]): readonly boolean[] =>
  callOp(operations.asks_reviews, runs.map(({ status, required }) => ({ status: STATUS[status], required })));

export type BatchRun = { status: Status; required: number; review: ReviewState; answers: number; isBlocked: boolean; isTargetHeld: boolean };
export function askBatchStatus(runs: readonly BatchRun[], offset: number) {
  const said = callOp(operations.batch_status, {
    runs: runs.map(({ status, required, review, answers, isBlocked, isTargetHeld }) => ({
      status: STATUS[status], required, review: REVIEW[review], answers, is_blocked: isBlocked, is_target_held: isTargetHeld,
    })),
    offset: whole(offset),
  });
  const { queued, running, passed, failed, error, interrupted } = said.counts;
  const { unasked, pending, attention, validated } = said.reviews;
  const counts: Record<Status, number> = {
    queued: exact(queued), running: exact(running), passed: exact(passed), failed: exact(failed), error: exact(error), interrupted: exact(interrupted),
  };
  const reviews: Record<ReviewState, number> = { none: exact(unasked), pending: exact(pending), attention: exact(attention), validated: exact(validated) };
  return {
    counts, reviews, unverified: exact(said.unverified), isDone: said.is_done, isStoppedUnverified: said.is_stopped_unverified, isBlocked: said.is_blocked,
    failures: said.failures.map(exact), nextOffset: maybe(said.next_offset, exact),
  };
}

// ---- The pages

export type DbSummary = { mode: 'Off' | 'OffSkipped' | 'On' | 'OnSoFar' | 'OnWithoutSteps'; steps: number; states: readonly ('Other' | 'Check' | 'Skipped')[] };
export function askDbSummary(run: { verifyDb?: boolean; status: Status }, steps: readonly { name: string; status: string; isCheck: boolean }[]): DbSummary {
  const said = callOp(OPS.db_summary, {
    verify_db: run.verifyDb ?? null, status: STATUS[run.status],
    steps: steps.map(({ name, status, isCheck }) => ({ name: bytes(name), status: bytes(status), is_check: isCheck })),
  });
  return { mode: said.mode.tag, steps: 'value' in said.mode ? exact(said.mode.value) : 0, states: said.steps };
}

export type ErrorSummary = { whole: 'Nothing' | 'Step' | 'Run' | 'Both'; isFirstCut: boolean; next: { at: number; isCut: boolean } | null; hasMore: boolean };
export function askErrorSummary(step: string, run: string): ErrorSummary {
  const said = callOp(OPS.error_summary, { step: bytes(step), run: bytes(run) });
  return {
    whole: said.whole, isFirstCut: said.is_first_cut, next: maybe(said.next, ({ at, is_cut }) => ({ at: exact(at), isCut: is_cut })), hasMore: said.has_more,
  };
}

const VERDICT = {
  Queued: 'queued', Running: 'running', Passed: 'passed', Failed: 'failed', Error: 'error', Interrupted: 'interrupted', Other: 'other', Never: 'never',
} as const satisfies Record<Verdict, string>;
export function askHealth(cases: readonly { last: Status | undefined; isQualified: boolean }[]) {
  const said = callOp(operations.health, cases.map(({ last, isQualified }) => ({ last: maybe(last, (it) => STATUS[it]), is_qualified: isQualified })));
  return {
    counts: { passed: exact(said.passed), failed: exact(said.failed), error: exact(said.error), active: exact(said.active), other: exact(said.other) },
    verdicts: said.verdicts.map((it) => VERDICT[it]),
  };
}
