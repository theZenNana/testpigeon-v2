// The TypeScript rules of the supervision as they were before this slice, each asked in the words of schema.json. Nothing is
// started and nothing is sent: processes, clocks, agent-run, the gateway and the models are stand-ins that only record.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Any = any;
type Args = Record<string, any>;
const EXPORTS: Record<string, string> = {
  '/console/runner.ts': 'modelSpec, checkStage, playwrightGap, sweep, STAGE_REFUSALS, LIMIT_MS, CATALOGUE_LIMIT_MS',
  '/console/models.ts': 'ROUTES',
  '/nodes/haiku.ts': 'Reply, hostEnv, runOnce, askLiteLLM, RUN_S',
};
// The parts of the runner that touch the machine, each replaced once by a stand-in.
const PARTS: [RegExp, string][] = [
  [/^import \{ spawn \}.*$/m, 'const spawn = (...args: any[]) => (globalThis as any).old.spawn(...args);'],
  [/^import \{ setTimeout as sleep \}.*$/m, 'const sleep = (ms: number) => (globalThis as any).old.sleep(ms);'],
  [/^import \{ readStageProof \}.*$/m, 'const readStageProof = (...args: any[]) => (globalThis as any).old.proof(...args);'],
  [/^const ROOT = .*$/m, 'const ROOT = (globalThis as any).old.engine;'],
  [/readdirSync\('\/proc'\)/, 'readdirSync((globalThis as any).old.proc)'],
  [/`\/proc\/\$\{name\}\/stat`/, '`${(globalThis as any).old.proc}/${name}/stat`'],
  [/`\/proc\/\$\{name\}\/environ`/, '`${(globalThis as any).old.proc}/${name}/environ`'],
];
const home = mkdtempSync(join(tmpdir(), 'supervise-vectors-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
let count = 0;
const fresh = () => {
  const dir = join(home, String(++count));
  mkdirSync(dir);
  return dir;
};
const ENGINE = fresh();
const old: Args = { engine: ENGINE, proc: fresh() };
(globalThis as Any).old = old;

const root = pathToFileURL(process.argv[2]).href;
registerHooks({
  load(url, context, next) {
    const names = url.startsWith(root) ? EXPORTS[url.slice(root.length)] : undefined;
    if (names === undefined) return next(url, context);
    let source = readFileSync(fileURLToPath(url), 'utf8');
    if (url.endsWith('/runner.ts')) {
      for (const [part, stand] of PARTS) {
        assert.equal(source.split(part).length, 2, `the runner has ${part} once`);
        source = source.replace(part, () => stand);
      }
    }
    return { format: 'module-typescript', source: `${source}\nexport { ${names} };\n`, shortCircuit: true };
  },
});
const load = (file: string): Promise<Any> => import(`${root}/${file}`);
const [runner, models, haiku, gemini, opus, { site }] = [
  await load('console/runner.ts'), await load('console/models.ts'), await load('nodes/haiku.ts'), await load('nodes/triage.ts'),
  await load('nodes/opus-client.ts'), await load('console/site.ts'),
];

// ---- Words of the schema
/** A text or raw bytes, as vectors.jsonl holds them. */
export const text = (it: string) => ({ $: it });
const raw = (it: Uint8Array) => ({ x: Buffer.from(it).toString('hex') });
const maybe = (it: unknown) => (typeof it === 'string' ? text(it) : null);
const tag = (name: string, value?: unknown) => (value === undefined ? { tag: name } : { tag: name, value });
const says = (error: unknown) => (error instanceof Error ? error.message : String(error));
const caught = (body: () => unknown): string | undefined => {
  try {
    body();
  } catch (error) {
    return says(error);
  }
};
const parsed = (it: unknown): unknown => {
  try {
    return JSON.parse(String(it));
  } catch {
    return undefined;
  }
};
/** The first pattern that the message matches. Any other message is a rule nobody described. */
const read = <T>(message: string, answers: [RegExp, T][]): T => {
  const found = answers.find(([pattern]) => pattern.test(message));
  if (!found) throw new Error(`unknown refusal: ${message}`);
  return found[1];
};
/** Thrown by a stand-in: the rules got as far as asking it. It is noted too, since some rules hide what a request throws. */
let asks: Args | undefined;
class Asked extends Error {
  constructor(by: Args) {
    super('asked');
    asks = by;
  }
}
const asked = async (body: () => unknown): Promise<Args> => {
  asks = undefined;
  try {
    const value = await body();
    return { value };
  } catch (error) {
    return asks ? { by: asks } : { message: says(error) };
  }
};
const live = () => new AbortController().signal;

type Route = 'Unrouted' | 'Claude' | 'Codex';
const NAMES: Record<string, Route> = { claude: 'Claude', codex: 'Codex' };
const routeOf = (id: string): Route => NAMES[models.ROUTES.get(id)] ?? 'Unrouted';
/** Routes that agent-run does not have today: `undefined` takes one away. */
export async function routed<T>(routes: Record<string, 'claude' | 'codex' | undefined>, body: () => T | Promise<T>): Promise<T> {
  const before = new Map(models.ROUTES);
  for (const [id, way] of Object.entries(routes)) way ? models.ROUTES.set(id, way) : models.ROUTES.delete(id);
  try {
    return await body();
  } finally {
    models.ROUTES.clear();
    for (const [id, way] of before) models.ROUTES.set(id, way);
  }
}
async function withEnv<T>(values: Record<string, string | undefined>, body: () => T | Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const set = (all: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(all)) value === undefined ? delete process.env[name] : (process.env[name] = value);
  };
  set(values);
  try {
    return await body();
  } finally {
    set(before);
  }
}

// ---- A run before and while it runs
const specOf = (family: string, url: string) => ({
  family: ({ 'gpt-5': 'Gpt', 'glm-v': 'Glm' } as Args)[family],
  endpoint: url === site.litellm ? 'Gateway' : 'Nowhere',
  key: url === site.litellm ? 'Gateway' : 'Dummy',
});
const sha = (it: Uint8Array | string) => createHash('sha256').update(it).digest('hex');

/** Every signal that a child gets, with its moment, when it never ends by itself. */
async function signals({ limit, grace, abortAt, exitAt }: { limit: number; grace?: number; abortAt?: number; exitAt?: number }) {
  const sent: { name: string; at: number }[] = [];
  const child: Any = Object.assign(new EventEmitter(), { pid: 4194305, stderr: Object.assign(new EventEmitter(), { destroy() {} }), connected: false });
  old.spawn = () => child;
  old.sleep = async () => {};
  old.proc = fresh();
  const kill = process.kill;
  const control = new AbortController();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  process.kill = ((_pid: number, name: string) => sent.push({ name, at: Date.now() })) as Any;
  try {
    const run = runner.runChild(['x'], { cwd: '/', env: { TMPDIR: 'private' }, signal: control.signal, timeoutMs: limit, graceMs: grace });
    // A timer set while the clock moves counts from where the clock stops, so it stops at each moment that matters.
    const wait = grace ?? 10000;
    const end = exitAt ?? limit + wait + 5000;
    const moments = [abortAt ?? 0, limit, (abortAt ?? 0) + wait, limit + wait, end].filter((at) => at <= end).sort((a, b) => a - b);
    for (const at of moments) {
      mock.timers.tick(at - Date.now());
      if (at === abortAt) control.abort();
    }
    const before = sent.length;
    child.emit('exit', 0);
    const { stopped } = await run;
    mock.timers.tick(2 * (limit + wait));
    assert.equal(sent.length, before, 'a child that ended gets no signal');
    return { sent, why: stopped === 'timeout' ? 'TimedOut' : 'Aborted' };
  } finally {
    process.kill = kill;
    mock.timers.reset();
  }
}

export interface Process { pid: number; state: string; group: number; mark?: boolean; name?: string }
function running(processes: Process[]) {
  old.proc = fresh();
  for (const { pid, state, group, mark = false, name = 'x' } of processes) {
    mkdirSync(join(old.proc, String(pid)));
    writeFileSync(join(old.proc, String(pid), 'stat'), `${pid} (${name}) ${state} 1 ${group} 0`);
    writeFileSync(join(old.proc, String(pid), 'environ'), `A=1\0${mark ? 'TMPDIR=/private' : 'TMPDIR=/private/other'}\0`);
  }
}

// ---- What the models answer
const PNG = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
const page = { screenshot: async () => Buffer.from('png') };
const PLAN = { steps: [{ phase: 'case', node: 'one' }] };
const SEEN = [{ name: 'one', status: 'passed', durationMs: 1 }];
const exec = async (args: string[]) => { throw new Asked({ args }); };
const fetcher = async (_url: string, init: Args) => { throw new Asked({ body: JSON.parse(init.body) }); };
const modelIn = ({ by }: Args) => (by.args ? by.args[by.args.indexOf('--model') + 1] : by.body.model);
const wayOf = ({ by }: Args) => (by.args ? (by.args[0] === 'opinion' ? 'Codex' : 'Claude') : 'Litellm');
const answered = (it: unknown) => new Response(typeof it === 'string' ? it : JSON.stringify(it));

/** What a request can hold of an image: what stands before its data, whether the rest is base64, and its size. */
const imageFacts = (url: unknown) => {
  const whole = typeof url === 'string' ? url : '';
  const start = whole.slice(0, whole.indexOf(',') + 1);
  const data = whole.slice(start.length);
  const is_base64 = /^[A-Za-z0-9+/]+={0,2}$/.test(data);
  return { start: text(start.slice(0, 64)), is_base64, size: is_base64 ? Buffer.from(data, 'base64').length : 0 };
};
const toolFacts = (tools: unknown) => {
  if (tools === undefined) return { items: [] };
  if (!Array.isArray(tools)) return null;
  return { items: tools.map((it) => ({ is_function: it?.type === 'function', name: maybe(it?.function?.name) })) };
};
const verdictFacts = (reply: string, trim: boolean) => {
  const it = parsed(reply) as Any;
  if (it === undefined) return tag('NotJson');
  const isWhole = it !== null && typeof it === 'object' && Object.keys(it).sort().join() === 'ok,reason';
  if (!isWhole || typeof it.ok !== 'boolean' || typeof it.reason !== 'string') return tag('Malformed');
  return tag('Said', { ok: it.ok, reason_size: (trim ? it.reason.trim() : it.reason).length });
};
const runFacts = (stdout: string) => {
  const it = parsed(stdout) as Any;
  if (it === undefined) return tag('NotJson');
  const words = [it?.run_id, it?.runner, it?.model, it?.state];
  if (words.some((word) => typeof word !== 'string') || !['string', 'undefined'].includes(typeof it.result_text)) return tag('Malformed');
  return tag('Run', { run_id: text(it.run_id), runner: text(it.runner), model: text(it.model), state: text(it.state), has_text: Boolean(it.result_text) });
};
const runFlaw = (message: string, facts: Args) => {
  const bad = (field: string) => facts.tag === 'Run' && new RegExp(`[ ,:]${field} invalid`).test(message);
  return { is_malformed: facts.tag !== 'Run', bad_id: bad('run_id'), bad_runner: bad('runner'), bad_model: bad('model') };
};
const REASONS: Record<string, string> = {
  'gemini-error': 'GeminiError', 'capture-error': 'CaptureError', 'model-refused': 'ModelRefused', 'wrong-model': 'WrongModel',
  'missing-proof': 'MissingProof', 'no-answer': 'NoAnswer', 'agent-run-failed': 'AgentRunFailed', 'invalid-reply': 'InvalidReply',
  'litellm-failed': 'LitellmFailed', 'step-mismatch': 'StepMismatch', 'no-plan': 'NoPlan', 'no-summary': 'NoSummary',
  'case-changed': 'CaseChanged', error: 'Unexpected',
};
const reasonIn = (gap: string) => {
  const code = Object.entries(runner.STAGE_REFUSALS).find(([, [words]]: Any) => gap.endsWith(`; child.ts: ${words}`))?.[0];
  if (code !== undefined) return tag('Named', REASONS[code]);
  return /; child exited with \S+ and gave no stage reason$/.test(gap) ? tag('Silent') : null;
};

/** The lines of runDir/haiku.jsonl as the rules read them: a line that is no run at all proves nothing. */
const lineFacts = (line: string) => {
  const it = parsed(line) as Any;
  if ([it?.runner, it?.run_id, it?.model].some((word) => typeof word !== 'string')) return null;
  return { runner: text(it.runner), run_id: text(it.run_id), model: text(it.model), route: routeOf(it.model) };
};
const logged = (lines: string[] | undefined) => {
  const dir = fresh();
  if (lines) writeFileSync(join(dir, 'haiku.jsonl'), lines.join('\n'));
  return dir;
};
const used = (message: string | undefined, value: unknown) => {
  if (message !== undefined) return tag('Other', text(read(message, [[/^the run used /, message.replace(/^the run used (.*), not the requested .*$/s, '$1')]])));
  return value === undefined ? tag('Unknown') : tag('Used', text(value as string));
};

/** Every operation: what the old rules are asked, and the vector in the words of schema.json. */
export const rules = {
  model_spec: (id: string) => {
    let expected: unknown = null;
    const message = caught(() => {
      const { family, baseUrl } = runner.modelSpec(id);
      expected = specOf(family, baseUrl);
    });
    if (message !== undefined) read(message, [[/^unknown model /, null]]);
    return { input: { id: text(id), route: routeOf(id) }, expected };
  },

  child_env: ({ model, tmp = '/private', targets = {}, host = {}, verifyDb }: Args) => {
    const { HEADLESS, SLOW_MO, ...seen } = host;
    const input = {
      model: model === undefined ? null : { id: text(model), route: routeOf(model) }, has_tmp: tmp !== '',
      target_names: Object.keys(targets).map(text), headless: maybe(HEADLESS), slow_mo: maybe(SLOW_MO),
      host: Object.entries(seen).map(([name, value]) => ({ name: text(name), is_empty: value === '' })), verify_db: verifyDb ?? null,
    };
    let env: Args = {};
    const message = caught(() => { env = runner.childEnv(model, '/run', tmp, targets, 'the key', host, verifyDb); });
    if (message !== undefined) {
      const foreign = message.replace(/^[^:]*: /, '').split(', ');
      return { input, expected: read<unknown>(message, [
        [/^unknown model /, tag('UnknownModel')], [/private TMPDIR$/, tag('NoTmp')], [/^HEADLESS /, tag('Headless')], [/^SLOW_MO /, tag('SlowMo')],
        [/^target variables outside /, tag('Foreign', Object.keys(targets).map((name) => foreign.includes(name)))],
      ]) };
    }
    const names = Object.keys(env).filter((name) => name.startsWith('MIDSCENE_MODEL_')).length;
    assert.equal(names, model === undefined ? 0 : 4, 'a run without a model gets no variable of one');
    return { input, expected: tag('Ready', {
      kept: Object.entries(seen).map(([name, value]) => value !== '' && env[name] === value),
      is_headless: env.HEADLESS === 'true', slow_mo: text(env.SLOW_MO),
      display: 'WAYLAND_DISPLAY' in env && !seen.WAYLAND_DISPLAY ? text(env.WAYLAND_DISPLAY) : null,
      fills_runtime: 'XDG_RUNTIME_DIR' in env && !seen.XDG_RUNTIME_DIR,
      model: model === undefined ? null : specOf(env.MIDSCENE_MODEL_FAMILY, env.MIDSCENE_MODEL_BASE_URL),
      verifies_db: env.MSQA_VERIFY_DB === 'true',
    }) };
  },

  agent_env: async (host: Record<string, string>) => {
    const none = Object.fromEntries(Object.keys(process.env).map((name) => [name, undefined]));
    const env = await withEnv({ ...none, ...host }, () => haiku.hostEnv());
    const input = Object.entries(host).map(([name, value]) => ({ name: text(name), is_empty: value === '' }));
    return { input, expected: Object.keys(host).map((name) => name in env) };
  },

  check_case: ({ path, body, link, packEnv = false, engineEnv = false, queued, folder }: Args) => {
    const pack = fresh();
    if (packEnv) writeFileSync(join(pack, '.env'), '');
    const file = join(pack, path);
    if (body !== undefined && file.startsWith(join(pack, '/')) && !/(^|\/)\.{0,2}$/.test(path)) {
      mkdirSync(dirname(file), { recursive: true });
      folder ? mkdirSync(file) : writeFileSync(file, body);
    }
    if (link) link(pack);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const is_in_place = Boolean(stat?.isFile()) && realpathSync(file) === join(realpathSync(pack), path);
    const input = {
      pack_has_env: packEnv, engine_has_env: engineEnv, path: text(path), is_in_place,
      queued: maybe(queued), actual: stat?.isFile() ? text(sha(readFileSync(file))) : null,
    };
    if (engineEnv) writeFileSync(join(ENGINE, '.env'), '');
    const message = caught(() => runner.checkCase(pack, path, queued));
    rmSync(join(ENGINE, '.env'), { force: true });
    if (message === undefined) return { input, expected: null };
    return { input, expected: read(message, [
      [/^\.env exists in the scenario pack/, 'PackEnv'], [/^\.env exists in the Midscene project/, 'EngineEnv'], [/^bad case path /, 'BadPath'],
      [/ is not a regular file under cases\/$/, 'NotRegular'], [/ was queued without a hash$/, 'NoHash'], [/ changed since it was queued$/, 'Changed'],
    ]) };
  },

  sweep: async ({ group, processes, attempt }: { group?: number; processes: Process[]; attempt: number }) => {
    running(processes);
    // One look for each pause. The processes never go away, so the last look is the 20th.
    const looks: number[][] = [[]];
    old.sleep = async () => { looks.push([]); };
    const kill = process.kill;
    process.kill = ((pid: number, name: string) => { assert.equal(name, 'SIGKILL'); looks.at(-1)?.push(pid); }) as Any;
    let clean: boolean;
    try {
      clean = await runner.sweep(group, '/private');
    } finally {
      process.kill = kill;
    }
    const order = readdirSync(old.proc).map(Number);
    const input = {
      group: group ?? null, attempt,
      processes: order.map((pid) => processes.find((it) => it.pid === pid) as Process).map((it) => ({ pid: it.pid, state: it.state.charCodeAt(0), group: it.group, is_marked: it.mark ?? false })),
    };
    if (clean) return { input, expected: tag('Clean') };
    assert.equal(looks.length, 21);
    return { input, expected: attempt < 20 ? tag('Kill', looks[attempt]) : tag('Survived') };
  },

  limits: async (is_catalogue: boolean) => {
    const waits: number[] = [];
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { waits.push(ms); return live(); };
    const alive = JSON.stringify({ run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', runner: 'claude', model: 'claude-haiku-5-5', state: 'alive' });
    const calls: string[][] = [];
    try {
      await asked(() => haiku.haiku({ messages: [{}] }, live(), async (args: string[]) => { calls.push(args); if (calls.length === 1) return alive; throw new Asked({}); }));
      await asked(() => gemini.triage('', captured({ marker: 0 }).dir, live(), { key: () => 'k', send: fetcher }));
    } finally {
      AbortSignal.timeout = timeout;
    }
    const pauses: number[] = [];
    running([{ pid: 7, state: 'S', group: 7 }]);
    old.sleep = async (ms: number) => { pauses.push(ms); };
    const kill = process.kill;
    process.kill = (() => true) as Any;
    await runner.sweep(7, '/private').finally(() => { process.kill = kill; });
    const { sent: [term, end] } = await signals({ limit: 1000 });
    const seconds = (args: string[]) => Number(args[args.indexOf('--timeout') + 1]);
    return { input: is_catalogue, expected: {
      run_ms: is_catalogue ? runner.CATALOGUE_LIMIT_MS : runner.LIMIT_MS, grace_ms: end.at - term.at, sweep_ms: pauses[0],
      agent_s: seconds(calls[0]), attach_s: seconds(calls[1]), answer_ms: waits[0], gemini_ms: waits[1],
    } };
  },

  /** `done`: how many of the two signals the child got before the moment `at`. */
  next_action: async ({ limit, grace, abortAt, at, done = 0, exitAt }: Args) => {
    const { sent, why } = await signals({ limit, grace, abortAt, exitAt });
    const is_aborted = abortAt !== undefined && abortAt <= at;
    assert.ok(abortAt === undefined || is_aborted, 'nobody knows a cancel before it comes');
    assert.ok(done === 0 || sent[done - 1].at <= at, 'a signal was sent before the moment');
    const input = {
      elapsed_ms: at, limit_ms: limit, grace_ms: grace, is_aborted, has_exited: exitAt !== undefined,
      stop: done === 0 ? null : { why, at_ms: sent[0].at, is_forced: done === 2 },
    };
    if (exitAt !== undefined) return { input, expected: tag('Ended') };
    assert.deepEqual(sent.map(({ name }) => name), ['SIGTERM', 'SIGKILL']);
    if (done === 2) return { input, expected: tag('WaitExit') };
    if (sent[done].at > at) return { input, expected: tag('Wait', sent[done].at - at) };
    return { input, expected: done === 0 ? tag('Terminate', why) : tag('Kill') };
  },

  // ---- A run that ended
  actual_model: ({ path, summary, lines, expected: wanted }: Args) => {
    const dir = logged(lines);
    let value: unknown;
    const message = caught(() => { value = runner.actualModel(path, summary, dir, wanted); });
    const evidence = { path: text(path), summary: maybe(summary), log: (lines ?? []).map(lineFacts) };
    return { input: { evidence, expected: maybe(wanted) }, expected: used(message, value) };
  },

  claude_runs: ({ model, calls, lines }: Args) => {
    const message = caught(() => runner.checkClaudeRuns(logged(lines), model, calls));
    const input = { model: text(model), calls, log: lines ? { lines: lines.filter(Boolean).map(lineFacts) } : null };
    if (message === undefined) return { input, expected: tag('Enough') };
    return { input, expected: read<unknown>(message, [
      [/ missing$/, tag('Missing')], [/ proves no run$/, tag('Unproved')], [/ names another model than /, tag('OtherModel')],
      [/ agent-run runs of /, tag('TooFew', Number(/ has (\d+) agent-run/.exec(message)?.[1]))],
    ]) };
  },

  stage_refusal: (message: string) => {
    const code = /^MSQA_STAGE_REFUSED (.*)$/.exec(runner.stageMarker(new Error(message)))?.[1] ?? '';
    return { input: text(message), expected: REASONS[code] };
  },

  check_stage: ({ status = 'passed', proof, missing = false, code = 0, stderr = '', path = 'cases/one.yaml', summary, lines }: Args) => {
    const dir = logged(lines);
    if (!missing) writeFileSync(join(dir, 'stage-proof.json'), '{}');
    old.proof = () => { if (proof === undefined) throw new Error('no such proof'); return { model: proof }; };
    const { actualModel, gap } = runner.checkStage({ casePath: path, stage: 'large' }, { status, model: summary }, dir, { code, stderr });
    const input = {
      has_passed: status === 'passed', proof: maybe(proof), is_missing: missing, code, stderr: text(stderr),
      evidence: { path: text(path), summary: maybe(summary), log: (lines ?? []).map(lineFacts) },
    };
    if (actualModel !== undefined) return { input, expected: tag(gap === undefined ? 'Proved' : 'BadExit') };
    if (gap === undefined) return { input, expected: tag('Quiet') };
    const other = /^stage large unproven: the run used (.*?), not the requested /s.exec(gap)?.[1];
    return { input, expected: tag('Unproven', { other_model: maybe(other), child: reasonIn(gap) }) };
  },

  playwright_gap: ({ code, statuses }: Args) => {
    const gap = runner.playwrightGap(code, statuses?.map((status: string, at: number) => ({ name: `#${at}#`, status })));
    const input = { code, statuses: (statuses ?? []).map(text) };
    if (gap === undefined) return { input, expected: null };
    return { input, expected: read<unknown>(gap, [
      [/^playwright exited with /, tag('Exit')], [/ has no steps$/, tag('NoSteps')], [/^playwright step /, tag('Step', Number(/#(\d+)#/.exec(gap)?.[1]))],
    ]) };
  },

  // ---- What the models are asked and answer
  prepare_request: async ({ messages, tools, images = [], format }: Args) => {
    const full = messages ?? [{ role: 'user', content: images.map((url: unknown) => ({ type: 'image_url', image_url: { url } })) }];
    const input = {
      messages: Array.isArray(full) ? full.length : null, tools: toolFacts(tools), images: images.map(imageFacts), format: maybe(format),
    };
    const ask = async (shown: unknown[]) => {
      const dir = fresh();
      const some = messages ?? [{ role: 'user', content: shown.map((url, at) => (at % 2 ? { type: 'image_url', image_url: url } : { type: 'image_url', image_url: { url } })) }];
      const got = await asked(() => haiku.prepare({ messages: some, tools, response_format: format === undefined ? undefined : { type: format } }, dir));
      return { ...got, files: readdirSync(dir).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6))) } as Args;
    };
    const { value, message, files } = await ask(images);
    if (message === undefined) {
      const kind = (file: string) => ({ png: 'Png', jpg: 'Jpg', webp: 'Webp', gif: 'Gif' } as Args)[file.split('.')[1]];
      return { input, expected: tag('Ready', { kinds: files.map(kind), wants_json: value.jsonFormat }) };
    }
    // The first image without which the request is good up to there.
    let at = 0;
    while (at < images.length && (await ask(images.slice(0, at + 1))).message === undefined) at++;
    const first = at < images.length ? (await ask(images.slice(0, at + 1))).message : message;
    return { input, expected: read<unknown>(first, [
      [/^the request has no messages$/, tag('NoMessages')], [/^request\.tools is invalid/, tag('BadTools')],
      [/^image_url must be /, tag('BadImage', at)], [/^an image has /, tag('BadSize', at)],
    ]) };
  },

  /** The whole way of a reply: agent-run ends with this text, and the request held that one. */
  reply_body: async ({ reply, request = 'x' }: Args) => {
    const run = (more: Args) => JSON.stringify({ run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', runner: 'claude', model: 'claude-haiku-5-5', state: 'alive', ...more });
    const seen: string[] = [];
    const parse = JSON.parse;
    JSON.parse = ((it: string, ...more: []) => { seen.push(it); return parse(it, ...more); }) as Any;
    let message: string | undefined;
    try {
      ({ message } = await asked(() => haiku.haiku({ messages: [{ role: 'user', content: request }] }, live(), async ([first]: string[]) => (first === 'attach' ? run({ state: 'done', result_text: reply }) : run({})))));
    } finally {
      JSON.parse = parse;
    }
    const whole = reply.trim();
    const bytes = Buffer.from(whole);
    const input = {
      head: raw(bytes.subarray(0, 8)), tail: raw(bytes.subarray(-4)), size: bytes.length,
      is_masked: reply.includes('[REDACTED]'), was_masked: request.includes('[REDACTED]'),
    };
    if (message !== undefined && /^agent-run masked a value /.test(message)) return { input, expected: 'Masked' };
    // After the two answers of agent-run, the first text read as JSON is the body.
    const body = seen[2];
    if (body === whole) return { input, expected: 'Whole' };
    if (whole === `\`\`\`json\n${body}\n\`\`\``) return { input, expected: 'FencedJson' };
    assert.equal(whole, `\`\`\`\n${body}\n\`\`\``);
    return { input, expected: 'Fenced' };
  },

  parse_reply: ({ reply, tools = [], json = false }: Args) => {
    const ask = (it: unknown) => caught(() => haiku.parseReply(typeof it === 'string' ? it : JSON.stringify(it), { toolNames: new Set(tools), jsonFormat: json }));
    const shape = haiku.Reply.safeParse(typeof reply === 'string' ? parsed(reply) : reply);
    const calls = shape.success ? shape.data.tool_calls ?? [] : [];
    const argsOf = (it: string) => {
      const value = parsed(it);
      return value === undefined ? 'NotJson' : value !== null && typeof value === 'object' && !Array.isArray(value) ? 'Object' : 'NotObject';
    };
    const input = {
      message: shape.success ? {
        content: shape.data.content === null ? null : { is_empty: shape.data.content === '', is_json: parsed(shape.data.content) !== undefined },
        calls: calls.map((it: Args) => ({ name: text(it.function.name), args: argsOf(it.function.arguments) })),
      } : null,
      tools: tools.map(text), wants_json: json,
    };
    const message = ask(reply);
    if (message === undefined) return { input, expected: tag(calls.length ? 'Calls' : 'Content') };
    let at = 0;
    while (at < calls.length && ask({ ...reply, tool_calls: calls.slice(0, at + 1) }) === undefined) at++;
    return { input, expected: read<unknown>(message, [
      [/^the haiku reply is (not JSON|invalid)/, tag('Malformed')], [/ has neither content nor tool_calls$/, tag('Empty')],
      [/^the haiku content under a JSON response_format is not JSON$/, tag('ContentNotJson')], [/, not a tool of the request$/, tag('UnknownTool', at)],
      [/^the arguments of .* is not JSON$/, tag('ArgumentsNotJson', at)], [/^the arguments of .* are not a JSON object$/, tag('ArgumentsNotObject', at)],
    ]) };
  },

  check_run: async ({ runner: who = 'claude', model = 'claude-haiku-5-5', alive, done }: Args) => {
    const reply = [alive, done].map((it) => (it === undefined || typeof it === 'string' ? it : JSON.stringify(it)));
    let calls = 0;
    const { message, by } = await asked(() => haiku.runOnce(async () => { const it = reply[calls++]; if (it === undefined) throw new Asked({}); return it; }, [], {}, who, model, 'haiku'));
    const facts = { alive: runFacts(reply[0]), done: reply[1] === undefined ? null : runFacts(reply[1]) };
    const input = { runner: text(who), model: text(model), ...facts };
    if (by) return { input, expected: tag('Attach') };
    if (message === undefined) return { input, expected: tag('Reply') };
    return { input, expected: read<unknown>(message, [
      [/^agent-run --wait-alive output is not JSON$/, tag('AliveNotJson')], [/^agent-run --wait-alive output is invalid: /, tag('AliveInvalid', runFlaw(message, facts.alive))],
      [/^agent-run attach \S+ output is not JSON$/, tag('DoneNotJson')], [/^agent-run attach \S+ output is invalid: /, tag('DoneInvalid', runFlaw(message, facts.done ?? {}))],
      [/^agent-run attach \S+ answered for /, tag('OtherRun')], [/ without a reply$/, tag('NoReply')],
    ]) };
  },

  route_model: ({ asker, model, images = 0 }: Args) => withEnv({ MIDSCENE_MODEL_NAME: asker === 'Review' ? undefined : model, MIDSCENE_MODEL_API_KEY: 'key' }, async () => {
    const got = await asked(() => ({
      Review: () => haiku.reviewModel(model, 'prompt', Array(images).fill(PNG), live(), exec),
      Screen: () => haiku.checkScreen(page, 'one', live(), exec, fetcher),
      Execution: () => haiku.checkExecution(PLAN, SEEN, live(), fetcher, exec),
      Completion: () => haiku.opusCompletion({ messages: [{}] }, live(), exec),
    } as Args)[asker]());
    const named = model ?? ({ Screen: 'claude-haiku-5-5', Execution: '' } as Args)[asker];
    const asks = asker === 'Completion' ? opus.OPUS : named;
    const input = { asker, model: maybe(model), route: routeOf(asks), images };
    if (got.by) return { input, expected: { model: text(modelIn(got)), way: wayOf(got) } };
    return { input, expected: { model: text(asks), way: read(got.message, [
      [/: unknown model$| is neither | is not routed to claude$/, 'UnknownModel'], [/ reads text only, got /, 'TextOnly'],
    ]) } };
  }),

  /** `answer`: undefined before the request, else what the gateway did: failed, answered with a status, or with a body. */
  lite_step: ({ model = 'sub/glm-5.3-flash', key = 'key', answer }: Args) => withEnv({ MIDSCENE_MODEL_API_KEY: key }, async () => {
    const gateway = async (url: string, init: Args) => {
      if (answer === undefined) return fetcher(url, init);
      if (answer.failed) throw new TypeError('fetch failed');
      if (answer.status === undefined) return answered(answer.body);
      const reply = new Response(null, { status: answer.status });
      return Object.defineProperty(reply, 'text', { value: async () => { throw new Asked({ read: true }); } });
    };
    const facts = () => {
      if (answer === undefined) return null;
      if (answer.failed) return tag('Failed');
      if (answer.status !== undefined) return tag('Status', answer.status);
      const it = (typeof answer.body === 'string' ? parsed(answer.body) : answer.body) as Any;
      if (it === undefined) return tag('NotJson');
      const isRead = typeof it?.id === 'string' && typeof it.model === 'string' && Array.isArray(it.choices)
        && it.choices.every((one: Any) => one?.message && (one.message.tool_calls == null || Array.isArray(one.message.tool_calls)));
      if (!isRead) return tag('Malformed');
      const choices = it.choices.map(({ message }: Any) => ({ has_content: typeof message.content === 'string', calls: message.tool_calls?.length ?? 0 }));
      return tag('Completion', { id: text(it.id), model: text(it.model), choices });
    };
    const { by, message } = await asked(() => haiku.askLiteLLM(model, {}, 'one', live(), gateway));
    const input = { model: text(model), has_key: Boolean(key), sent: facts() };
    if (by) return { input, expected: by.read ? 'Read' : 'Send' };
    if (message === undefined) return { input, expected: 'Accept' };
    return { input, expected: read(message, [
      [/ is not set$/, 'NoKey'], [/ request failed /, 'Failed'], [/ answered HTTP /, 'BadStatus'], [/ reply is not JSON$/, 'NotJson'],
      [/ reply is invalid: /, 'Malformed'], [/ answered for another model$/, 'OtherModel'],
    ]) };
  }),

  /** `calls`: the model called a tool instead of answering. */
  check_verdict: ({ reply = '', calls = false, screen = false }: Args) => withEnv({ MIDSCENE_MODEL_NAME: calls ? opus.OPUS : 'sub/glm-5.3-flash', MIDSCENE_MODEL_API_KEY: 'key' }, async () => {
    const run = (more: Args) => JSON.stringify({ run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', runner: 'claude', model: opus.OPUS, state: 'alive', ...more });
    const agent = async ([first]: string[]) => {
      if (first !== 'attach') return run({});
      // The request offers no tool, so the reply is refused before the verdict. Here every tool counts as offered.
      Set.prototype.has = () => true;
      return run({ state: 'done', result_text: '{"content":null,"tool_calls":[{"type":"function","function":{"name":"x","arguments":"{}"}}]}' });
    };
    const gateway = async () => answered({ id: 'x', model: 'glm-5.3-flash', choices: [{ message: { content: reply } }] });
    const has = Set.prototype.has;
    const { message } = await asked(() => (screen ? haiku.checkScreen(page, 'one', live(), agent, gateway) : haiku.checkExecution(PLAN, SEEN, live(), gateway, agent)));
    Set.prototype.has = has;
    const input = { is_content: !calls, text: verdictFacts(reply, false) };
    if (message === undefined) return { input, expected: 'Accepted' };
    return { input, expected: read(message, [
      [/ not content only, no pass$/, 'NotContent'], [/ verdict is not JSON$/, 'NotJson'], [/ no pass, the verdict is invalid: /, 'Invalid'],
      [/ the model refused the run: | fatal error on screen: /, 'Refused'],
    ]) };
  }),

  /** `image` and `marker`: a size, or 'folder'. `head`: the first bytes of the image, undefined before they are read. */
  check_capture: ({ image, marker, head }: Args) => {
    const { dir, input } = captured({ image, marker, head });
    let mode: string | undefined;
    const message = caught(() => { mode = gemini.triageEvidence(dir).mode; });
    if (message !== undefined) return { input, expected: read(message, [[/^triage: invalid capture$/, 'Invalid']]) };
    return { input, expected: mode === 'record' ? 'Record' : head === undefined ? 'Read' : 'Viewport' };
  },

  /** `first`: the body of Gemini, or a status. `second`: what Opus said. Undefined is a question nobody asked yet. */
  triage_step: async ({ key = 'key', first, second }: Args) => {
    const send = first === undefined ? fetcher : async () => (first.status ? new Response(null, { status: first.status }) : answered(first.body));
    const review = async () => { if (second === undefined) throw new Asked({}); return second; };
    const decision = () => {
      const it = first.status ? undefined : (typeof first.body === 'string' ? parsed(first.body) : first.body) as Any;
      const ok = it?.answers?.ok;
      const isRead = [it?.id, it?.model, it?.provider].every((word) => typeof word === 'string') && ok?.type === 'noul' && typeof ok.noul === 'number';
      return isRead ? tag('Decision', { id: text(it.id), model: text(it.model), provider: text(it.provider), score: ok.noul }) : tag('Unusable');
    };
    const input = {
      has_key: key !== '', gemini: first === undefined ? null : decision(),
      opus: second === undefined ? null : { trace: text(second.traceId), text: verdictFacts(second.text, true) },
    };
    const { value, message, by } = await asked(() => gemini.triage('record', captured({ marker: 0 }).dir, live(), { key: () => key, send, second: review }));
    if (by) return { input, expected: by.body ? 'AskGemini' : 'AskOpus' };
    if (message === undefined) return { input, expected: value.opusTrace === undefined ? 'Accepted' : value.opusAccepted ? 'OpusAccepted' : 'OpusRejected' };
    return { input, expected: read(message, [
      [/^Gemini key missing$/, 'NoKey'], [/^Gemini decision unavailable or invalid$/, 'Unavailable'], [/^Opus verdict is invalid$/, 'BadVerdict'],
    ]) };
  },

  opus_step: async ({ model, stream, signal = true, calls }: Args) => {
    const complete = async () => { if (calls === undefined) throw new Asked({}); return { content: null, ...(calls && { tool_calls: [{}] }) }; };
    const client = await opus.opusClient(complete)(undefined, {});
    const { value, message, by } = await asked(() => client.chat.completions.create({ model, stream }, signal ? { signal: live() } : undefined));
    const input = { model: maybe(model), is_stream: Boolean(stream), has_signal: signal, has_calls: calls ?? null };
    if (by) return { input, expected: 'Ask' };
    if (message === undefined) return { input, expected: ({ tool_calls: 'ToolCalls', stop: 'Stop' } as Args)[value.choices[0].finish_reason] };
    return { input, expected: read(message, [[/^opusClient answers claude-opus-5-5 only, not /, 'OtherModel'], [/ non-stream only$/, 'Stream'], [/ needs the request signal$/, 'NoSignal']]) };
  },
};

/** The two files a check may leave for the double check. */
function captured({ image, marker, head }: Args) {
  const dir = fresh();
  const put = (name: string, size: unknown, start: Uint8Array) => {
    const file = join(dir, name);
    if (size === undefined) return null;
    if (size === 'folder') mkdirSync(file);
    else {
      writeFileSync(file, start);
      truncateSync(file, size as number);
    }
    const stat = lstatSync(file);
    return { is_file: stat.isFile(), size: stat.size };
  };
  const start = head === undefined ? Uint8Array.of(255, 216) : Uint8Array.from(head);
  const input = { image: put('triage.jpeg', image, start), marker: put('triage-text-only', marker, new Uint8Array()), head: head === undefined ? null : raw(start) };
  return { dir, input };
}
