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
import { hostVars, keptVars, limits, maybeText, noCache, routeOf, text, textOf, units, unitsOf } from '../console/rattle-supervise.ts';
import { callOp } from '../console/rattle-transport.ts';
import { site } from '../console/site.ts';
import { operations as redaction } from '../rattle/rules/06-redact/redact_wire/ts/codec.ts';
import {
  operations, type AgentAnswer, type Args, type Asker, type Image, type LiteAnswer, type RunFlaw, type ToolList, type VerdictText,
} from '../rattle/rules/08-supervise/supervise_wire/ts/codec.ts';
import { operations as timeline } from '../rattle/rules/09-timeline/timeline_wire/ts/codec.ts';

const OPS = {
  prepare_request: noCache(operations.prepare_request),
  reply_body: noCache(operations.reply_body),
  parse_reply: noCache(operations.parse_reply),
  agent_env: noCache(operations.agent_env),
  check_run: noCache(operations.check_run),
  route_model: noCache(operations.route_model),
  check_verdict: noCache(operations.check_verdict),
  lite_step: noCache(operations.lite_step),
  execution_record: noCache(timeline.execution_record),
};

const MODEL = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-5';
const RUNNER = 'claude';
const AGENT = 'midscene-haiku';
const AGENT_FILE = fileURLToPath(new URL('./midscene-haiku.yaml', import.meta.url));
const CONFIG_LINKS = ['machine.yaml', 'models.yaml', 'runners', 'defaults.yaml'];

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

function readJson(source: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(source) };
  } catch {
    return undefined;
  }
}

// Issue paths and codes only: a message could quote the model's text.
const invalid = (what: string, error: z.ZodError) =>
  new Error(`${what} is invalid: ${error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.code}`).join(', ')}`);

/** The tools of a request; one without tools has an empty list, and one whose tools are no list has null. */
function toolList(tools: unknown): ToolList | null {
  if (tools === undefined) return { items: [] };
  if (!Array.isArray(tools)) return null;
  return { items: tools.map((tool) => ({ is_function: tool?.type === 'function', name: maybeText(tool?.function?.name) })) };
}

/** An image_url: the bytes it holds, none when it is no base64, and what the rule reads of it. */
function readImage(url: unknown): { bytes: Buffer; facts: Image } {
  const whole = typeof url === 'string' ? url : '';
  const start = whole.slice(0, whole.indexOf(',') + 1);
  const data = whole.slice(start.length);
  const is_base64 = /^[A-Za-z0-9+/]+={0,2}$/.test(data);
  const bytes = Buffer.from(is_base64 ? data : '', 'base64');
  // 64 bytes are more than any start the rule accepts.
  return { bytes, facts: { start: Buffer.from(start).subarray(0, 64), is_base64, size: bytes.length } };
}
const EXTENSIONS = { Png: 'png', Jpg: 'jpg', Webp: 'webp', Gif: 'gif' };

interface Prepared {
  body: Record<string, unknown>;
  toolNames: Set<string>;
  jsonFormat: boolean;
  images: number;
}

/** The request as the agent reads it: messages, tools, tool_choice and response_format only, every image_url saved under `dir`. */
export async function prepare(request: Record<string, unknown>, dir: string): Promise<Prepared> {
  const { messages, tools, tool_choice, response_format } = request;
  const images: { bytes: Buffer; facts: Image; file: { type: 'image_file'; path: string } }[] = [];
  // Every image in order; its path is known only after the rule named its kind.
  const localize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(localize);
    if (value === null || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    if (object.type === 'image_url') {
      const image = object.image_url;
      const file = { type: 'image_file' as const, path: '' };
      images.push({ ...readImage(typeof image === 'string' ? image : (image as { url?: unknown } | undefined)?.url), file });
      return file;
    }
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, localize(item)]));
  };
  const local = localize(messages);
  const offered = toolList(tools);
  const answer = callOp(OPS.prepare_request, {
    messages: Array.isArray(messages) ? messages.length : null,
    tools: offered,
    images: images.map((image) => image.facts),
    format: maybeText((response_format as { type?: unknown } | undefined)?.type),
  });
  if (answer.tag === 'NoMessages') throw new Error('the request has no messages');
  if (answer.tag === 'BadTools') throw new Error('request.tools is invalid');
  if (answer.tag === 'BadImage') throw new Error('image_url must be a base64 data:image/png, jpeg, webp or gif URL');
  if (answer.tag === 'BadSize') throw new Error(`an image has ${images[answer.value].bytes.length} bytes, none or too many`);
  const { kinds, wants_json } = answer.value;
  await Promise.all(images.map(async ({ bytes, file }, at) => {
    file.path = join(dir, `image-${at + 1}.${EXTENSIONS[kinds[at]]}`);
    await writeFile(file.path, bytes, { mode: 0o600, flag: 'wx' });
  }));
  return {
    body: { messages: local, tools, tool_choice, response_format },
    toolNames: new Set((offered?.items ?? []).flatMap(({ name }) => (name ? [textOf(name)] : []))),
    jsonFormat: wants_json,
    images: images.length,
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

const MASK = '[REDACTED]';
/** The part of an agent's text that is its reply, without the one fence tolerated around it. undefined when agent-run masked a
 * value: the text has a mask that the request did not have. */
function replyBody(reply: string, wasMasked: boolean): string | undefined {
  const whole = reply.trim();
  const bytes = Buffer.from(whole);
  const part = callOp(OPS.reply_body, {
    head: bytes.subarray(0, 8), tail: bytes.subarray(-4), size: bytes.length, is_masked: reply.includes(MASK), was_masked: wasMasked,
  });
  if (part === 'Masked') return undefined;
  if (part === 'Whole') return whole;
  return whole.slice((part === 'Fenced' ? '```\n' : '```json\n').length, -'\n```'.length);
}

function argsOf(source: string): Args {
  const read = readJson(source);
  if (!read) return 'NotJson';
  return read.value !== null && typeof read.value === 'object' && !Array.isArray(read.value) ? 'Object' : 'NotObject';
}

/** The agent's final text as one assistant message, refused unless it keeps the request's tools and format. */
export function parseReply(reply: string, prepared: Pick<Prepared, 'toolNames' | 'jsonFormat'>): Message {
  // Nobody says here what the request held, so a mask is no reason to refuse; askClaude() refuses it first.
  return readReply(replyBody(reply, true) ?? '', prepared);
}

function readReply(body: string, prepared: Pick<Prepared, 'toolNames' | 'jsonFormat'>): Message {
  const read = readJson(body);
  const shape = read && Reply.safeParse(read.value);
  const message = shape?.data;
  const content = message?.content ?? null;
  const calls = message?.tool_calls ?? [];
  const answer = callOp(OPS.parse_reply, {
    message: message ? {
      content: content === null ? null : { is_empty: content === '', is_json: readJson(content) !== undefined },
      calls: calls.map((call) => ({ name: text(call.function.name), args: argsOf(call.function.arguments) })),
    } : null,
    tools: [...prepared.toolNames].map(text),
    wants_json: prepared.jsonFormat,
  });
  switch (answer.tag) {
    case 'Content':
      return { content };
    case 'Calls':
      return {
        content,
        tool_calls: calls.map((call) => ({ id: call.id ?? `call_${randomUUID()}`, type: 'function' as const, function: call.function })),
      };
    case 'Malformed':
      throw shape?.error ? invalid('the haiku reply', shape.error) : new Error('the haiku reply is not JSON');
    case 'Empty':
      throw new Error('the haiku reply has neither content nor tool_calls');
    case 'ContentNotJson':
      throw new Error('the haiku content under a JSON response_format is not JSON');
    case 'UnknownTool':
      throw new Error(`the haiku reply calls ${calls[answer.value].function.name}, not a tool of the request`);
    case 'ArgumentsNotJson':
      throw new Error(`the arguments of ${calls[answer.value].function.name} is not JSON`);
    case 'ArgumentsNotObject':
      throw new Error(`the arguments of ${calls[answer.value].function.name} are not a JSON object`);
  }
}

// agent-run masks in its output the value of every field named like a secret, projectKey and issueKey included, so a tool call
// would reach the app with "[REDACTED]" for a project. The agent reads and writes those names with a final "_", which is not masked.
const hideNames = (source: string) => unitsOf(callOp(redaction.hide_names, units(source)));
const showNames = (source: string) => unitsOf(callOp(redaction.show_names, units(source)));

/** The only host variables agent-run sees: no MIDSCENE_*, TARGET_* or keys. */
const hostEnv = () => keptVars(process.env, callOp(OPS.agent_env, hostVars(process.env)));

/** Runs `body` with a signal that also fires when the time of an answer is over. */
async function limited<T>(name: string, signal: AbortSignal, body: (limit: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const { answer_ms } = limits();
  const limit = AbortSignal.any([signal, AbortSignal.timeout(answer_ms)]);
  try {
    return await body(limit);
  } catch (error) {
    if (limit.aborted && !signal.aborted) throw new Error(`${name} gave no answer within ${answer_ms / 1000} s`);
    throw error;
  }
}

/** Runs `body` in a private directory removed in every case, with the signal of limited(). */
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

const Run = z.object({ run_id: z.string(), runner: z.string(), model: z.string(), state: z.string(), result_text: z.string().optional() });

/** One answer of agent-run: what the rule reads of it, the run when it is one, and why it is none. */
function readRun(stdout: string): { facts: AgentAnswer; run?: z.infer<typeof Run>; error?: z.ZodError } {
  const read = readJson(stdout);
  if (!read) return { facts: { tag: 'NotJson' } };
  const { data: run, error } = Run.safeParse(read.value);
  if (!run) return { facts: { tag: 'Malformed' }, error };
  const value = { run_id: text(run.run_id), runner: text(run.runner), model: text(run.model), state: text(run.state), has_text: Boolean(run.result_text) };
  return { facts: { tag: 'Run', value }, run };
}

const badRun = (what: string, flaw: RunFlaw, error?: z.ZodError) => {
  if (error) return invalid(what, error);
  const bad = [flaw.bad_id && 'run_id invalid_format', flaw.bad_runner && 'runner invalid_value', flaw.bad_model && 'model invalid_value'];
  return new Error(`${what} is invalid: ${bad.filter(Boolean).join(', ')}`);
};

/** `agent-run args` (a --wait-alive start), then attach to the same run_id; the rule checks both answers against `runner` and `model`. */
async function runOnce(exec: Exec, args: string[], options: Parameters<Exec>[1], runner: string, model: string, name: string) {
  const asked = { runner: text(runner), model: text(model) };
  const alive = readRun(await exec(args, options));
  const begun = callOp(OPS.check_run, { ...asked, alive: alive.facts, done: null });
  if (begun.tag === 'AliveInvalid') throw badRun('agent-run --wait-alive output', begun.value, alive.error);
  if (begun.tag !== 'Attach' || !alive.run) throw new Error('agent-run --wait-alive output is not JSON');
  const { run_id } = alive.run;
  const attach = `agent-run attach ${run_id}`;
  const done = readRun(await exec(['attach', run_id, '--json', '--timeout', `${limits().attach_s}`], options));
  const ended = callOp(OPS.check_run, { ...asked, alive: alive.facts, done: done.facts });
  if (ended.tag === 'DoneInvalid') throw badRun(`${attach} output`, ended.value, done.error);
  if (ended.tag === 'OtherRun') throw new Error(`${attach} answered for ${done.run?.run_id}`);
  if (ended.tag === 'NoReply') throw new Error(`${name} run ${run_id} ended ${done.run?.state} without a reply`);
  if (ended.tag !== 'Reply' || !done.run?.result_text) throw new Error(`${attach} output is not JSON`);
  return { run_id, text: done.run.result_text };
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
    const sent = hideNames(JSON.stringify(prepared.body, null, 2));
    await writeFile(file, sent, { mode: 0o600, flag: 'wx' });
    const options = { cwd: work, env: { ...hostEnv(), AGENT_RUN_CONFIG_DIR: config }, signal: limit };
    const task = `Answer the QA model request in ${file}: read all ${sent.split('\n').length} lines of it, with offset and limit when Read returns only part, and all ${prepared.images} image files it lists, then play the next assistant turn and reply with the one JSON message your instructions define.`;
    const run = await runOnce(exec, [AGENT, task, '--model', model, '--cwd', work, '--timeout', `${limits().agent_s}`, '--wait-alive', '--json'], options, RUNNER, model, name);
    if (log && exec === agentRun) await logRun({ run_id: run.run_id, model, runner: RUNNER });
    const body = replyBody(run.text, sent.includes(MASK));
    if (body === undefined) throw new Error(`agent-run masked a value in the reply of ${run.run_id}`);
    return { reply: readReply(showNames(body), prepared), runId: run.run_id };
  });
}

/** Who answers a question about `model`, and the model that is asked: the rule names one when none is given. */
function routed(asker: Asker, model: string | undefined, images = 0) {
  const answer = callOp(OPS.route_model, { asker, model: maybeText(model), route: model === undefined ? 'Unrouted' : routeOf(model), images });
  return { model: textOf(answer.model), way: answer.way };
}

/** One chat completion request answered by Claude Haiku 5.5 through agent-run; throws on any run or reply it cannot trust. */
export async function haiku(request: Record<string, unknown>, signal: AbortSignal, exec: Exec = agentRun): Promise<Message> {
  return (await askClaude(MODEL, request, signal, exec, true)).reply;
}

/** One chat completion request answered by Claude Opus 5.5 through agent-run, tool calls included; refused unless agent-run routes it to claude. */
export async function opusCompletion(request: Record<string, unknown>, signal: AbortSignal, exec: Exec = agentRun): Promise<Message> {
  const { model, way } = routed('Completion', OPUS);
  if (way !== 'Claude') throw new Error(`opusCompletion: ${OPUS} is not routed to ${RUNNER}`);
  return (await askClaude(model, request, signal, exec, true)).reply;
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
  const { way } = routed('Review', model, images.length);
  if (way === 'Claude') {
    const content = [{ type: 'text', text: prompt }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
    const { reply, runId } = await askClaude(model, { messages: [{ role: 'user', content }], response_format: { type: 'json_object' } }, signal, exec, false);
    if (reply.tool_calls || reply.content === null) throw new Error(`${name}: the reply is not content only`);
    return { text: reply.content, traceId: runId };
  }
  if (way === 'TextOnly') throw new Error(`${name} reads text only, got ${images.length} images`);
  if (way !== 'Codex') throw new Error(`${name}: unknown model`);
  return inPrivateDir(name, signal, async (work, limit) => {
    const args = ['opinion', prompt, '--model', model, '--cwd', work, '--timeout', `${limits().agent_s}`, '--wait-alive', '--json'];
    const run = await runOnce(exec, args, { cwd: work, env: hostEnv(), signal: limit }, 'codex', model, name);
    return { text: run.text, traceId: run.run_id };
  });
}

const CHECK_PROMPT = `You check one screenshot of the web app under test, which runs on fake test data, for a fatal error in its active area: the main panel or the open dialog.
Fatal: a crash or error page such as "Something went wrong", "Application error" or "Unexpected error", a stack trace, a 404 or 500 page, a blank or almost blank screen, a spinner with nothing else.
Not fatal: historical "Failed" badges or statuses in lists, and older chat or thread messages that mention errors.
Answer with content only, the JSON {"ok":boolean,"reason":string}: ok is true only when the active area shows no fatal error; reason says in one sentence what you saw. When unsure, ok is false.`;

const Verdict = z.strictObject({ ok: z.boolean(), reason: z.string() });

/** The verdict in a model's text: what the rules read of it, its reason, and why it is none. `trims`: spaces around the reason do not count. */
export function readVerdict(source: string, trims = false): { facts: VerdictText; reason?: string; error?: z.ZodError } {
  const read = readJson(source);
  if (!read) return { facts: { tag: 'NotJson' } };
  const { data, error } = Verdict.safeParse(read.value);
  if (!data) return { facts: { tag: 'Malformed' }, error };
  const { ok, reason } = data;
  return { facts: { tag: 'Said', value: { ok, reason_size: (trims ? reason.trim() : reason).length } }, reason };
}

/** Returns only when the rule accepts the verdict in `content`, null for a reply that is not content only. */
function judge(name: string, content: string | null, refused: string): void {
  const { facts, reason, error } = readVerdict(content ?? '');
  const answer = callOp(OPS.check_verdict, { is_content: content !== null, text: facts });
  if (answer === 'Accepted') return;
  if (answer === 'NotContent') throw new Error(`${name}: the verdict is not content only, no pass`);
  if (answer === 'NotJson') throw new Error(`${name} verdict is not JSON`);
  if (answer === 'Refused') throw new Error(`${name}: ${refused}: ${reason}`);
  const what = `${name}: no pass, the verdict`;
  throw error ? invalid(what, error) : new Error(`${what} is invalid: reason ${reason ? 'too_big' : 'too_small'}`);
}

// A chat completion as LiteLLM answers it, its shape only; the id goes to haiku.jsonl. Other fields are ignored.
const Completion = z.object({
  id: z.string(),
  model: z.string(),
  choices: z.array(z.object({ message: z.object({ content: z.unknown(), tool_calls: z.array(z.unknown()).nullish() }) })),
});

/** What stands out in a completion that the rule refused, for the error only. */
function oddity({ choices }: z.infer<typeof Completion>): string {
  if (choices.length !== 1) return `choices ${choices.length ? 'too_big' : 'too_small'}`;
  const [{ message }] = choices;
  if (message.tool_calls?.length) return 'choices.0.message.tool_calls too_big';
  return typeof message.content === 'string' ? 'id invalid_format' : 'choices.0.message.content invalid_type';
}

/** One chat completion by the LiteLLM route `model` at site.litellm, never elsewhere; returns its content, logs a real fetch to haiku.jsonl. */
async function askLiteLLM(model: string, request: Record<string, unknown>, name: string, signal: AbortSignal, fetcher: typeof fetch): Promise<string> {
  const key = process.env.MIDSCENE_MODEL_API_KEY;
  const step = (sent: LiteAnswer | null) => callOp(OPS.lite_step, { model: text(model), has_key: Boolean(key), sent });
  if (step(null) !== 'Send') throw new Error(`${name}: MIDSCENE_MODEL_API_KEY is not set`);
  return limited(name, signal, async (limit) => {
    const init = {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, ...request }),
      redirect: 'error',
      signal: limit,
    } as const;
    // The error name only: a message could quote the URL or the reply.
    let failure = 'unknown';
    const response = await fetcher(`${site.litellm}/chat/completions`, init).catch((error: unknown) => {
      if (error instanceof Error) failure = error.name;
      return undefined;
    });
    const begun = step(response ? { tag: 'Status', value: response.status } : { tag: 'Failed' });
    if (!response) throw new Error(`${name}: the LiteLLM request failed (${failure})`);
    if (begun !== 'Read') {
      await response.body?.cancel();
      throw new Error(`${name}: LiteLLM answered HTTP ${response.status}`);
    }
    const read = readJson(await response.text());
    const shape = read && Completion.safeParse(read.value);
    const completion = shape?.data;
    const ended = step(!read ? { tag: 'NotJson' } : !completion ? { tag: 'Malformed' } : { tag: 'Completion', value: {
      id: text(completion.id),
      model: text(completion.model),
      choices: completion.choices.map(({ message }) => ({ has_content: typeof message.content === 'string', calls: message.tool_calls?.length ?? 0 })),
    } });
    const what = `${name}: the LiteLLM reply`;
    if (ended === 'NotJson') throw new Error(`${what} is not JSON`);
    if (ended === 'OtherModel') throw new Error(`${name}: LiteLLM answered for another model`);
    const content = completion?.choices[0]?.message.content;
    if (ended !== 'Accept' || !completion || typeof content !== 'string')
      throw shape?.error ? invalid(what, shape.error) : new Error(`${what} is invalid: ${completion ? oddity(completion) : '(root)'}`);
    if (fetcher === globalThis.fetch) await logRun({ model, runner: 'litellm', run_id: completion.id });
    return content;
  });
}

/**
 * Throws unless MIDSCENE_MODEL_NAME (default Haiku) finds no fatal error in the active area of the page's current screenshot.
 * A Claude model answers through agent-run, a LiteLLM route through `fetcher`; any other model is refused before the screenshot.
 */
export async function checkScreen(page: Page, name: string, signal: AbortSignal, exec: Exec = agentRun, fetcher: typeof fetch = fetch): Promise<void> {
  signal.throwIfAborted();
  const { model, way } = routed('Screen', process.env.MIDSCENE_MODEL_NAME);
  if (way !== 'Claude' && way !== 'Litellm') throw new Error(`checkScreen ${name}: ${model} is neither a Claude model nor a LiteLLM route`);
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
  const content = way === 'Claude'
    ? contentOnly((await askClaude(model, request, signal, exec, true)).reply)
    : await askLiteLLM(model, request, `checkScreen ${name}`, signal, fetcher);
  judge(`checkScreen ${name}`, content, 'fatal error on screen');
}

/** The text of a reply that calls no tool, else null. */
const contentOnly = (reply: Message) => (reply.tool_calls ? null : reply.content);

const EXECUTION_PROMPT = `You check the record of one finished deterministic browser test of the web app under test, which runs on fake test data.
Playwright code drove the browser; no AI model took part in the run and you drive nothing. You only judge whether the record is coherent.
You get the planned steps in order (phase, node, expectedName and, when the plan names one, the action or assertion type) and what was observed for each step (name, status, duration in ms). Values, selectors, scripts, keys and screenshots are left out on purpose.
expectedName is the name the runner gives that step, computed by code: the node alone in phase "case", the phase, one space and the node in phase "beforeAll" or "afterAll". Compare each observed name with the expectedName of the planned step at the same position, exactly; a "case" step named by its node alone, without a phase prefix, is correct.
ok is true only when every observed name equals its planned expectedName in the same order, every status is "passed" and every duration is a number of milliseconds of 0 or more; 0 ms is correct, a fast step rounds down to it. Anything missing, extra, out of order, failed or that you cannot confirm means ok false.
One exception: a app.dbRowExists, app.dbRowAbsent or app.dbFieldEmpty step may have status "skipped". The code sends it only when the run had MSQA_VERIFY_DB=false, so that database check was skipped on purpose; count it as fine, not as missing or failed.
Answer with content only, the JSON {"ok":boolean,"reason":string}; reason says in one sentence what you checked.`;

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
  const { model, way } = routed('Execution', process.env.MIDSCENE_MODEL_NAME);
  if (way !== 'Claude' && way !== 'Litellm') throw new Error(`checkExecution: ${model || 'no model'} is neither ${OPUS} nor a LiteLLM route`);
  const record = executionRecord(plan, observed);
  const request = {
    messages: [
      { role: 'system', content: EXECUTION_PROMPT },
      { role: 'user', content: record },
    ],
    response_format: { type: 'json_object' },
  };
  const content = way === 'Claude'
    ? contentOnly(await opusCompletion(request, signal, exec))
    : await askLiteLLM(model, request, 'checkExecution', signal, fetcher);
  judge('checkExecution', content, 'the model refused the run');
  return model;
}

/** Both execution checks use this exact gate and the same value-free record. */
export function executionRecord(plan: Plan, observed: Observations): string {
  const actionOf = (input: unknown) => (input as { action?: unknown } | null | undefined)?.action;
  const answer = callOp(OPS.execution_record, {
    planned: plan.steps.map(({ phase, node, input }) => ({ phase: text(phase), node: text(node), action: maybeText(actionOf(input)) })),
    // A duration that is no finite number is no duration, and the wire has no form for it.
    observed: observed.map(({ name, status, durationMs }) => ({
      name: text(name), status: text(status), duration: durationMs !== undefined && Number.isFinite(durationMs) ? durationMs : null,
    })),
    verify_db: maybeText(process.env.MSQA_VERIFY_DB),
  });
  const refused = (at: bigint, why: string) => new Error(`checkExecution: step ${at + 1n} ${why}`);
  if (answer.tag === 'OtherCount') throw new Error(`checkExecution: ${observed.length} observed steps for ${plan.steps.length} planned`);
  if (answer.tag === 'NotPlain') throw refused(answer.value, 'has no plain phase and node');
  if (answer.tag === 'Renamed') throw refused(answer.value.step, `is not the planned ${textOf(answer.value.expected)}`);
  if (answer.tag === 'NotPassed') throw refused(answer.value, 'did not pass');
  if (answer.tag === 'NoDuration') throw refused(answer.value, 'has no duration');
  const planned = plan.steps.map(({ phase, node, input }, at) => {
    const { expected, shows_action } = answer.value[at];
    return { phase, node, expectedName: textOf(expected), ...(shows_action && { action: actionOf(input) }) };
  });
  return JSON.stringify({ planned, observed: observed.map(({ name, status, durationMs }) => ({ name, status, durationMs })) });
}
