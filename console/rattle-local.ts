// What the console asks rattle/rules/11-local about the cases a pack declares in localTests: whether one is accepted and with
// what limit and tags, whether a path is one of theirs, and how a run ended. Nothing here decides, and a failed call throws.
import { operations, type CaseVerdict, type Rejection } from '../rattle/rules/11-local/local_wire/ts/codec.ts';
import { text, textOf } from './rattle-supervise.ts';
import { callOp } from './rattle-transport.ts';

export type LocalCaseCheck = { rejected: Rejection } | { rejected?: undefined; timeoutMs: number; tags: string[] };
export function askValidateLocalCase(slug: string, timeoutMs: number | undefined, tags: readonly string[]): LocalCaseCheck {
  const check = callOp(operations.validate_local_case, { slug: text(slug), timeout_ms: timeoutMs ?? null, tags: tags.map(text) });
  if (check.tag === 'Rejected') return { rejected: check.value };
  return { timeoutMs: check.value.timeout_ms, tags: check.value.tags.map(textOf) };
}

/** Whether the path is cases/local/<slug>.ts. */
export const askIsLocalCasePath = (path: string): boolean => callOp(operations.is_local_case_path, text(path));

const STATUS = { Passed: 'passed', Failed: 'failed', Error: 'error', Interrupted: 'interrupted' } as const satisfies Record<CaseVerdict, string>;
export type LocalRunFacts = { isAborted: boolean; isTimedOut: boolean; isClean: boolean; hasError: boolean; stepCount: number; anyStepFailed: boolean };
export const askLocalCaseVerdict = (it: LocalRunFacts) => STATUS[callOp(operations.local_case_verdict, {
  is_aborted: it.isAborted, is_timed_out: it.isTimedOut, is_clean: it.isClean, has_error: it.hasError,
  step_count: it.stepCount, any_step_failed: it.anyStepFailed,
})];

/** The path under which the rules older than 11-local take a case as a local scenario: they know only the eight fixed paths.
 * Only for a question whose answer depends on the path being local and names no path.
 * shortcut: one fixed path stands for every local case, drop it once those rules ask is_local_case_path themselves. */
export const localRulePath = (path: string): string => (askIsLocalCasePath(path) ? 'cases/local/refused.ts' : path);
