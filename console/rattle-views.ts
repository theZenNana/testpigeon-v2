// What the pages and the automation replies ask rattle/rules/10-record, operations 18 to 28: which cases are listed, what the
// title of a step is made of, and which actions a page offers. The sentences stay with the pages. A failed call throws.
import {
  operations, type AutoOff, type Described, type Key, type ModelSource, type RerunOffer, type Reviewers, type RowKind, type RunStatus, type StepStatus,
} from '../rattle/rules/10-record/record_wire/ts/codec.ts';
import { noCache } from './rattle-http.ts';
import { bytes, exact, maybe, textOf } from './rattle-result.ts';
import { callOp } from './rattle-transport.ts';
import type { Status } from './store.ts';

const OPS = {
  catalog_rows: noCache(operations.catalog_rows),
  saved_batch: noCache(operations.saved_batch),
  stage_report: noCache(operations.stage_report),
  describe_step: noCache(operations.describe_step),
  case_model: noCache(operations.case_model),
  rerun_actions: noCache(operations.rerun_actions),
  is_reviewable: noCache(operations.is_reviewable),
  review_models: noCache(operations.review_models),
  setup_failed: noCache(operations.setup_failed),
};

const STATUS: Record<Status, RunStatus> = {
  queued: 'Queued', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Error', interrupted: 'Interrupted',
};

// ---- The automation replies

export type ListedCase = { path: string; hasError: boolean; isHidden: boolean; isArchived: boolean; plan: boolean | undefined; hasReviews: boolean };
export const askCatalogRows = (withArchive: boolean, cases: readonly ListedCase[]): readonly { kind: RowKind; reviewers: Reviewers }[] =>
  callOp(OPS.catalog_rows, {
    with_archive: withArchive,
    cases: cases.map(({ path, hasError, isHidden, isArchived, plan, hasReviews }) => ({
      path: bytes(path), has_error: hasError, is_hidden: isHidden, is_archived: isArchived, plan: plan ?? null, has_reviews: hasReviews,
    })),
  });

export type SavedRun = { model?: string; requiredReviewModels?: readonly string[]; verifyDb?: boolean };
export function askSavedBatch(runs: readonly SavedRun[]): { models: string[]; reviewed: number; isShared: boolean; verifyDb: boolean } {
  const { models, reviewed, is_shared, verify_db } = callOp(OPS.saved_batch, runs.map((run) => ({
    model: maybe(run.model, bytes), reviewers: maybe(run.requiredReviewModels, (list) => list.map(bytes)), verify_db: run.verifyDb ?? null,
  })));
  return { models: models.map(textOf), reviewed: exact(reviewed), isShared: is_shared, verifyDb: verify_db };
}

/** Whether the whole batch ran without a model, and how many of its staged cases are complete; undefined when it has none. */
export function askStageReport(
  runs: readonly { path: string; isPlaywright: boolean }[], cases: readonly { path: string; hasError: boolean; completion: boolean | undefined }[],
): { isEngine: boolean; complete: number | undefined } {
  const { is_engine, complete } = callOp(OPS.stage_report, {
    runs: runs.map(({ path, isPlaywright }) => ({ path: bytes(path), is_playwright: isPlaywright })),
    cases: cases.map(({ path, hasError, completion }) => ({ path: bytes(path), has_error: hasError, completion: completion ?? null })),
  });
  return { isEngine: is_engine, complete: maybe(complete, exact) ?? undefined };
}

// ---- The titles of the steps

/** Longer than any verb a rule names and short enough for the wire: a cut key or action is still no verb. */
const WORD = 256;
export type InputKey = { name: string; hasWords: boolean; isText: boolean };
export type StepInput = 'Nothing' | 'Words' | { raw: readonly InputKey[] | undefined; own: readonly InputKey[]; action: string | undefined };
const keyOf = ({ name, hasWords, isText }: InputKey): Key => ({ name: bytes(name.slice(0, WORD)), has_words: hasWords, is_text: isText });
/** What the title of a step is made of. `name` is its whole name in lower case, `node` the last word of that name as written. */
export const askStepTitle = (node: string, name: string, input: StepInput): Described => callOp(OPS.describe_step, {
  node: bytes(node), name: bytes(name),
  input: typeof input === 'string' ? { tag: input } : {
    tag: 'Record', value: { raw: maybe(input.raw, (keys) => keys.map(keyOf)), own: input.own.map(keyOf), action: maybe(input.action, (it) => bytes(it.slice(0, WORD))) },
  },
});

/** How many characters of a title stay; undefined when it fits. */
export const askTitleCut = (chars: number): number | undefined => callOp(operations.title_cut, chars) ?? undefined;

// ---- What the pages offer

export const askCaseModel = (path: string, plan: boolean | undefined): ModelSource => callOp(OPS.case_model, { path: bytes(path), plan: plan ?? null });
export const askAutoOff = (plan: boolean | undefined, isBusy: boolean, isE2eReady: boolean): AutoOff | null =>
  callOp(operations.auto_off, { plan: plan ?? null, is_busy: isBusy, is_e2e_ready: isE2eReady });

export type RerunFacts = {
  status: Status; isPlaywright: boolean; model: string; models: readonly string[]; hasValidCase: boolean; target: string | undefined;
  targets: readonly string[]; testTarget: string;
};
export const askRerun = (facts: RerunFacts): RerunOffer => callOp(OPS.rerun_actions, {
  status: STATUS[facts.status], is_playwright: facts.isPlaywright, model: bytes(facts.model), models: facts.models.map(bytes),
  has_valid_case: facts.hasValidCase, target: maybe(facts.target, bytes), targets: facts.targets.map(bytes), test_target: bytes(facts.testTarget),
});

export const askReviewable = (path: string, status: Status): boolean => callOp(OPS.is_reviewable, { path: bytes(path), status: STATUS[status] });
export function askReviewList(answered: readonly string[], required: readonly string[]): { missing: string[]; isShown: boolean } {
  const { missing, is_shown } = callOp(OPS.review_models, { answered: answered.map(bytes), required: required.map(bytes) });
  return { missing: missing.map(textOf), isShown: is_shown };
}

// A Map, since the status of a step may be any word, also one every object has a field for.
const STEP = new Map<string, StepStatus>([['passed', 'Passed'], ['failed', 'Failed'], ['error', 'Error']]);
export const askSetupFailed = (step: { name: string; status: string } | undefined): boolean =>
  callOp(OPS.setup_failed, maybe(step, ({ name, status }) => ({ name: bytes(name), status: STEP.get(status) ?? 'Other' })));
