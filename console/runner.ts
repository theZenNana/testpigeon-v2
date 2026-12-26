import { isInvitation, executeInvitation, LOCAL } from './invitations.ts';
import { executeLocalCase, isLocalCase } from './local-cases.ts';
// Runs one claimed case: checks the case file, prepares the target, starts child.ts (or Playwright Test for a run with
// engine 'playwright') with a strict env and a private MIDSCENE_RUN_DIR, reads the summary, then kills whatever the child
// left behind, Chromium included.
import { keyPath, site } from './site.ts';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { operations, type CheckRun, type Evidence, type ModelSpec, type Refusal, type Stop } from '../rattle/rules/08-supervise/supervise_wire/ts/codec.ts';
import { eligibleModels, TRIAGE } from './models.ts';
import { loadPack, PACK } from './pack.ts';
import { playwrightPlan, playwrightSpec } from './playwright-plan.ts';
import { rethrowRattle } from './rattle-result.ts';
import { hostVars, keptVars, limits, maybeText, noCache, prose, routeOf, text, textOf } from './rattle-supervise.ts';
import { callOp } from './rattle-transport.ts';

const OPS = {
  model_spec: noCache(operations.model_spec),
  child_env: noCache(operations.child_env),
  check_case: noCache(operations.check_case),
  sweep: noCache(operations.sweep),
  actual_model: noCache(operations.actual_model),
  claude_runs: noCache(operations.claude_runs),
  stage_refusal: noCache(operations.stage_refusal),
  check_stage: noCache(operations.check_stage),
  playwright_gap: noCache(operations.playwright_gap),
};
import { readResult, redact } from './result.ts';
import { readStageProof } from './stage-proof.ts';
import type { Run } from './store.ts';

// The pack says which run a ported case may start, and starts and stops the probe instances.
const { checkPort, isCatalogueEval, isPorted, prepare, release, targets } = await loadPack();
export { targets };

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
// Tests replace the case-to-spec step to run Playwright Test on a fixture, and child.ts with a fixture child.
export const io = { playwrightPlan, playwrightSpec, child: CHILD };

// The engine: its node_modules and the .env the pack's project would load. The cases and midscene.config.ts are in PACK.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLAYWRIGHT_CLI = join(ROOT, 'node_modules', 'playwright', 'cli.js');
// Same gateway and key file as run-pilot.sh.
const LITELLM_KEY_FILE = keyPath;
// Port 0 never listens: Midscene's own client gets an endpoint that refuses every call.
const ENDPOINTS = { Gateway: site.litellm, Nowhere: 'http://127.0.0.1:0/v1' };
const FAMILIES = { Gpt: 'gpt-5', Glm: 'glm-v' };

// The one Claude model a native case may run with, and only at stage large: through agent-run, proved by haiku.jsonl.
const STAGE_CLAUDE = 'claude-opus-5-5';
/** A native case, cases/<slug>.yaml, as opposed to cases/e2e/ and cases/eval/. */
export const isNativeCase = (casePath: string) => /^cases\/[^/]+\.ya?ml$/.test(casePath);

const unknownModel = (model: string | undefined) => new Error(`unknown model ${model}`);
// Requested model id to its Midscene family, endpoint and key; any other id is refused, never replaced. Claude answers only
// the checks of cases/e2e/ and cases/eval/ through agent-run (nodes/haiku.ts), never Midscene itself.
function modelSpec(model: string): ModelSpec {
  const spec = callOp(OPS.model_spec, { id: text(model), route: routeOf(model) });
  if (!spec) throw unknownModel(model);
  return spec;
}

const message = (error: unknown) => (error instanceof Error ? error.message : `${error}`);

// The child's whole env. HEADLESS and SLOW_MO come from the console's env, MSQA_VERIFY_DB only from the run, never from the
// host. `key` is the gateway's, and reaches the child only when the rule sends its model there.
// Model undefined (a Playwright run): no MIDSCENE_MODEL_* variable at all, so no key either.
export function childEnv(model: string | undefined, runDir: string, tmp: string, targetEnv: Record<string, string>, key: string, host: NodeJS.ProcessEnv = process.env, verifyDb?: boolean): Record<string, string> {
  const names = Object.keys(targetEnv);
  const answer = callOp(OPS.child_env, {
    model: model === undefined ? null : { id: text(model), route: routeOf(model) },
    has_tmp: tmp !== '',
    target_names: names.map(text),
    headless: maybeText(host.HEADLESS),
    slow_mo: maybeText(host.SLOW_MO),
    host: hostVars(host),
    verify_db: verifyDb ?? null,
  });
  if (answer.tag === 'UnknownModel') throw unknownModel(model);
  if (answer.tag === 'NoTmp') throw new Error('childEnv needs the run private TMPDIR');
  if (answer.tag === 'Foreign') throw new Error(`target variables outside TARGET_*: ${names.filter((_, at) => answer.value[at]).join(', ')}`);
  if (answer.tag === 'Headless') throw new Error('HEADLESS must be true or false');
  if (answer.tag === 'SlowMo') throw new Error('SLOW_MO must be a number of milliseconds');
  const { kept, is_headless, slow_mo, display, fills_runtime, model: spec, verifies_db } = answer.value;
  return {
    ...keptVars(host, kept),
    ...(display && { WAYLAND_DISPLAY: textOf(display) }),
    ...(fills_runtime && { XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` }),
    ...targetEnv,
    HEADLESS: `${is_headless}`,
    SLOW_MO: textOf(slow_mo),
    // Chromium's profile lands here too, so its processes can be found by this value (see leftovers).
    TMPDIR: tmp,
    MIDSCENE_RUN_DIR: runDir,
    ...(spec && model !== undefined && {
      MIDSCENE_MODEL_NAME: model,
      MIDSCENE_MODEL_FAMILY: FAMILIES[spec.family],
      MIDSCENE_MODEL_BASE_URL: ENDPOINTS[spec.endpoint],
      MIDSCENE_MODEL_API_KEY: { Gateway: key, Dummy: 'dummy' }[spec.key],
    }),
    MSQA_VERIFY_DB: `${verifies_db}`,
    // child.ts and playwright-runtime.ts read the case from the console's pack, whatever the default is.
    MSQA_PACK: PACK,
  };
}

// The case file as it was queued: a regular file under root/cases (root is the pack), no symlink on the way, the same sha256.
export function checkCase(root: string, casePath: string, hash: string | undefined): void {
  // The pack's midscene.config.ts loads the .env at the root of this checkout and Midscene's CLI the one of its working directory:
  // either would replace the model and target set here.
  const hasEnv = (dir: string) => lstatSync(join(dir, '.env'), { throwIfNoEntry: false }) !== undefined;
  const file = join(root, casePath);
  // The path as it is written, not normalized: one with `..` in it is never in its place, so its file is not read.
  const isInPlace = Boolean(lstatSync(file, { throwIfNoEntry: false })?.isFile()) && realpathSync(file) === `${realpathSync(root)}/${casePath}`;
  const flaw = callOp(OPS.check_case, {
    pack_has_env: hasEnv(root),
    engine_has_env: hasEnv(ROOT),
    path: text(casePath),
    is_in_place: isInPlace,
    queued: maybeText(hash),
    actual: isInPlace ? text(createHash('sha256').update(readFileSync(file)).digest('hex')) : null,
  });
  if (flaw === null) return;
  throw new Error({
    PackEnv: '.env exists in the scenario pack; move it away first',
    EngineEnv: '.env exists in the Midscene project; move it away first',
    BadPath: `bad case path ${casePath}`,
    NotRegular: `${casePath} is not a regular file under cases/`,
    NoHash: `${casePath} was queued without a hash`,
    Changed: `${casePath} changed since it was queued`,
  }[flaw]);
}

const kill = (pid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
};

// A file of /proc, or undefined once its process is gone and for a process of another user.
function readProc(pid: string, file: string): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/${file}`, 'latin1');
  } catch {
    return undefined;
  }
}

// One look at the machine's processes: the rule says which belong to the run, by its process group or by its TMPDIR in their
// env (Playwright starts Chromium in a group of its own), and whether to go on.
// shortcut: Linux /proc only and a process that rewrites its env escapes the TMPDIR match; fine on this machine.
function look(pgid: number, tmp: string, attempt: number) {
  const mark = `TMPDIR=${tmp}`;
  const processes = readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const stat = readProc(name, 'stat');
    if (!stat) return [];
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // The kernel writes group -1 for a process it is taking apart; 0 is no process group of ours either.
    return [{ pid: Number(name), state: state.charCodeAt(0), group: group === '-1' ? 0 : Number(group), is_marked: readProc(name, 'environ')?.split('\0').includes(mark) ?? false }];
  });
  return callOp(OPS.sweep, { group: pgid > 0 ? pgid : null, attempt, processes });
}

/** The live processes of one run now. A pgid that is not positive names no group, so only the TMPDIR counts. */
export function leftovers(pgid: number, tmp: string): number[] {
  const step = look(pgid, tmp, 0);
  return step.tag === 'Kill' ? [...step.value] : [];
}

// True once nothing of the run is left, false if something survived every SIGKILL.
async function sweep(pgid: number, tmp: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const step = look(pgid, tmp, attempt);
    if (step.tag !== 'Kill') return step.tag === 'Clean';
    for (const pid of step.value) kill(pid, 'SIGKILL');
    await sleep(limits().sweep_ms);
  }
}

/** The child has ended, but nobody could tell what it left running, so its target stays blocked. */
export class UnsweptError extends Error {
  constructor(cause: unknown) {
    super(`the processes of this run may still be alive: ${message(cause)}`, { cause });
  }
}

export interface ChildOutcome {
  code: number | null;
  stopped?: 'aborted' | 'timeout';
  stderr: string;
  clean: boolean;
}

const STOPPED = { Aborted: 'aborted', TimedOut: 'timeout' } as const;

// Starts argv in its own process group. The rule says when the group gets SIGTERM (abort or timeout) and SIGKILL (after graceMs);
// here are only the clock, the timer and the signals. If the rule cannot be asked, the group is killed and the error thrown.
// After exit, whatever the run left behind is killed; clean says whether that worked. env.TMPDIR must be private to the run.
export async function runChild(
  argv: string[],
  options: { cwd: string; env: Record<string, string>; signal: AbortSignal; timeoutMs: number; graceMs?: number },
): Promise<ChildOutcome> {
  const { cwd, env, signal, timeoutMs, graceMs = limits().grace_ms } = options;
  const [command, ...args] = argv;
  if (!command || !env.TMPDIR) throw new Error('runChild needs a command and a private TMPDIR');
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const pid = child.pid;
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  let hasExited = false;
  let stop = null as Stop | null;
  let failed = undefined as { error: unknown } | undefined;
  // 'exit', not 'close': a leftover holding stderr open must not hang the run.
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', (code) => {
      hasExited = true;
      clearTimeout(timer);
      resolve(code);
    });
    child.once('error', (error) => child.pid === undefined && reject(error));
  });
  const next = (group: number): void => {
    const elapsed_ms = Math.floor(performance.now() - started);
    const action = callOp(operations.next_action, {
      elapsed_ms, limit_ms: timeoutMs, grace_ms: graceMs, is_aborted: signal.aborted, has_exited: hasExited, stop,
    });
    if (action.tag === 'Wait') timer = setTimeout(watch, action.value);
    if (action.tag === 'Terminate') {
      stop = { why: action.value, at_ms: elapsed_ms, is_forced: false };
      kill(-group, 'SIGTERM');
      next(group);
    }
    if (action.tag === 'Kill') {
      stop = stop && { ...stop, is_forced: true };
      kill(-group, 'SIGKILL');
    }
  };
  // Runs in a timer and in an abort listener, where a throw would end the console.
  const watch = () => {
    clearTimeout(timer);
    if (pid === undefined || failed) return;
    try {
      next(pid);
    } catch (error) {
      failed = { error };
      kill(-pid, 'SIGKILL');
    }
  };
  signal.addEventListener('abort', watch, { once: true });
  watch();
  try {
    const code = await exited;
    const clean = await sweep(pid as number, env.TMPDIR).catch((error: unknown) => {
      throw new UnsweptError(error);
    });
    if (failed) throw clean ? failed.error : new UnsweptError(failed.error);
    return { code, stopped: stop ? STOPPED[stop.why] : undefined, stderr, clean };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', watch);
    child.stderr?.destroy();
    if (child.connected) child.disconnect();
  }
}

// One check of the custom nodes, as nodes/haiku.ts logs it in runDir/haiku.jsonl: a Claude Code run through agent-run,
// or one LiteLLM chat completion with the id the gateway gave it. Other fields are ignored. The rule says what a line proves.
const decodeCheckRun = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ runner: Schema.String, run_id: Schema.String, model: Schema.String })));
function checkRun(line: string): CheckRun | null {
  const run = Option.getOrUndefined(decodeCheckRun(line));
  return run ? { runner: text(run.runner), run_id: text(run.run_id), model: text(run.model), route: routeOf(run.model) } : null;
}

// The lines of runDir/haiku.jsonl, undefined unless it is a regular file.
function runLog(runDir: string): string[] | undefined {
  const file = join(runDir, 'haiku.jsonl');
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8').split('\n') : undefined;
}
const evidence = (casePath: string, summary: string | undefined, runDir: string): Evidence =>
  ({ path: text(casePath), summary: maybeText(summary), log: (runLog(runDir) ?? []).map(checkRun) });

const usedOther = (actual: Uint8Array, expected: string | undefined) => `the run used ${textOf(actual)}, not the requested ${expected}`;

// The model the run used: the summary's, else for ported cases, whose checks go through nodes/haiku.ts, one from
// runDir/haiku.jsonl, a regular file. With `expected`, any other model throws, so the run can never pass on it.
export function actualModel(casePath: string, model: string | undefined, runDir: string, expected?: string): string | undefined {
  const actual = callOp(OPS.actual_model, { evidence: evidence(casePath, model, runDir), expected: maybeText(expected) });
  if (actual.tag === 'Other') throw new Error(usedOther(actual.value, expected));
  return actual.tag === 'Used' ? textOf(actual.value) : undefined;
}

/** For child.ts: a Claude stage run answers only through agent-run, so runDir/haiku.jsonl, a regular file, must hold a claude
 * run of exactly `model` with its own run_id for each of `calls` calls (at least one), and no other line. */
export function checkClaudeRuns(runDir: string, model: string, calls: number): void {
  const lines = runLog(runDir)?.filter(Boolean).map(checkRun);
  const runs = callOp(OPS.claude_runs, { model: text(model), calls, log: lines ? { lines } : null });
  if (runs.tag === 'Enough') return;
  throw new Error({
    Missing: 'haiku.jsonl missing',
    Unproved: 'haiku.jsonl has a line that proves no run',
    OtherModel: `haiku.jsonl names another model than ${model}`,
    TooFew: `haiku.jsonl has ${runs.tag === 'TooFew' ? runs.value : 0} agent-run runs of ${model} for ${calls} calls`,
  }[runs.tag]);
}

// Why child.ts wrote no stage proof: the code it prints after MSQA_STAGE_REFUSED on stderr, and the words the console shows for
// it. The error itself may quote the model's reply, so only the rule reads it.
const STAGE_REFUSALS: Record<Refusal, readonly [code: string, words: string]> = {
  GeminiError: ['gemini-error', 'Gemini Decision 2 gave no valid answer'],
  CaptureError: ['capture-error', 'the final screenshot is missing or invalid'],
  ModelRefused: ['model-refused', 'the model refused the run'],
  WrongModel: ['wrong-model', 'a call or run was not on the requested model'],
  MissingProof: ['missing-proof', 'haiku.jsonl lacks an agent-run run of the model for each call'],
  NoAnswer: ['no-answer', 'the model gave no answer in time'],
  AgentRunFailed: ['agent-run-failed', 'agent-run failed or ended without a reply'],
  InvalidReply: ['invalid-reply', 'the model reply was invalid'],
  LitellmFailed: ['litellm-failed', 'the LiteLLM call failed'],
  StepMismatch: ['step-mismatch', 'the observed steps do not match the plan'],
  NoPlan: ['no-plan', 'no model call and no deterministic plan'],
  NoSummary: ['no-summary', 'no single passing summary'],
  CaseChanged: ['case-changed', 'the case file is not the queued one'],
  Unexpected: ['error', 'an unexpected error'],
};

/** The one stderr line child.ts writes when it refuses a stage proof: a fixed marker and a code, never the error's text. */
export const stageMarker = (error: unknown): string => `MSQA_STAGE_REFUSED ${STAGE_REFUSALS[callOp(OPS.stage_refusal, prose(message(error)))][0]}`;

// The case as a private spec, alone in its directory so --config finds nothing else. `.mts` keeps it ESM: no package.json
// above the run's TMPDIR says "type": "module". Playwright's output goes next to it, outside runDir/test-results.
function playwrightArgv(run: Run, tmp: string): string[] {
  const specDir = join(tmp, 'spec');
  mkdirSync(specDir, { mode: 0o700 });
  writeFileSync(join(specDir, 'case.spec.mts'), io.playwrightSpec(run.casePath, run.hash as string, true), { flag: 'wx', mode: 0o600 });
  return [process.execPath, PLAYWRIGHT_CLI, 'test', '--config', specDir, '--output', join(tmp, 'output'),
    '--reporter=dot', '--workers=1', '--retries=0', '--timeout=900000'];
}

// Why a Playwright summary that says success is not one: it passes only on exit 0 with steps, every one passed.
function playwrightGap(code: number | null, steps: Run['steps'] = []): string | undefined {
  const gap = callOp(OPS.playwright_gap, { code, statuses: steps.map((step) => text(step.status)) });
  if (gap === null) return undefined;
  if (gap.tag === 'Exit') return `playwright exited with ${code} after a passing summary`;
  if (gap.tag === 'NoSteps') return 'playwright summary has no steps';
  return `playwright step ${steps[gap.value].name} is ${steps[gap.value].status}`;
}

// A staged Midscene run names its model only through runDir/stage-proof.json and passes only with that proof and exit 0.
// A summary that did not pass keeps its own status. A missing proof names the child's reason.
function checkStage(run: Run, result: Run, runDir: string, { code, stderr }: ChildOutcome): { actualModel?: string; gap?: string; decision?: Run['decision'] } {
  let proof: ReturnType<typeof readStageProof> | undefined;
  let flaw = '';
  try {
    proof = readStageProof(runDir, { model: run.model ?? '', hash: run.hash ?? '' }, result.model);
  } catch (error) {
    rethrowRattle(error);
    flaw = message(error);
  }
  const answer = callOp(OPS.check_stage, {
    has_passed: result.status === 'passed',
    proof: maybeText(proof?.model),
    is_missing: !lstatSync(join(runDir, 'stage-proof.json'), { throwIfNoEntry: false }),
    code,
    stderr: prose(stderr),
    evidence: evidence(run.casePath, result.model, runDir), // the checks' log may not name another model either
  });
  if (answer.tag === 'Quiet') return {};
  if (answer.tag === 'Unproven') {
    const { other_model, child } = answer.value;
    const why = other_model ? usedOther(other_model, proof?.model) : flaw;
    // Nothing else of stderr is quoted.
    const reason = child && (child.tag === 'Named' ? `child.ts: ${STAGE_REFUSALS[child.value][1]}` : `child exited with ${code} and gave no stage reason`);
    return { gap: `stage ${run.stage} unproven: ${why}${reason ? `; ${reason}` : ''}` };
  }
  return {
    actualModel: proof?.model,
    decision: proof?.decision,
    gap: answer.tag === 'BadExit' ? `stage ${run.stage} child exited with ${code} after a passing summary` : undefined,
  };
}

export async function execute(run: Run, dir: string, signal: AbortSignal): Promise<Run> {
  const startedAt = run.startedAt ?? new Date().toISOString();
  const warnings: string[] = [];
  let blocked = false;
  let isUnswept = false;
  let key = '';
  // Never let the LiteLLM key reach a stored message, even through the child's stderr.
  const scrub = (text: string) => redact(key ? text.replaceAll(key, '[redacted]') : text);
  try {
    if (isLocalCase(run.casePath) || run.target === LOCAL) {
      return await (isInvitation(run.casePath) ? executeInvitation : executeLocalCase)({ ...run, startedAt }, signal, runChild, dir);
    }
    const playwright = run.engine === 'playwright';
    const model = run.model ?? '';
    // Playwright Test: no model, no LiteLLM key, database checks on, on app-test only.
    if (playwright && (run.model !== undefined || run.verifyDb !== true || run.target !== site.testUrl))
      throw new Error(`playwright runs need no model, verifyDb true and target ${site.testUrl}`);
    const spec = playwright ? undefined : modelSpec(model);
    // Browser cases: LiteLLM only, even for a Haiku agent-run does not route; Opus 5.5 too at stage large, its calls through
    // agent-run (child.ts). cases/e2e/: also Claude. cases/eval/: Haiku only.
    const stageClaude = model === STAGE_CLAUDE && run.stage === 'large' && isNativeCase(run.casePath);
    const triage = model === TRIAGE && run.stage === 'large' && isNativeCase(run.casePath);
    if (spec && !stageClaude && !triage && ((!isPorted(run.casePath) && spec.endpoint !== 'Gateway') || !eligibleModels(run.casePath, [model]).length))
      throw new Error(`model ${model} may not run ${run.casePath}`);
    checkCase(PACK, run.casePath, run.hash);
    if ((playwright || triage) && !io.playwrightPlan(run.casePath, readFileSync(join(PACK, run.casePath), 'utf8')))
      throw new Error(`${run.casePath} has no playwright plan`);
    // Ported cases (cases/e2e/, cases/eval/): Haiku on app-test only, and T768 only while no Resend key is set.
    await checkPort(run, PACK, signal);
    const limitMs = limits(isCatalogueEval(run.casePath)).run_ms;
    if (!/^[\w-]+$/.test(run.id)) throw new Error('bad run id');
    const runDir = join(dir, 'runs', run.id);
    mkdirSync(join(dir, 'runs'), { recursive: true });
    mkdirSync(runDir); // fails if it exists: two runs never share results
    // Chromium's SingletonSocket lives under TMPDIR and a socket path must fit in 108 bytes, so not under runDir.
    const tmp = mkdtempSync('/tmp/msqa-');

    let outcome: ChildOutcome | undefined;
    try {
      try {
        const targetEnv = await prepare(run, dir, signal);
        signal.throwIfAborted();
        if (spec?.key === 'Gateway') key = readFileSync(LITELLM_KEY_FILE, 'utf8').trim();
        const env = childEnv(playwright ? undefined : model, runDir, tmp, targetEnv, key, process.env, run.verifyDb);
        // child.ts writes runDir/stage-proof.json for this stage and case hash.
        if (!playwright && run.stage !== undefined) {
          if ((run.stage !== 'large' && run.stage !== 'small') || !/^[0-9a-f]{64}$/.test(run.hash ?? ''))
            throw new Error('a staged run needs stage large or small and a sha256 case hash');
          env.MSQA_STAGE = run.stage;
          env.MSQA_HASH = run.hash as string;
        }
        const argv = playwright ? playwrightArgv(run, tmp) : [process.execPath, '--import', 'tsx', io.child, 'midscene.config.ts', run.casePath];
        outcome = await runChild(argv, {
          cwd: ROOT,
          env,
          signal,
          timeoutMs: limitMs,
        });
      } finally {
        try {
          await release(run, dir);
        } catch (error) {
          blocked = true;
          warnings.push(`release ${message(error)}`);
        }
      }
    } catch (error) {
      isUnswept = error instanceof UnsweptError;
      throw error;
    } finally {
      // No outcome means the child never started, or isUnswept; a run with survivors keeps its TMPDIR.
      if (outcome?.clean !== false && !isUnswept) rmSync(tmp, { recursive: true, force: true });
    }
    if (!outcome.clean) {
      blocked = true;
      warnings.push('processes of this run survived SIGKILL');
    }

    const stop = outcome.stopped && {
      status: outcome.stopped === 'timeout' ? ('error' as const) : ('interrupted' as const),
      error: outcome.stopped === 'timeout' ? `timed out after ${limitMs / 60_000} min` : 'aborted',
    };
    const results = join(runDir, 'test-results');
    const [name, ...extra] = existsSync(results) ? readdirSync(results) : [];
    // The catch below marks an aborted run interrupted, anything else error.
    if (name === undefined || extra.length)
      throw new Error(stop ? stop.error : `child exited with ${outcome.code} and ${extra.length ? 'several summaries' : 'no summary'}: ${outcome.stderr}`);
    const result = readResult(join(results, name, 'summary.json'), runDir);
    if (result.casePath !== run.casePath) throw new Error(`summary is for ${result.casePath}`);
    if (playwright && result.model !== undefined) throw new Error(`playwright summary names model ${result.model}`);
    const gap = playwright && result.status === 'passed' ? playwrightGap(outcome.code, result.steps) : undefined;
    const staged = !playwright && run.stage !== undefined ? checkStage(run, result, runDir, outcome) : undefined;
    // Playwright writes no HTML report; its absence is no warning there.
    const all = [...(result.warnings ?? []).filter((warning) => !playwright || warning !== 'report missing'), ...warnings.map(scrub)];
    return {
      ...result,
      ...(staged?.decision?.opusAccepted === false && { status: 'failed' as const, error: 'Gemini Decision 2 și Opus 5.5 au respins verificarea.' }),
      ...(gap && { status: 'error' as const, error: gap }),
      ...(staged?.gap && { status: 'error' as const, error: scrub(staged.gap) }),
      ...stop,
      id: run.id,
      hash: run.hash,
      parentId: run.parentId,
      target: run.target,
      queuedAt: run.queuedAt,
      batchId: run.batchId,
      model: run.model,
      engine: run.engine,
      stage: playwright ? undefined : run.stage,
      verifyDb: run.verifyDb,
      actualModel: playwright ? undefined : staged ? staged.actualModel : actualModel(run.casePath, result.model, runDir, model),
      ...(staged?.decision && { decision: staged.decision }),
      warnings: all.length ? all : undefined,
      blocked: blocked || undefined,
    };
  } catch (error) {
    const endedAt = new Date().toISOString();
    return {
      ...run,
      status: signal.aborted ? 'interrupted' : 'error',
      startedAt,
      endedAt,
      durationMs: Date.parse(endedAt) - Date.parse(startedAt),
      error: scrub(message(error)),
      warnings: warnings.length ? warnings.map(scrub) : undefined,
      blocked: blocked || isUnswept || error instanceof UnsweptError || undefined,
    };
  }
}
