import { isInvitation, executeInvitation, LOCAL } from './invitations.ts';
// Runs one claimed case: checks the case file, prepares the target, starts child.ts (or Playwright Test for a run with
// engine 'playwright') with a strict env and a private MIDSCENE_RUN_DIR, reads the summary, then kills whatever the child
// left behind, Chromium included.
import { keyPath, site } from './site.ts';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { eligibleModels, isLiteModel, reviewerRunner, TRIAGE } from './models.ts';
import { loadPack, PACK } from './pack.ts';
import { playwrightPlan, playwrightSpec } from './playwright-plan.ts';
import { readResult, redact } from './result.ts';
import { readStageProof } from './stage-proof.ts';
import type { Run } from './store.ts';

// The pack says which run a ported case may start, and starts and stops the probe instances.
const { checkPort, isCatalogueEval, isPorted, PORT_MODEL, prepare, release, targets } = await loadPack();
export { targets };

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
// Tests replace the case-to-spec step to run Playwright Test on a fixture, and child.ts with a fixture child.
export const io = { playwrightPlan, playwrightSpec, child: CHILD };

// The engine: its node_modules and the .env the pack's project would load. The cases and midscene.config.ts are in PACK.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLAYWRIGHT_CLI = join(ROOT, 'node_modules', 'playwright', 'cli.js');
const LIMIT_MS = 16 * 60_000;
// the app's catalogue.eval.ts may take 24 h; 2 min more for Midscene around it.
const CATALOGUE_LIMIT_MS = 24 * 60 * 60_000 + 2 * 60_000;
// Same gateway and key file as run-pilot.sh.
const LITELLM = site.litellm;
const LITELLM_KEY_FILE = keyPath;
// Port 0 never listens: Midscene's own client gets an endpoint that refuses every call.
const NOWHERE = 'http://127.0.0.1:0/v1';

// Haiku is Claude even when agent-run routes no reviewer to it, as in nodes/haiku.ts.
const isClaude = (id: string) => id === PORT_MODEL || reviewerRunner(id) === 'claude';
// The one Claude model a native case may run with, and only at stage large: through agent-run, proved by haiku.jsonl.
const STAGE_CLAUDE = 'claude-opus-5-5';
/** A native case, cases/<slug>.yaml, as opposed to cases/e2e/ and cases/eval/. */
export const isNativeCase = (casePath: string) => /^cases\/[^/]+\.ya?ml$/.test(casePath);

// Requested model id to its Midscene family and endpoint; any other id is refused, never replaced. Claude answers only
// the checks of cases/e2e/ and cases/eval/ through agent-run (nodes/haiku.ts), never Midscene itself.
function modelSpec(model: string) {
  if (isLiteModel(model)) return { family: model.startsWith('sub/gpt-') ? 'gpt-5' : 'glm-v', baseUrl: LITELLM };
  if (isClaude(model) || model === TRIAGE) return { family: 'glm-v', baseUrl: NOWHERE };
  throw new Error(`unknown model ${model}`);
}

// The only host variables the child sees: what Node, Chromium on the desktop and docker compose need.
const HOST_VARS = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'DOCKER_HOST'];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The child's whole env. HEADLESS (default false, a visible window as in the pilot) and SLOW_MO come from the console's env.
// MSQA_VERIFY_DB comes only from the run: 'false' only for an explicit false, never from the host.
// Model undefined (a Playwright run): no MIDSCENE_MODEL_* variable at all, so no key either.
export function childEnv(model: string | undefined, runDir: string, tmp: string, targetEnv: Record<string, string>, key: string, host: NodeJS.ProcessEnv = process.env, verifyDb?: boolean): Record<string, string> {
  const spec = model === undefined ? undefined : { name: model, ...modelSpec(model) };
  if (!tmp) throw new Error('childEnv needs the run private TMPDIR');
  const foreign = Object.keys(targetEnv).filter((name) => !/^TARGET_[A-Z0-9_]+$/.test(name));
  if (foreign.length) throw new Error(`target variables outside TARGET_*: ${foreign.join(', ')}`);
  const headless = host.HEADLESS ?? 'false';
  const slowMo = host.SLOW_MO ?? '300';
  if (headless !== 'true' && headless !== 'false') throw new Error('HEADLESS must be true or false');
  if (!/^\d{1,5}$/.test(slowMo)) throw new Error('SLOW_MO must be a number of milliseconds');
  const env: Record<string, string> = {};
  for (const name of HOST_VARS) {
    const value = host[name];
    if (value) env[name] = value;
  }
  if (headless === 'false') {
    env.WAYLAND_DISPLAY ??= 'wayland-1';
    env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid?.()}`;
  }
  return {
    ...env,
    ...targetEnv,
    HEADLESS: headless,
    SLOW_MO: slowMo,
    // Chromium's profile lands here too, so its processes can be found by this value (see leftovers).
    TMPDIR: tmp,
    MIDSCENE_RUN_DIR: runDir,
    ...(spec && {
      MIDSCENE_MODEL_NAME: spec.name,
      MIDSCENE_MODEL_FAMILY: spec.family,
      MIDSCENE_MODEL_BASE_URL: spec.baseUrl,
      MIDSCENE_MODEL_API_KEY: key,
    }),
    MSQA_VERIFY_DB: verifyDb === false ? 'false' : 'true',
    // child.ts and playwright-runtime.ts read the case from the console's pack, whatever the default is.
    MSQA_PACK: PACK,
  };
}

// The case file as it was queued: a regular file under root/cases (root is the pack), no symlink on the way, the same sha256.
export function checkCase(root: string, casePath: string, hash: string | undefined): void {
  // The pack's midscene.config.ts loads the .env at the root of this checkout and Midscene's CLI the one of its working directory:
  // either would replace the model and target set here.
  for (const dir of [root, ROOT])
    if (lstatSync(join(dir, '.env'), { throwIfNoEntry: false })) throw new Error(`.env exists in ${dir === root ? 'the scenario pack' : 'the Midscene project'}; move it away first`);
  if (posix.normalize(casePath) !== casePath || !casePath.startsWith('cases/') || !/\.ya?ml$/.test(casePath)) throw new Error(`bad case path ${casePath}`);
  const file = join(root, casePath);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== join(realpathSync(root), casePath))
    throw new Error(`${casePath} is not a regular file under cases/`);
  if (!hash) throw new Error(`${casePath} was queued without a hash`);
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== hash) throw new Error(`${casePath} changed since it was queued`);
}

const kill = (pid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
};

// Live processes of one run: in the child's process group, or carrying its TMPDIR in their env (Playwright starts
// Chromium in a group of its own). Zombies do not count.
// shortcut: Linux /proc only and a process that rewrites its env escapes the TMPDIR match; fine on this machine.
export function leftovers(pgid: number, tmp: string): number[] {
  const mark = `TMPDIR=${tmp}`;
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z') return [];
      return Number(group) === pgid || readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(mark) ? [Number(name)] : [];
    } catch {
      return [];
    }
  });
}

// True once nothing of the run is left, false if something survived 5 s of SIGKILL.
async function sweep(pgid: number, tmp: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const left = leftovers(pgid, tmp);
    if (left.length === 0) return true;
    for (const pid of left) kill(pid, 'SIGKILL');
    await sleep(250);
  }
  return false;
}

export interface ChildOutcome {
  code: number | null;
  stopped?: 'aborted' | 'timeout';
  stderr: string;
  clean: boolean;
}

// Starts argv in its own process group; on abort or timeout sends the group SIGTERM, then SIGKILL after graceMs.
// After exit, whatever the run left behind is killed; clean says whether that worked. env.TMPDIR must be private to the run.
export async function runChild(
  argv: string[],
  options: { cwd: string; env: Record<string, string>; signal: AbortSignal; timeoutMs: number; graceMs?: number },
): Promise<ChildOutcome> {
  const { cwd, env, signal, timeoutMs, graceMs = 10_000 } = options;
  const [command, ...args] = argv;
  if (!command || !env.TMPDIR) throw new Error('runChild needs a command and a private TMPDIR');
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  // 'exit', not 'close': a leftover holding stderr open must not hang the run.
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', (error) => child.pid === undefined && reject(error));
  });
  const pid = child.pid;
  let stopped: ChildOutcome['stopped'];
  let force: NodeJS.Timeout | undefined;
  const stop = (why: 'aborted' | 'timeout') => {
    if (stopped || pid === undefined) return;
    stopped = why;
    kill(-pid, 'SIGTERM');
    force = setTimeout(() => kill(-pid, 'SIGKILL'), graceMs);
  };
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  const onAbort = () => stop('aborted');
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    const code = await exited;
    clearTimeout(force);
    const clean = await sweep(pid as number, env.TMPDIR);
    return { code, stopped, stderr, clean };
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal.removeEventListener('abort', onAbort);
    child.stderr?.destroy();
    if (child.connected) child.disconnect();
  }
}

// One check of the custom nodes, as nodes/haiku.ts logs it in runDir/haiku.jsonl: a Claude Code run through agent-run,
// or one LiteLLM chat completion with the id the gateway gave it. Other fields are ignored.
const decodeCheckRun = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([
  Schema.Struct({
    runner: Schema.Literal('claude'),
    run_id: Schema.String.check(Schema.isUUID()),
    model: Schema.String.check(Schema.makeFilter(isClaude)),
  }),
  Schema.Struct({
    runner: Schema.Literal('litellm'),
    run_id: Schema.String.check(Schema.isPattern(/^[\w.:-]{1,200}$/)),
    model: Schema.String.check(Schema.makeFilter(isLiteModel)),
  }),
])));

// The model the run used: the summary's, else for ported cases, whose checks go through nodes/haiku.ts, one from
// runDir/haiku.jsonl, a regular file. With `expected`, any other model throws, so the run can never pass on it.
export function actualModel(casePath: string, model: string | undefined, runDir: string, expected?: string): string | undefined {
  const file = join(runDir, 'haiku.jsonl');
  const logged = model === undefined && isPorted(casePath) && lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, 'utf8').split('\n').flatMap((line) => Option.toArray(decodeCheckRun(line)).map((run) => run.model))
    : [];
  const actual = model ?? logged.find((id) => id !== expected) ?? logged[0];
  if (expected !== undefined && actual !== undefined && actual !== expected) throw new Error(`the run used ${actual}, not the requested ${expected}`);
  return actual;
}

/** For child.ts: a Claude stage run answers only through agent-run, so runDir/haiku.jsonl, a regular file, must hold a claude
 * run of exactly `model` with its own run_id for each of `calls` calls (at least one), and no other line. */
export function checkClaudeRuns(runDir: string, model: string, calls: number): void {
  const file = join(runDir, 'haiku.jsonl');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('haiku.jsonl missing');
  const ids = new Set<string>();
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const run = Option.getOrUndefined(decodeCheckRun(line));
    if (!run) throw new Error('haiku.jsonl has a line that proves no run');
    if (run.runner !== 'claude' || run.model !== model) throw new Error(`haiku.jsonl names another model than ${model}`);
    ids.add(run.run_id);
  }
  if (ids.size < Math.max(calls, 1)) throw new Error(`haiku.jsonl has ${ids.size} agent-run runs of ${model} for ${calls} calls`);
}

// Why child.ts wrote no stage proof. It prints only `MSQA_STAGE_REFUSED <code>` on stderr; the error itself may quote the
// model's reply. The first pattern the message matches picks the code; model-refused goes first, so the reason it quotes picks no other.
const STAGE_REFUSALS = {
  'gemini-error': ['Gemini Decision 2 gave no valid answer', /Gemini decision|Gemini key|openrouter-voice/],
  'capture-error': ['the final screenshot is missing or invalid', /triage: invalid capture/],
  'model-refused': ['the model refused the run', /refused the run/],
  'wrong-model': ['a call or run was not on the requested model', /\b(runner|model) invalid_value|is neither|is not a LiteLLM route|another model|not all on/],
  'missing-proof': ['haiku.jsonl lacks an agent-run run of the model for each call', /haiku\.jsonl/],
  'no-answer': ['the model gave no answer in time', /gave no answer within/],
  'agent-run-failed': ['agent-run failed or ended without a reply', /agent-run|without a reply/],
  'invalid-reply': ['the model reply was invalid', /is invalid|is not JSON|neither content nor tool_calls|not a tool of the request|not content only/],
  'litellm-failed': ['the LiteLLM call failed', /LiteLLM|MIDSCENE_MODEL_API_KEY/],
  'step-mismatch': ['the observed steps do not match the plan', /observed steps for|is not the planned|did not pass|has no duration|no plain phase/],
  'no-plan': ['no model call and no deterministic plan', /no deterministic plan/],
  'no-summary': ['no single passing summary', /summar/],
  'case-changed': ['the case file is not the queued one', /changed since it was queued|not a regular file|bad case path|without a hash|\.env exists/],
  error: ['an unexpected error', /(?!)/],
} as const satisfies Record<string, readonly [string, RegExp]>;
const STAGE_LINE = /^MSQA_STAGE_REFUSED ([a-z-]{1,40})$/gm;

/** The one stderr line child.ts writes when it refuses a stage proof: a fixed marker and a code, never the error's text. */
export function stageMarker(error: unknown): string {
  const text = message(error);
  const code = Object.entries(STAGE_REFUSALS).find(([, [, pattern]]) => pattern.test(text))?.[0] ?? 'error';
  return `MSQA_STAGE_REFUSED ${code}`;
}

// The reason of the child's last marker line; the rest of stderr is never quoted.
function childReason(stderr: string, code: number | null): string {
  const marked = [...stderr.matchAll(STAGE_LINE)].at(-1)?.[1];
  return marked !== undefined && Object.hasOwn(STAGE_REFUSALS, marked)
    ? `child.ts: ${STAGE_REFUSALS[marked as keyof typeof STAGE_REFUSALS][0]}`
    : `child exited with ${code} and gave no stage reason`;
}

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
  if (code !== 0) return `playwright exited with ${code} after a passing summary`;
  if (!steps.length) return 'playwright summary has no steps';
  const step = steps.find((item) => item.status !== 'passed');
  if (step) return `playwright step ${step.name} is ${step.status}`;
}

// A staged Midscene run names its model only through runDir/stage-proof.json and passes only with that proof and exit 0.
// A summary that did not pass keeps its own status. A missing proof names the child's reason.
function checkStage(run: Run, result: Run, runDir: string, { code, stderr }: ChildOutcome): { actualModel?: string; gap?: string; decision?: Run['decision'] } {
  let proved: string;
  let decision: Run['decision'];
  try {
    const proof = readStageProof(runDir, { model: run.model ?? '', hash: run.hash ?? '' }, result.model);
    proved = proof.model;
    decision = proof.decision;
    actualModel(run.casePath, result.model, runDir, proved); // the checks' log may not name another model either
  } catch (error) {
    if (result.status !== 'passed') return {};
    const missing = !lstatSync(join(runDir, 'stage-proof.json'), { throwIfNoEntry: false });
    return { gap: `stage ${run.stage} unproven: ${message(error)}${missing ? `; ${childReason(stderr, code)}` : ''}` };
  }
  return { actualModel: proved, decision, gap: result.status === 'passed' && code !== 0 ? `stage ${run.stage} child exited with ${code} after a passing summary` : undefined };
}

export async function execute(run: Run, dir: string, signal: AbortSignal): Promise<Run> {
  const startedAt = run.startedAt ?? new Date().toISOString();
  const warnings: string[] = [];
  let blocked = false;
  let key = '';
  // Never let the LiteLLM key reach a stored message, even through the child's stderr.
  const scrub = (text: string) => redact(key ? text.replaceAll(key, '[redacted]') : text);
  try {
    if (isInvitation(run.casePath) || run.target === LOCAL) {
      return await executeInvitation({ ...run, startedAt }, signal, runChild, dir);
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
    if (spec && !stageClaude && !triage && ((!isPorted(run.casePath) && spec.baseUrl !== LITELLM) || !eligibleModels(run.casePath, [model]).length))
      throw new Error(`model ${model} may not run ${run.casePath}`);
    checkCase(PACK, run.casePath, run.hash);
    if ((playwright || triage) && !io.playwrightPlan(run.casePath, readFileSync(join(PACK, run.casePath), 'utf8')))
      throw new Error(`${run.casePath} has no playwright plan`);
    // Ported cases (cases/e2e/, cases/eval/): Haiku on app-test only, and T768 only while no Resend key is set.
    await checkPort(run, PACK, signal);
    const limitMs = isCatalogueEval(run.casePath) ? CATALOGUE_LIMIT_MS : LIMIT_MS;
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
        if (spec?.baseUrl === LITELLM) key = readFileSync(LITELLM_KEY_FILE, 'utf8').trim();
        const env = childEnv(playwright ? undefined : model, runDir, tmp, targetEnv, spec?.baseUrl === LITELLM ? key : 'dummy', process.env, run.verifyDb);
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
    } finally {
      // No outcome means the child never started; a run with survivors keeps its TMPDIR.
      if (outcome?.clean !== false) rmSync(tmp, { recursive: true, force: true });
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
      blocked: blocked || undefined,
    };
  }
}
