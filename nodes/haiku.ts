// Claude Haiku 5.5 as a QA model, through agent-run v2 and the midscene-haiku agent (nodes/midscene-haiku.yaml).
// haiku() answers one OpenAI chat completion request with one assistant message; checkScreen() asks it whether the page shows a fatal error.
// Each call gets a private 0700 directory: an AGENT_RUN_CONFIG_DIR linking machine.yaml, models.yaml, runners and defaults.yaml of
// ~/.config/agent-run2 plus this one agent, and the request with its images as local files. Nothing of the request goes in argv.
// reviewModel() asks a Claude reviewer the same way, and a Codex reviewer through the normal opinion agent, its prompt in argv.
// checkScreen() asks MIDSCENE_MODEL_NAME: a Claude model the same way, or a LiteLLM route by one chat completion to site.litellm.
// opusCompletion() answers one chat completion request on Claude Opus 5.5 the same way as haiku().
// checkExecution() asks MIDSCENE_MODEL_NAME, Opus 5.5 through opusCompletion() or a LiteLLM route, text only, whether a
// deterministic run's passed steps match its plan.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from '@midscene/test';
import type { Page } from 'playwright';
import { isLiteModel, reviewerRunner } from '../console/models.ts';
import { site } from '../console/site.ts';

const MODEL = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-5';
const RUNNER = 'claude';
const AGENT = 'midscene-haiku';
const AGENT_FILE = fileURLToPath(new URL('./midscene-haiku.yaml', import.meta.url));
const CONFIG_LINKS = ['machine.yaml', 'models.yaml', 'runners', 'defaults.yaml'];
// agent-run stops the run itself after RUN_S; haiku() gives up 30 s later.
const RUN_S = 180;
const LIMIT_MS = (RUN_S + 30) * 1000;
const IMAGE_MAX = 20 * 1024 * 1024;
const DATA_IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
// The only host variables agent-run sees: no MIDSCENE_*, TARGET_* or keys.
const HOST_VARS = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'];

export interface Message {
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

/** Runs `agent-run args` without a shell and returns its stdout; rejects on a non-zero exit. */
export type Exec = (args: string[], options: { cwd: string; env: Record<string, string>; signal: AbortSignal }) => Promise<string>;

// stderr is never quoted: agent-run may echo parts of the run there.
const agentRun: Exec = (args, options) =>
  new Promise((resolve, reject) => {
    execFile('agent-run', args, { ...options, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(new Error(`agent-run ${args[0]} failed (${error.code ?? error.name})`)) : resolve(stdout),
    );
  });

function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not JSON`);
  }
}

// Issue paths and codes only: a message could quote the model's text.
const invalid = (what: string, error: z.ZodError) =>
  new Error(`${what} is invalid: ${error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.code}`).join(', ')}`);

const Tools = z.array(z.object({ type: z.literal('function'), function: z.object({ name: z.string().min(1) }) })).optional();

interface Prepared {
  body: Record<string, unknown>;
  toolNames: Set<string>;
  jsonFormat: boolean;
  images: number;
}

/** The request as the agent reads it: messages, tools, tool_choice and response_format only, every image_url saved under `dir`. */
export async function prepare(request: Record<string, unknown>, dir: string): Promise<Prepared> {
  const { messages, tools, tool_choice, response_format } = request;
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('the request has no messages');
  const parsedTools = Tools.safeParse(tools);
  if (!parsedTools.success) throw invalid('request.tools', parsedTools.error);
  let images = 0;
  const save = async (url: unknown) => {
    const match = typeof url === 'string' ? DATA_IMAGE.exec(url) : null;
    if (!match) throw new Error('image_url must be a base64 data:image/png, jpeg, webp or gif URL');
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length === 0 || bytes.length > IMAGE_MAX) throw new Error(`an image has ${bytes.length} bytes, outside 1..${IMAGE_MAX}`);
    const path = join(dir, `image-${++images}.${match[1] === 'jpeg' ? 'jpg' : match[1]}`);
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
    return path;
  };
  const localize = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map(localize));
    if (value === null || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    if (object.type === 'image_url') {
      const image = object.image_url;
      return { type: 'image_file', path: await save(typeof image === 'string' ? image : (image as { url?: unknown } | undefined)?.url) };
    }
    return Object.fromEntries(await Promise.all(Object.entries(object).map(async ([key, item]) => [key, await localize(item)] as const)));
  };
  const format = (response_format as { type?: unknown } | undefined)?.type;
  return {
    body: { messages: await localize(messages), tools, tool_choice, response_format },
    toolNames: new Set((parsedTools.data ?? []).map((tool) => tool.function.name)),
    jsonFormat: format === 'json_object' || format === 'json_schema',
    images,
  };
}

const Reply = z.strictObject({
  content: z.string().nullable(),
  tool_calls: z
    .array(
      z.strictObject({
        id: z.string().min(1).optional(),
        type: z.literal('function'),
        function: z.strictObject({ name: z.string().min(1), arguments: z.string() }),
      }),
    )
    .optional(),
});

/** The agent's final text as one assistant message, refused unless it keeps the request's tools and format. */
export function parseReply(text: string, prepared: Pick<Prepared, 'toolNames' | 'jsonFormat'>): Message {
  // A fence around the whole answer is the one wrapping tolerated.
  const body = text.trim().replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1');
  const parsed = Reply.safeParse(json(body, 'the haiku reply'));
  if (!parsed.success) throw invalid('the haiku reply', parsed.error);
  const { content } = parsed.data;
  // Claude Code sometimes closes a content-only reply with "tool_calls":[]; an empty list calls nothing.
  const tool_calls = parsed.data.tool_calls?.length ? parsed.data.tool_calls : undefined;
  if (!content && !tool_calls) throw new Error('the haiku reply has neither content nor tool_calls');
  if (!tool_calls) {
    if (prepared.jsonFormat && content !== null) json(content, 'the haiku content under a JSON response_format');
    return { content };
  }
  return {
    content,
    tool_calls: tool_calls.map((call) => {
      const { name, arguments: args } = call.function;
      if (!prepared.toolNames.has(name)) throw new Error(`the haiku reply calls ${name}, not a tool of the request`);
      const value = json(args, `the arguments of ${name}`);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`the arguments of ${name} are not a JSON object`);
      return { id: call.id ?? `call_${randomUUID()}`, type: 'function' as const, function: { name, arguments: args } };
    }),
  };
}

// agent-run masks in its output the value of every field named like a secret, projectKey and issueKey included, so a tool call
// would reach the app with "[REDACTED]" for a project. The agent reads and writes those names with a final "_", which is not masked.
const SECRET_NAME = String.raw`(?:(?<=[a-z0-9])(?<!\\[a-z])(?:Key|Token|Secret|Password)|(?<=[_-])(?:key|token|secret|password))`;
const hideNames = (text: string) => text.replace(new RegExp(String.raw`${SECRET_NAME}(?!\w)`, 'g'), '$&_');
const showNames = (text: string) => text.replace(new RegExp(String.raw`(${SECRET_NAME})_(?!\w)`, 'g'), '$1');
const MASK = '[REDACTED]';

function hostEnv() {
  const env: Record<string, string> = {};
  for (const name of HOST_VARS) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

/** Runs `body` with a signal that also fires after LIMIT_MS. */
async function limited<T>(name: string, signal: AbortSignal, body: (limit: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const limit = AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]);
  try {
    return await body(limit);
  } catch (error) {
    if (limit.aborted && !signal.aborted) throw new Error(`${name} gave no answer within ${LIMIT_MS / 1000} s`);
    throw error;
  }
}

/** Runs `body` in a private directory removed in every case, with a signal that also fires after LIMIT_MS. */
function inPrivateDir<T>(name: string, signal: AbortSignal, body: (root: string, limit: AbortSignal) => Promise<T>): Promise<T> {
  return limited(name, signal, async (limit) => {
    // mkdtemp makes it 0700; everything below is the caller's only.
    const root = await mkdtemp(join(tmpdir(), 'midscene-haiku-'));
    try {
      return await body(root, limit);
    } finally {
      // rm removes the links, never what they point to.
      await rm(root, { recursive: true, force: true });
    }
  });
}

// History of real runs: ids only, never the request or the reply.
async function logRun(entry: Record<string, string>) {
  const runDir = process.env.MIDSCENE_RUN_DIR;
  if (runDir) await appendFile(join(runDir, 'haiku.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** `agent-run args` (a --wait-alive start), then attach to the same run_id; both must show exactly `runner` and `model`, the end state done with a text. */
async function runOnce(exec: Exec, args: string[], options: Parameters<Exec>[1], runner: string, model: string, name: string) {
  const Run = z.object({ run_id: z.string().uuid(), runner: z.literal(runner), model: z.literal(model), state: z.string(), result_text: z.string().optional() });
  const runFrom = (stdout: string, what: string) => {
    const parsed = Run.safeParse(json(stdout, what));
    if (!parsed.success) throw invalid(what, parsed.error);
    return parsed.data;
  };
  const alive = runFrom(await exec(args, options), 'agent-run --wait-alive output');
  const done = runFrom(await exec(['attach', alive.run_id, '--json', '--timeout', String(RUN_S + 20)], options), `agent-run attach ${alive.run_id} output`);
  if (done.run_id !== alive.run_id) throw new Error(`agent-run attach ${alive.run_id} answered for ${done.run_id}`);
  if (done.state !== 'done' || !done.result_text) throw new Error(`${name} run ${alive.run_id} ended ${done.state} without a reply`);
  return { run_id: done.run_id, text: done.result_text };
}

/** One chat completion request answered by a Claude model through the midscene-haiku agent; `log` appends the run to MIDSCENE_RUN_DIR/haiku.jsonl. */
async function askClaude(model: string, request: Record<string, unknown>, signal: AbortSignal, exec: Exec, log: boolean) {
  const name = model === MODEL ? 'haiku' : `reviewModel ${model}`;
  return inPrivateDir(name, signal, async (root, limit) => {
    const config = join(root, 'config');
    const work = join(root, 'work');
    await mkdir(join(config, 'agents'), { recursive: true, mode: 0o700 });
    await mkdir(work, { mode: 0o700 });
    const source = join(homedir(), '.config', 'agent-run2');
    for (const link of CONFIG_LINKS) await symlink(join(source, link), join(config, link));
    await symlink(AGENT_FILE, join(config, 'agents', `${AGENT}.yaml`));
    const prepared = await prepare(request, work);
    const file = join(work, 'request.json');
    // Pretty, so Read can page it by lines; the counts let the agent check it read everything.
    const text = hideNames(JSON.stringify(prepared.body, null, 2));
    await writeFile(file, text, { mode: 0o600, flag: 'wx' });
    const options = { cwd: work, env: { ...hostEnv(), AGENT_RUN_CONFIG_DIR: config }, signal: limit };
    const task = `Answer the QA model request in ${file}: read all ${text.split('\n').length} lines of it, with offset and limit when Read returns only part, and all ${prepared.images} image files it lists, then play the next assistant turn and reply with the one JSON message your instructions define.`;
    const run = await runOnce(exec, [AGENT, task, '--model', model, '--cwd', work, '--timeout', String(RUN_S), '--wait-alive', '--json'], options, RUNNER, model, name);
    if (log && exec === agentRun) await logRun({ run_id: run.run_id, model, runner: RUNNER });
    // A mask the request did not have is agent-run's, not the model's answer.
    if (run.text.includes(MASK) && !text.includes(MASK)) throw new Error(`agent-run masked a value in the reply of ${run.run_id}`);
    return { reply: parseReply(showNames(run.text), prepared), runId: run.run_id };
  });
}

/** One chat completion request answered by Claude Haiku 5.5 through agent-run; throws on any run or reply it cannot trust. */
export async function haiku(request: Record<string, unknown>, signal: AbortSignal, exec: Exec = agentRun): Promise<Message> {
  return (await askClaude(MODEL, request, signal, exec, true)).reply;
}

/** One chat completion request answered by Claude Opus 5.5 through agent-run, tool calls included; refused unless agent-run routes it to claude. */
export async function opusCompletion(request: Record<string, unknown>, signal: AbortSignal, exec: Exec = agentRun): Promise<Message> {
  if (reviewerRunner(OPUS) !== RUNNER) throw new Error(`opusCompletion: ${OPUS} is not routed to ${RUNNER}`);
  return (await askClaude(OPUS, request, signal, exec, true)).reply;
}

/**
 * A review by a Claude reviewer (prompt and data:image URLs, JSON content asked) or by a Codex reviewer (text only, through the
 * opinion agent of ~/.config/agent-run2, the prompt in argv), as reviewerRunner routes `model`; traceId is the agent-run run_id.
 * Throws on any model it does not route and on any run or reply it cannot trust.
 */
export async function reviewModel(
  model: string,
  prompt: string,
  images: string[],
  signal: AbortSignal,
  exec: Exec = agentRun,
): Promise<{ text: string; traceId: string }> {
  const name = `reviewModel ${model}`;
  const runner = reviewerRunner(model);
  if (runner === 'claude') {
    const content = [{ type: 'text', text: prompt }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
    const { reply, runId } = await askClaude(model, { messages: [{ role: 'user', content }], response_format: { type: 'json_object' } }, signal, exec, false);
    if (reply.tool_calls || reply.content === null) throw new Error(`${name}: the reply is not content only`);
    return { text: reply.content, traceId: runId };
  }
  if (runner !== 'codex') throw new Error(`${name}: unknown model`);
  if (images.length > 0) throw new Error(`${name} reads text only, got ${images.length} images`);
  return inPrivateDir(name, signal, async (work, limit) => {
    const args = ['opinion', prompt, '--model', model, '--cwd', work, '--timeout', String(RUN_S), '--wait-alive', '--json'];
    const run = await runOnce(exec, args, { cwd: work, env: hostEnv(), signal: limit }, runner, model, name);
    return { text: run.text, traceId: run.run_id };
  });
}

const CHECK_PROMPT = `You check one screenshot of the web app under test, which runs on fake test data, for a fatal error in its active area: the main panel or the open dialog.
Fatal: a crash or error page such as "Something went wrong", "Application error" or "Unexpected error", a stack trace, a 404 or 500 page, a blank or almost blank screen, a spinner with nothing else.
Not fatal: historical "Failed" badges or statuses in lists, and older chat or thread messages that mention errors.
Answer with content only, the JSON {"ok":boolean,"reason":string}: ok is true only when the active area shows no fatal error; reason says in one sentence what you saw. When unsure, ok is false.`;

const Verdict = z.strictObject({ ok: z.boolean(), reason: z.string().min(1).max(500) });

// A chat completion as LiteLLM answers it: one content-only choice; the id goes to haiku.jsonl. Other fields are ignored.
const Completion = z.object({
  id: z.string().regex(/^[\w.:-]{1,200}$/),
  model: z.string(),
  choices: z.array(z.object({ message: z.object({ content: z.string(), tool_calls: z.array(z.unknown()).max(0).nullish() }) })).length(1),
});

/** One chat completion by the LiteLLM route `model` at site.litellm, never elsewhere; returns its content, logs a real fetch to haiku.jsonl. */
async function askLiteLLM(model: string, request: Record<string, unknown>, name: string, signal: AbortSignal, fetcher: typeof fetch): Promise<string> {
  const key = process.env.MIDSCENE_MODEL_API_KEY;
  if (!key) throw new Error(`${name}: MIDSCENE_MODEL_API_KEY is not set`);
  return limited(name, signal, async (limit) => {
    const init = {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, ...request }),
      redirect: 'error',
      signal: limit,
    } as const;
    // The error name only: a message could quote the URL or the reply.
    const response = await fetcher(`${site.litellm}/chat/completions`, init).catch((error: unknown) => {
      throw new Error(`${name}: the LiteLLM request failed (${error instanceof Error ? error.name : 'unknown'})`);
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${name}: LiteLLM answered HTTP ${response.status}`);
    }
    const parsed = Completion.safeParse(json(await response.text(), `${name}: the LiteLLM reply`));
    if (!parsed.success) throw invalid(`${name}: the LiteLLM reply`, parsed.error);
    // LiteLLM may name the route without its sub/ prefix.
    if (parsed.data.model !== model && `sub/${parsed.data.model}` !== model) throw new Error(`${name}: LiteLLM answered for another model`);
    if (fetcher === globalThis.fetch) await logRun({ model, runner: 'litellm', run_id: parsed.data.id });
    return parsed.data.choices[0].message.content;
  });
}

/**
 * Throws unless MIDSCENE_MODEL_NAME (default Haiku) finds no fatal error in the active area of the page's current screenshot.
 * A Claude model answers through agent-run, a LiteLLM route through `fetcher`; any other model is refused before the screenshot.
 */
export async function checkScreen(page: Page, name: string, signal: AbortSignal, exec: Exec = agentRun, fetcher: typeof fetch = fetch): Promise<void> {
  signal.throwIfAborted();
  const model = process.env.MIDSCENE_MODEL_NAME ?? MODEL;
  const claude = model === MODEL || reviewerRunner(model) === 'claude';
  if (!claude && !isLiteModel(model)) throw new Error(`checkScreen ${name}: ${model} is neither a Claude model nor a LiteLLM route`);
  // The viewport only, never page.url(): a pairing link carries its token there.
  const shot = await page.screenshot({ type: 'png' });
  const request = {
    messages: [
      { role: 'system', content: CHECK_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: `Screen: ${name}` },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${shot.toString('base64')}` } },
        ],
      },
    ],
    response_format: { type: 'json_object' },
  };
  let content: string;
  if (claude) {
    const { reply } = await askClaude(model, request, signal, exec, true);
    if (reply.tool_calls || reply.content === null) throw new Error(`checkScreen ${name}: the verdict is not content only, no pass`);
    content = reply.content;
  } else content = await askLiteLLM(model, request, `checkScreen ${name}`, signal, fetcher);
  const verdict = Verdict.safeParse(json(content, `checkScreen ${name} verdict`));
  if (!verdict.success) throw invalid(`checkScreen ${name}: no pass, the verdict`, verdict.error);
  if (!verdict.data.ok) throw new Error(`checkScreen ${name}: fatal error on screen: ${verdict.data.reason}`);
}

const EXECUTION_PROMPT = `You check the record of one finished deterministic browser test of the web app under test, which runs on fake test data.
Playwright code drove the browser; no AI model took part in the run and you drive nothing. You only judge whether the record is coherent.
You get the planned steps in order (phase, node, expectedName and, when the plan names one, the action or assertion type) and what was observed for each step (name, status, duration in ms). Values, selectors, scripts, keys and screenshots are left out on purpose.
expectedName is the name the runner gives that step, computed by code: the node alone in phase "case", the phase, one space and the node in phase "beforeAll" or "afterAll". Compare each observed name with the expectedName of the planned step at the same position, exactly; a "case" step named by its node alone, without a phase prefix, is correct.
ok is true only when every observed name equals its planned expectedName in the same order, every status is "passed" and every duration is a number of milliseconds of 0 or more; 0 ms is correct, a fast step rounds down to it. Anything missing, extra, out of order, failed or that you cannot confirm means ok false.
One exception: a app.dbRowExists, app.dbRowAbsent or app.dbFieldEmpty step may have status "skipped". The code sends it only when the run had MSQA_VERIFY_DB=false, so that database check was skipped on purpose; count it as fine, not as missing or failed.
Answer with content only, the JSON {"ok":boolean,"reason":string}; reason says in one sentence what you checked.`;

// Node and phase names of a plan; an action is sent only when it is a short identifier, never a free value.
const PLAIN_NAME = /^[\w.$-]{1,80}$/;
const ACTION = /^[\w.-]{1,40}$/;
// The nodes MSQA_VERIFY_DB=false skips (a pack's database Nodes); console/playwright-runtime.ts keeps the same set, not exported.
const DB = new Set(['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty']);

type Plan = { steps: readonly { phase: string; node: string; input?: unknown }[] };
type Observations = readonly { name: string; status: string; durationMs?: number }[];

/**
 * Returns MIDSCENE_MODEL_NAME, claude-opus-5-5 (through opusCompletion) or a LiteLLM route (through `fetcher`), once it finds
 * the observed steps of a deterministic run coherent with `plan`.
 * Text only: phase, node, expectedName and action per planned step, name, status and duration per observed one; no input value or screenshot.
 * Throws before any run or fetch on another model, on a step missing, extra, renamed, not passed or without a duration.
 * A app.db* step may be skipped only with MSQA_VERIFY_DB=false; it reaches the model as skipped.
 */
export async function checkExecution(
  plan: Plan,
  observed: Observations,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  exec: Exec = agentRun,
): Promise<string> {
  signal.throwIfAborted();
  const model = process.env.MIDSCENE_MODEL_NAME ?? '';
  const opus = model === OPUS && reviewerRunner(model) === RUNNER;
  if (!opus && !isLiteModel(model)) throw new Error(`checkExecution: ${model || 'no model'} is neither ${OPUS} nor a LiteLLM route`);
  const record = executionRecord(plan, observed);
  const request = {
    messages: [
      { role: 'system', content: EXECUTION_PROMPT },
      { role: 'user', content: record },
    ],
    response_format: { type: 'json_object' },
  };
  let content: string;
  if (opus) {
    const reply = await opusCompletion(request, signal, exec);
    if (reply.tool_calls || reply.content === null) throw new Error('checkExecution: the verdict is not content only, no pass');
    content = reply.content;
  } else content = await askLiteLLM(model, request, 'checkExecution', signal, fetcher);
  const verdict = Verdict.safeParse(json(content, 'checkExecution verdict'));
  if (!verdict.success) throw invalid('checkExecution: no pass, the verdict', verdict.error);
  if (!verdict.data.ok) throw new Error(`checkExecution: the model refused the run: ${verdict.data.reason}`);
  return model;
}

/** Both execution checks use this exact gate and the same value-free record. */
export function executionRecord(plan: Plan, observed: Observations): string {
  if (plan.steps.length === 0 || observed.length !== plan.steps.length)
    throw new Error(`checkExecution: ${observed.length} observed steps for ${plan.steps.length} planned`);
  const planned = plan.steps.map(({ phase, node, input }, i) => {
    if (!PLAIN_NAME.test(phase) || !PLAIN_NAME.test(node)) throw new Error(`checkExecution: step ${i + 1} has no plain phase and node`);
    const { name, status, durationMs } = observed[i];
    // readResult names a step by its node, after its phase in beforeAll and afterAll; playwrightPlan calls the case steps 'case'.
    const expected = phase === 'case' ? node : `${phase} ${node}`;
    if (name !== expected) throw new Error(`checkExecution: step ${i + 1} is not the planned ${expected}`);
    const skippedDb = status === 'skipped' && process.env.MSQA_VERIFY_DB === 'false' && DB.has(node);
    if (status !== 'passed' && !skippedDb) throw new Error(`checkExecution: step ${i + 1} did not pass`);
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) throw new Error(`checkExecution: step ${i + 1} has no duration`);
    const action = (input as { action?: unknown } | null | undefined)?.action;
    return typeof action === 'string' && ACTION.test(action) ? { phase, node, expectedName: expected, action } : { phase, node, expectedName: expected };
  });
  return JSON.stringify({ planned, observed: observed.map(({ name, status, durationMs }) => ({ name, status, durationMs })) });
}
