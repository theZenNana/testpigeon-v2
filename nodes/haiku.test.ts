// haiku.ts offline: the reply parser, the request file, haiku()/checkScreen() against a fake agent-run, checkExecution() against a fake fetch.
// No CLI, model, browser or network; HOME points at a fake ~/.config/agent-run2.
//   pnpm exec tsx --test nodes/haiku.test.ts
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Page } from 'playwright';
import { site } from '../console/site.ts';
import { checkExecution, checkScreen, type Exec, haiku, opusCompletion, parseReply, prepare, reviewModel } from './haiku.ts';

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const RUN_ID = '01234567-89ab-4cde-8f01-23456789abcd';
const PNG = Buffer.from('fake png bytes');
const DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`;
const plain = { toolNames: new Set<string>(), jsonFormat: false };
const withTool = { toolNames: new Set(['click']), jsonFormat: false };

// A fake ~/.config/agent-run2 under a temporary HOME, plus variables agent-run must never see.
const fakeHome = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'haiku-home-'));
  const config = join(home, '.config', 'agent-run2');
  mkdirSync(join(config, 'runners'), { recursive: true });
  for (const name of ['machine.yaml', 'models.yaml', 'defaults.yaml', 'runners/claude.yaml']) writeFileSync(join(config, name), 'version: 1\n');
  const names = ['HOME', 'MIDSCENE_MODEL_API_KEY', 'TARGET_BASE_URL', 'MIDSCENE_MODEL_NAME', 'MIDSCENE_MODEL_BASE_URL'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { HOME: home, MIDSCENE_MODEL_API_KEY: 'secret-midscene', TARGET_BASE_URL: 'http://127.0.0.1:4701' });
  // checkScreen then asks its default, Haiku.
  delete process.env.MIDSCENE_MODEL_NAME;
  t.after(() => {
    restoreEnv(saved);
    rmSync(home, { recursive: true });
  });
  return config;
};

// agent-run as haiku() sees it: --wait-alive answers running, attach answers `final` over a done run; `model` sets runner and model of both.
const fakeRun = (
  resultText: string,
  final: Record<string, unknown> = {},
  inspect?: (args: string[], options: Parameters<Exec>[1]) => void,
  model: Record<string, unknown> = { runner: 'claude', model: 'claude-haiku-5-5' },
) => {
  const calls: string[][] = [];
  const exec: Exec = async (args, options) => {
    calls.push(args);
    inspect?.(args, options);
    const run = { run_id: RUN_ID, ...model };
    return JSON.stringify(args[0] === 'attach' ? { ...run, state: 'done', result_text: resultText, ...final } : { ...run, state: 'running' });
  };
  return { exec, calls };
};

const signal = () => new AbortController().signal;

test('parseReply returns content-only replies, a whole-answer fence tolerated', () => {
  assert.deepEqual(parseReply('{"content":"Done"}', plain), { content: 'Done' });
  assert.deepEqual(parseReply('```json\n{"content":"Done"}\n```', plain), { content: 'Done' });
});

test('parseReply keeps tool calls of the request and fills a missing id', () => {
  const reply = parseReply('{"content":null,"tool_calls":[{"type":"function","function":{"name":"click","arguments":"{\\"x\\":1}"}}]}', withTool);
  assert.equal(reply.content, null);
  assert.equal(reply.tool_calls?.[0]?.function.name, 'click');
  assert.equal(reply.tool_calls?.[0]?.function.arguments, '{"x":1}');
  assert.match(reply.tool_calls?.[0]?.id ?? '', /^call_[0-9a-f-]{36}$/);
});

test('parseReply reads an empty tool_calls next to content as no call', () => {
  assert.deepEqual(parseReply('{"content":"Done","tool_calls":[]}', withTool), { content: 'Done' });
  assert.deepEqual(parseReply('{"content":"{}","tool_calls":[]}', { ...plain, jsonFormat: true }), { content: '{}' });
  assert.throws(() => parseReply('{"content":"not json","tool_calls":[]}', { ...plain, jsonFormat: true }), /under a JSON response_format is not JSON/);
});

test('parseReply refuses replies outside the contract', () => {
  const call = (name: string, args: string) => `{"content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"${name}","arguments":${JSON.stringify(args)}}}]}`;
  assert.throws(() => parseReply('Sure, here it is', plain), /not JSON/);
  assert.throws(() => parseReply('{"content":"x","extra":1}', plain), /invalid: \(root\) unrecognized_keys/);
  assert.throws(() => parseReply('{"content":null}', plain), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"content":null,"tool_calls":[]}', withTool), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"content":"","tool_calls":[]}', withTool), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"tool_calls":[]}', withTool), /invalid: content invalid_type/);
  assert.throws(() => parseReply('{"content":null,"tool_calls":null}', withTool), /invalid: tool_calls invalid_type/);
  assert.throws(() => parseReply(call('type', '{}'), withTool), /calls type, not a tool of the request/);
  assert.throws(() => parseReply(call('click', '{}'), plain), /calls click, not a tool/);
  assert.throws(() => parseReply(call('click', '{x:1}'), withTool), /arguments of click is not JSON/);
  assert.throws(() => parseReply(call('click', '[1]'), withTool), /not a JSON object/);
  assert.throws(() => parseReply('{"content":"not json"}', { ...plain, jsonFormat: true }), /under a JSON response_format is not JSON/);
});

test('prepare saves data:image URLs as private files and keeps only the request fields', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'haiku-prepare-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const prepared = await prepare(
    {
      model: 'claude-haiku-5-5',
      api_key: 'secret',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: DATA_URL, detail: 'high' } }] }],
      tools: [{ type: 'function', function: { name: 'click', parameters: {} } }],
      response_format: { type: 'json_object' },
    },
    dir,
  );
  const path = join(dir, 'image-1.png');
  assert.deepEqual(Object.keys(prepared.body).filter((key) => prepared.body[key] !== undefined), ['messages', 'tools', 'response_format']);
  assert.deepEqual(prepared.body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_file', path }] }]);
  assert.deepEqual(readFileSync(path), PNG);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual([...prepared.toolNames], ['click']);
  assert.equal(prepared.jsonFormat, true);
});

test('prepare refuses remote image URLs and requests without messages', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'haiku-prepare-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const image = (url: string) => ({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] });
  await assert.rejects(prepare(image('https://example.com/a.png'), dir), /must be a base64 data:image/);
  await assert.rejects(prepare(image('data:text/html;base64,PGI+'), dir), /must be a base64 data:image/);
  await assert.rejects(prepare({ messages: [] }, dir), /no messages/);
  await assert.rejects(prepare({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: {} }] }, dir), /request.tools is invalid/);
});

test('haiku runs the one agent from a private config, the request in a file, then removes it all', async (t) => {
  const config = fakeHome(t);
  let root = '';
  let lines = 0;
  const { exec, calls } = fakeRun('{"content":"Done"}', {}, (args, { cwd, env }) => {
    if (args[0] === 'attach') return;
    root = dirname(cwd);
    assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.equal(env.AGENT_RUN_CONFIG_DIR, join(root, 'config'));
    assert.deepEqual(Object.keys(env).filter((name) => /^(MIDSCENE|TARGET)_/.test(name)), []);
    for (const name of ['machine.yaml', 'models.yaml', 'runners', 'defaults.yaml']) assert.equal(readlinkSync(join(root, 'config', name)), join(config, name));
    assert.match(readlinkSync(join(root, 'config', 'agents', 'midscene-haiku.yaml')), /nodes\/midscene-haiku\.yaml$/);
    const text = readFileSync(join(cwd, 'request.json'), 'utf8');
    assert.match(text, /^\{\n {2}"messages": \[\n/);
    lines = text.split('\n').length;
    const request = JSON.parse(text);
    assert.deepEqual(request.messages[0].content[0], { type: 'image_file', path: join(cwd, 'image-1.png') });
    assert.deepEqual(readFileSync(join(cwd, 'image-1.png')), PNG);
  });
  const reply = await haiku({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }] }, signal(), exec);
  assert.deepEqual(reply, { content: 'Done' });
  assert.equal(calls.length, 2);
  const [run, attach] = calls;
  assert.equal(run?.[0], 'midscene-haiku');
  assert.match(run?.[1] ?? '', new RegExp(`read all ${lines} lines of it, .* and all 1 image files it lists`));
  assert.deepEqual(run?.slice(2), ['--model', 'claude-haiku-5-5', '--cwd', join(root, 'work'), '--timeout', '180', '--wait-alive', '--json']);
  assert.ok(!run?.join(' ').includes('base64'));
  assert.deepEqual(attach, ['attach', RUN_ID, '--json', '--timeout', '200']);
  assert.equal(existsSync(root), false);
  // The links went with the directory; the real config stayed.
  assert.ok(lstatSync(join(config, 'machine.yaml')).isFile());
});

test('haiku keeps agent-run from masking fields named like a secret, and refuses a reply it masked', async (t) => {
  fakeHome(t);
  const tools = [{ type: 'function', function: { name: 'click' } }];
  const request = { messages: [{ role: 'user', content: 'projectKey, issueKey and api_key;\nKey monkey keys' }], tools };
  const args = (name: string) => JSON.stringify({ where: { [name]: 'ALFA' } });
  const answer = (value: string) => JSON.stringify({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: value } }] });
  let file = '';
  const { exec } = fakeRun(answer(args('projectKey_')), {}, (_, { cwd }) => {
    file = readFileSync(join(cwd, 'request.json'), 'utf8');
  });
  assert.equal((await haiku(request, signal(), exec)).tool_calls?.[0]?.function.arguments, args('projectKey'));
  assert.equal(JSON.parse(file).messages[0].content, 'projectKey_, issueKey_ and api_key_;\nKey monkey keys');
  const masked = answer(JSON.stringify({ where: { projectKey: '[REDACTED]' } }));
  await assert.rejects(haiku(request, signal(), fakeRun(masked).exec), /masked a value/);
});

test('haiku fails closed on a run that did not finish on Haiku through claude', async (t) => {
  fakeHome(t);
  const request = { messages: [{ role: 'user', content: 'x' }] };
  await assert.rejects(haiku(request, signal(), fakeRun('{"content":"x"}', { state: 'failed' }).exec), /ended failed without a reply/);
  await assert.rejects(haiku(request, signal(), fakeRun('', {}).exec), /ended done without a reply/);
  await assert.rejects(haiku(request, signal(), fakeRun('{"content":"x"}', { model: 'claude-opus-5-5' }).exec), /attach .* output is invalid: model invalid_value/);
  await assert.rejects(haiku(request, signal(), fakeRun('{"content":"x"}', { runner: 'pi' }).exec), /runner invalid_value/);
  await assert.rejects(haiku(request, signal(), fakeRun('{"content":"x"}', { run_id: '11111111-89ab-4cde-8f01-23456789abcd' }).exec), /answered for/);
  const failing: Exec = async (args) => {
    throw new Error(`agent-run ${args[0]} failed (5)`);
  };
  await assert.rejects(haiku(request, signal(), failing), /agent-run midscene-haiku failed \(5\)/);
});

test('haiku appends run_id, model and runner of a real agent-run to MIDSCENE_RUN_DIR/haiku.jsonl, nothing for an injected exec', async (t) => {
  fakeHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = (state: string) => JSON.stringify({ run_id: RUN_ID, runner: 'claude', model: 'claude-haiku-5-5', state, result_text: '{"content":"Done"}' });
  // PATH holds this script only: the default exec can start no real agent-run.
  writeFileSync(join(bin, 'agent-run'), `#!/bin/sh\nif [ "$1" = attach ]; then printf '%s' '${out('done')}'; else printf '%s' '${out('running')}'; fi\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true });
  });
  const request = { messages: [{ role: 'user', content: 'x' }] };
  const log = join(dir, 'haiku.jsonl');
  await haiku(request, signal(), fakeRun('{"content":"Done"}').exec);
  assert.equal(existsSync(log), false);
  assert.deepEqual(await haiku(request, signal()), { content: 'Done' });
  assert.equal(readFileSync(log, 'utf8'), `{"run_id":"${RUN_ID}","model":"claude-haiku-5-5","runner":"claude"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

const page = { screenshot: async () => PNG } as unknown as Page;

test('checkScreen passes only on a consistent ok verdict', async (t) => {
  fakeHome(t);
  let sent = '';
  const { exec } = fakeRun('{"content":"{\\"ok\\":true,\\"reason\\":\\"The thread list shows.\\"}"}', {}, (args, { cwd }) => {
    if (args[0] !== 'attach') sent = readFileSync(join(cwd, 'request.json'), 'utf8');
  });
  await checkScreen(page, 'threads', signal(), exec);
  const request = JSON.parse(sent);
  assert.equal(request.response_format.type, 'json_object');
  assert.match(request.messages[0].content, /Something went wrong/);
  assert.equal(request.messages[1].content[0].text, 'Screen: threads');
  assert.equal(request.messages[1].content[1].type, 'image_file');
});

test('checkScreen throws on a fatal verdict and on any verdict it cannot trust', async (t) => {
  fakeHome(t);
  const verdict = (content: string) => fakeRun(JSON.stringify({ content })).exec;
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":false,"reason":"Something went wrong page."}')), /fatal error on screen: Something went wrong page/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":"true","reason":"fine"}')), /no pass, the verdict is invalid: ok invalid_type/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":true,"reason":""}')), /reason too_small/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":true,"reason":"fine","fatal":true}')), /unrecognized_keys/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('ok')), /under a JSON response_format is not JSON/);
  const toolCall = fakeRun('{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{}"}}]}').exec;
  await assert.rejects(checkScreen(page, 'threads', signal(), toolCall), /calls pass, not a tool of the request/);
});

const LITE = 'sub/glm-5.3-flash';
const OPUS = 'claude-opus-5-5';
const OK = '{"ok":true,"reason":"The thread list shows."}';
const COMPLETION_ID = 'chatcmpl-0123abc';

// LiteLLM as checkScreen sees it: one completion of LITE with `content`; `final` replaces top-level fields, `status` is the HTTP status.
const fakeFetch = (content: string, final: Record<string, unknown> = {}, status = 200) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const message = { role: 'assistant', content, tool_calls: null };
    return new Response(JSON.stringify({ id: COMPLETION_ID, model: LITE, choices: [{ index: 0, message, finish_reason: 'stop' }], ...final }), { status });
  }) as typeof fetch;
  return { fetcher, calls };
};

test('checkScreen asks the selected Claude model, fable included, through agent-run and never LiteLLM', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = 'fable';
  const { exec, calls } = fakeRun(JSON.stringify({ content: OK }), {}, undefined, { runner: 'claude', model: 'fable' });
  const fetched = fakeFetch(OK);
  await checkScreen(page, 'threads', signal(), exec, fetched.fetcher);
  assert.deepEqual(calls[0]?.slice(0, 1), ['midscene-haiku']);
  assert.deepEqual(calls[0]?.slice(2, 4), ['--model', 'fable']);
  assert.equal(fetched.calls.length, 0);
});

test('checkScreen asks a LiteLLM route with one POST to site.litellm/chat/completions, whatever the env names as host', async (t) => {
  fakeHome(t);
  Object.assign(process.env, { MIDSCENE_MODEL_NAME: LITE, MIDSCENE_MODEL_BASE_URL: 'https://elsewhere.example.test/v1' });
  const { exec, calls } = fakeRun('{}');
  const { fetcher, calls: fetched } = fakeFetch(OK);
  await checkScreen(page, 'threads', signal(), exec, fetcher);
  assert.equal(calls.length, 0);
  assert.equal(fetched.length, 1);
  const { url, init } = fetched[0] ?? { url: '', init: {} };
  assert.equal(url, `${site.litellm}/chat/completions`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { authorization: 'Bearer secret-midscene', 'content-type': 'application/json' });
  const body = JSON.parse(String(init.body));
  assert.equal(body.model, LITE);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /Something went wrong/);
  assert.deepEqual(body.messages[1].content[1], { type: 'image_url', image_url: { url: DATA_URL } });
  // LiteLLM may drop the sub/ prefix of the route.
  await checkScreen(page, 'threads', signal(), exec, fakeFetch(OK, { model: 'glm-5.3-flash' }).fetcher);
});

test('checkScreen appends model, runner litellm and the completion id of a real fetch to haiku.jsonl, nothing for an injected one', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const saved = { MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  const realFetch = globalThis.fetch;
  process.env.MIDSCENE_RUN_DIR = dir;
  t.after(() => {
    globalThis.fetch = realFetch;
    restoreEnv(saved);
    rmSync(dir, { recursive: true });
  });
  const log = join(dir, 'haiku.jsonl');
  await checkScreen(page, 'threads', signal(), undefined, fakeFetch(OK).fetcher);
  assert.equal(existsSync(log), false);
  // The global fetch is the stub: the default fetcher reaches no network.
  globalThis.fetch = fakeFetch(OK).fetcher;
  await checkScreen(page, 'threads', signal());
  assert.equal(readFileSync(log, 'utf8'), `{"model":"${LITE}","runner":"litellm","run_id":"${COMPLETION_ID}"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

test('checkScreen fails closed on a LiteLLM answer it cannot trust, quoting neither the key nor the reply', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const fails = async (fetcher: typeof fetch, pattern: RegExp) => {
    const error = await checkScreen(page, 'threads', signal(), undefined, fetcher).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  await fails(fakeFetch('{"ok":false,"reason":"Spinner only."}').fetcher, /fatal error on screen: Spinner only/);
  await fails(fakeFetch('SECRET reply', {}, 500).fetcher, /LiteLLM answered HTTP 500/);
  await fails(fakeFetch(OK, { model: 'sub/gpt-5.6-luna' }).fetcher, /LiteLLM answered for another model/);
  await fails(fakeFetch(OK, { id: 'SECRET id' }).fetcher, /LiteLLM reply is invalid: id invalid_format/);
  await fails(fakeFetch(OK, { choices: [] }).fetcher, /choices too_small/);
  await fails(fakeFetch(OK, { choices: [{ message: { content: OK, tool_calls: [{ id: 'SECRET' }] } }] }).fetcher, /tool_calls too_big/);
  await fails(fakeFetch('SECRET prose').fetcher, /verdict is not JSON/);
  await fails(fakeFetch('{"ok":true,"reason":"fine","fatal":"SECRET"}').fetcher, /unrecognized_keys/);
  await fails((async () => new Response('SECRET <html>')) as typeof fetch, /the LiteLLM reply is not JSON/);
  await fails((async () => {
    throw new TypeError(`fetch failed for ${site.litellm} with secret-midscene`);
  }) as typeof fetch, /the LiteLLM request failed \(TypeError\)/);
  delete process.env.MIDSCENE_MODEL_API_KEY;
  const { fetcher, calls } = fakeFetch(OK);
  await fails(fetcher, /MIDSCENE_MODEL_API_KEY is not set/);
  assert.equal(calls.length, 0);
});

test('checkScreen refuses a model that is neither Claude nor LiteLLM before any screenshot, run or fetch', async (t) => {
  fakeHome(t);
  let shots = 0;
  const counted = { screenshot: async () => (shots++, PNG) } as unknown as Page;
  const { exec, calls } = fakeRun('{}');
  const fetched = fakeFetch(OK);
  for (const model of ['gpt-4', 'gpt-6-astra', '']) {
    process.env.MIDSCENE_MODEL_NAME = model;
    await assert.rejects(checkScreen(counted, 'threads', signal(), exec, fetched.fetcher), /is neither a Claude model nor a LiteLLM route/);
  }
  assert.deepEqual([shots, calls.length, fetched.calls.length], [0, 0, 0]);
});

// A deterministic plan as console/playwright-plan.ts gives it, and the steps readResult reads for its passed run.
const PLAN = {
  title: 'Sign in',
  steps: [
    { phase: 'beforeAll', node: 'app.browser', input: { action: 'route', path: '/sign-in' } },
    { phase: 'case', node: 'app.signIn', input: { attempt: 'valid', password: 'SECRET-password' } },
    { phase: 'case', node: 'app.browser', input: { action: 'text', text: 'SECRET text' } },
    { phase: 'case', node: 'javascript', input: { script: 'SECRET script' } },
  ],
};
type Observed = Parameters<typeof checkExecution>[1];
const OBSERVED: Observed = [
  { name: 'beforeAll app.browser', status: 'passed', durationMs: 410, startedAt: 1, endedAt: 411 } as Observed[number],
  { name: 'app.signIn', status: 'passed', durationMs: 1200 },
  { name: 'app.browser', status: 'passed', durationMs: 90 },
  { name: 'javascript', status: 'passed', durationMs: 0, error: 'SECRET error' } as Observed[number],
];
const EXECUTION_OK = '{"ok":true,"reason":"Four planned steps, four passed in order."}';
const swap = <T>(list: readonly T[], at: number, item: T) => list.map((entry, i) => (i === at ? item : entry));

test('checkExecution sends the plan nodes, actions, statuses and durations only, as text, and returns the model', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal(), fetcher), LITE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${site.litellm}/chat/completions`);
  const body = JSON.parse(String(calls[0]?.init.body));
  assert.equal(body.model, LITE);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /no AI model took part/);
  // The model compares names to the code's expectedName: case without prefix, beforeAll and afterAll with it, 0 ms correct.
  assert.match(body.messages[0].content, /observed name with the expectedName .* exactly/);
  assert.match(body.messages[0].content, /"case" step named by its node alone, without a phase prefix, is correct/);
  assert.match(body.messages[0].content, /0 ms is correct/);
  assert.equal(typeof body.messages[1].content, 'string');
  assert.deepEqual(JSON.parse(body.messages[1].content), {
    planned: [
      { phase: 'beforeAll', node: 'app.browser', expectedName: 'beforeAll app.browser', action: 'route' },
      { phase: 'case', node: 'app.signIn', expectedName: 'app.signIn' },
      { phase: 'case', node: 'app.browser', expectedName: 'app.browser', action: 'text' },
      { phase: 'case', node: 'javascript', expectedName: 'javascript' },
    ],
    observed: [
      { name: 'beforeAll app.browser', status: 'passed', durationMs: 410 },
      { name: 'app.signIn', status: 'passed', durationMs: 1200 },
      { name: 'app.browser', status: 'passed', durationMs: 90 },
      { name: 'javascript', status: 'passed', durationMs: 0 },
    ],
  });
  assert.doesNotMatch(String(calls[0]?.init.body), /SECRET|sign-in|image_url/);
});

test('checkExecution refuses missing, extra, renamed, unpassed or untimed steps and models other than Opus or LiteLLM before any fetch or run', async (t) => {
  fakeHome(t);
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  const run = fakeRun(JSON.stringify({ content: EXECUTION_OK }), {}, undefined, { runner: 'claude', model: OPUS });
  const refuses = async (plan: Parameters<typeof checkExecution>[0], observed: Observed, pattern: RegExp) =>
    assert.rejects(checkExecution(plan, observed, signal(), fetcher, run.exec), pattern);
  for (const model of ['claude-haiku-5-5', 'fable', 'claude-sonnet-5-5', 'gpt-6-astra', '']) {
    process.env.MIDSCENE_MODEL_NAME = model;
    await refuses(PLAN, OBSERVED, /is neither claude-opus-5-5 nor a LiteLLM route/);
  }
  // The step checks run on the Opus route too, before its agent-run.
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  await refuses(PLAN, swap(OBSERVED, 1, { name: 'case app.signIn', status: 'passed', durationMs: 1 }), /step 2 is not the planned app.signIn/);
  assert.equal(run.calls.length, 0);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  await refuses(PLAN, OBSERVED.slice(1), /3 observed steps for 4 planned/);
  await refuses(PLAN, [...OBSERVED, OBSERVED[2]], /5 observed steps for 4 planned/);
  await refuses({ steps: [] }, [], /0 observed steps for 0 planned/);
  await refuses(PLAN, swap(OBSERVED, 0, { name: 'app.browser', status: 'passed', durationMs: 1 }), /step 1 is not the planned beforeAll app.browser/);
  await refuses(PLAN, swap(OBSERVED, 1, { name: 'app.signIn', status: 'skipped', durationMs: 1 }), /step 2 did not pass/);
  await refuses(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'passed' }), /step 3 has no duration/);
  await refuses(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'passed', durationMs: -5 }), /step 3 has no duration/);
  await refuses({ steps: swap(PLAN.steps, 3, { phase: 'case', node: 'SECRET node with spaces', input: { attempt: 'valid', password: 'SECRET-password' } }) }, OBSERVED, /step 4 has no plain phase and node/);
  assert.equal(calls.length, 0);
});

// The same run plus one app.db* step, skipped and timed at 0 ms the way MSQA_VERIFY_DB=false leaves it.
const withDb = (node: string, status = 'skipped') => ({
  plan: { steps: [...PLAN.steps, { phase: 'case', node, input: { cube: 'crm/organizations', match: { name: 'SECRET org' } } }] },
  observed: [...OBSERVED, { name: node, status, durationMs: 0 }],
});
const verifyDb = (t: TestContext, value: string | undefined) => {
  const saved = { MSQA_VERIFY_DB: process.env.MSQA_VERIFY_DB };
  t.after(() => restoreEnv(saved));
  if (value === undefined) delete process.env.MSQA_VERIFY_DB;
  else process.env.MSQA_VERIFY_DB = value;
};

test('checkExecution with MSQA_VERIFY_DB=false accepts a skipped app.db* step of 0 ms and tells the model why', async (t) => {
  fakeHome(t);
  verifyDb(t, 'false');
  process.env.MIDSCENE_MODEL_NAME = LITE;
  for (const node of ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty']) {
    const { fetcher, calls } = fakeFetch(EXECUTION_OK);
    const { plan, observed } = withDb(node);
    assert.equal(await checkExecution(plan, observed, signal(), fetcher), LITE);
    const body = JSON.parse(String(calls[0]?.init.body));
    assert.deepEqual(JSON.parse(body.messages[1].content).observed.at(-1), { name: node, status: 'skipped', durationMs: 0 });
    assert.match(body.messages[0].content, /MSQA_VERIFY_DB=false/);
    assert.match(body.messages[0].content, /skipped on purpose/);
    assert.match(body.messages[0].content, /0 ms/);
    assert.doesNotMatch(String(calls[0]?.init.body), /SECRET/);
  }
});

test('checkExecution refuses a skipped step with the database checks on or on a node other than app.db*, before any fetch', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  for (const value of [undefined, 'true', '0', 'FALSE']) {
    verifyDb(t, value);
    const { plan, observed } = withDb('app.dbRowExists');
    await assert.rejects(checkExecution(plan, observed, signal(), fetcher), /step 5 did not pass/);
  }
  verifyDb(t, 'false');
  await assert.rejects(checkExecution(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'skipped', durationMs: 0 }), signal(), fetcher), /step 3 did not pass/);
  const failed = withDb('app.dbRowExists', 'failed');
  await assert.rejects(checkExecution(failed.plan, failed.observed, signal(), fetcher), /step 5 did not pass/);
  assert.equal(calls.length, 0);
});

test('checkExecution fails closed on a refusal, a loose verdict or another model, quoting neither the key nor the reply', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const fails = async (fetcher: typeof fetch, pattern: RegExp) => {
    const error = await checkExecution(PLAN, OBSERVED, signal(), fetcher).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  await fails(fakeFetch('{"ok":false,"reason":"Step 4 took no time."}').fetcher, /the model refused the run: Step 4 took no time/);
  await fails(fakeFetch(EXECUTION_OK, { model: 'sub/gpt-5.6-luna' }).fetcher, /LiteLLM answered for another model/);
  await fails(fakeFetch('{"ok":true}').fetcher, /no pass, the verdict is invalid: reason invalid_type/);
  await fails(fakeFetch('{"ok":true,"reason":"fine","extra":"SECRET"}').fetcher, /unrecognized_keys/);
  await fails(fakeFetch('SECRET prose').fetcher, /verdict is not JSON/);
  await fails(fakeFetch('SECRET', {}, 500).fetcher, /LiteLLM answered HTTP 500/);
});

test('checkExecution appends model, runner litellm and the completion id of a real fetch to haiku.jsonl', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const saved = { MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  const realFetch = globalThis.fetch;
  process.env.MIDSCENE_RUN_DIR = dir;
  t.after(() => {
    globalThis.fetch = realFetch;
    restoreEnv(saved);
    rmSync(dir, { recursive: true });
  });
  // The global fetch is the stub: the default fetcher reaches no network.
  globalThis.fetch = fakeFetch(EXECUTION_OK).fetcher;
  await checkExecution(PLAN, OBSERVED, signal());
  assert.equal(readFileSync(join(dir, 'haiku.jsonl'), 'utf8'), `{"model":"${LITE}","runner":"litellm","run_id":"${COMPLETION_ID}"}\n`);
});

test('checkExecution asks claude-opus-5-5 through agent-run with the same text request, never LiteLLM, and returns the model', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  let sent = '';
  const { exec, calls } = fakeRun(JSON.stringify({ content: EXECUTION_OK }), {}, (args, { cwd }) => {
    if (args[0] !== 'attach') sent = readFileSync(join(cwd, 'request.json'), 'utf8');
  }, { runner: 'claude', model: OPUS });
  const fetched = fakeFetch(EXECUTION_OK);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal(), fetched.fetcher, exec), OPUS);
  assert.equal(fetched.calls.length, 0);
  assert.equal(calls[0]?.[0], 'midscene-haiku');
  assert.deepEqual(calls[0]?.slice(2, 4), ['--model', OPUS]);
  const request = JSON.parse(sent);
  assert.deepEqual(request.response_format, { type: 'json_object' });
  assert.match(request.messages[0].content, /expectedName/);
  assert.deepEqual(JSON.parse(request.messages[1].content).planned[1], { phase: 'case', node: 'app.signIn', expectedName: 'app.signIn' });
  assert.doesNotMatch(sent, /SECRET|sign-in|image_file/);
});

test('checkExecution fails closed on an Opus run of another runner or model, a refusal or a verdict it cannot trust', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  const fetched = fakeFetch(EXECUTION_OK);
  const opus = { runner: 'claude', model: OPUS };
  const fails = async (exec: Exec, pattern: RegExp) => {
    const error = await checkExecution(PLAN, OBSERVED, signal(), fetched.fetcher, exec).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  const verdict = (content: string | null) => fakeRun(JSON.stringify({ content }), {}, undefined, opus).exec;
  await fails(fakeRun(JSON.stringify({ content: EXECUTION_OK }), {}, undefined, { runner: 'codex', model: OPUS }).exec, /runner invalid_value/);
  await fails(fakeRun(JSON.stringify({ content: EXECUTION_OK }), {}, undefined, { runner: 'claude', model: 'claude-haiku-5-5' }).exec, /model invalid_value/);
  await fails(fakeRun(JSON.stringify({ content: EXECUTION_OK }), { model: 'fable' }, undefined, opus).exec, /attach .* output is invalid: model invalid_value/);
  await fails(fakeRun(JSON.stringify({ content: EXECUTION_OK }), { state: 'failed' }, undefined, opus).exec, /ended failed without a reply/);
  await fails(verdict('{"ok":false,"reason":"Step 4 took no time."}'), /the model refused the run: Step 4 took no time/);
  await fails(verdict('{"ok":true}'), /no pass, the verdict is invalid: reason invalid_type/);
  await fails(verdict('{"ok":true,"reason":"fine","extra":"SECRET"}'), /unrecognized_keys/);
  await fails(verdict('SECRET prose'), /under a JSON response_format is not JSON/);
  await fails(verdict(null), /neither content nor tool_calls/);
  const toolCall = '{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{\\"SECRET\\":1}"}}]}';
  await fails(fakeRun(toolCall, {}, undefined, opus).exec, /calls pass, not a tool of the request/);
  assert.equal(fetched.calls.length, 0);
});

test('checkExecution appends run_id, model and runner claude of a real Opus agent-run to haiku.jsonl, nothing for an injected exec', async (t) => {
  fakeHome(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = (state: string) => JSON.stringify({ run_id: RUN_ID, runner: 'claude', model: OPUS, state, result_text: JSON.stringify({ content: EXECUTION_OK }) });
  // PATH holds this script only: the default exec can start no real agent-run.
  writeFileSync(join(bin, 'agent-run'), `#!/bin/sh\nif [ "$1" = attach ]; then printf '%s' '${out('done')}'; else printf '%s' '${out('running')}'; fi\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true });
  });
  const log = join(dir, 'haiku.jsonl');
  await checkExecution(PLAN, OBSERVED, signal(), fakeFetch(EXECUTION_OK).fetcher, fakeRun(JSON.stringify({ content: EXECUTION_OK }), {}, undefined, { runner: 'claude', model: OPUS }).exec);
  assert.equal(existsSync(log), false);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal()), OPUS);
  assert.equal(readFileSync(log, 'utf8'), `{"run_id":"${RUN_ID}","model":"${OPUS}","runner":"claude"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

test('opusCompletion answers any chat completion on claude-opus-5-5, tool calls of the request included', async (t) => {
  fakeHome(t);
  // The env names another model: opusCompletion asks Opus whatever MIDSCENE_MODEL_NAME says.
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const reply = '{"content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"click","arguments":"{\\"x\\":1}"}}]}';
  const { exec, calls } = fakeRun(reply, {}, undefined, { runner: 'claude', model: OPUS });
  const request = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }], tools: [{ type: 'function', function: { name: 'click' } }] };
  assert.deepEqual(await opusCompletion(request, signal(), exec), {
    content: null,
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"x":1}' } }],
  });
  assert.equal(calls[0]?.[0], 'midscene-haiku');
  assert.deepEqual(calls[0]?.slice(2, 4), ['--model', OPUS]);
  await assert.rejects(opusCompletion(request, signal(), fakeRun(reply).exec), /model invalid_value/);
  await assert.rejects(opusCompletion(request, signal(), fakeRun(reply, {}, undefined, { runner: 'codex', model: OPUS }).exec), /runner invalid_value/);
  await assert.rejects(opusCompletion({ messages: [] }, signal(), exec), /no messages/);
});

const JPEG_URL = `data:image/jpeg;base64,${Buffer.from('fake jpeg bytes').toString('base64')}`;
const REVIEW = '{"content":"{\\"verdict\\":\\"ok\\"}"}';
const ASTRA = { runner: 'codex', model: 'gpt-6-astra' };

test('reviewModel asks fable and claude-opus-5-5 through the haiku agent with the prompt and images in request.json', async (t) => {
  fakeHome(t);
  for (const model of ['fable', 'claude-opus-5-5'] as const) {
    let work = '';
    const { exec, calls } = fakeRun(REVIEW, {}, (args, { cwd, env }) => {
      if (args[0] === 'attach') return;
      work = cwd;
      assert.equal(env.AGENT_RUN_CONFIG_DIR, join(dirname(cwd), 'config'));
      const request = JSON.parse(readFileSync(join(cwd, 'request.json'), 'utf8'));
      assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: 'Review this screen' }, { type: 'image_file', path: join(cwd, 'image-1.jpg') }] }]);
      assert.deepEqual(request.response_format, { type: 'json_object' });
    }, { runner: 'claude', model });
    assert.deepEqual(await reviewModel(model, 'Review this screen', [JPEG_URL], signal(), exec), { text: '{"verdict":"ok"}', traceId: RUN_ID });
    const [run, attach] = calls;
    assert.equal(run?.[0], 'midscene-haiku');
    assert.deepEqual(run?.slice(2), ['--model', model, '--cwd', work, '--timeout', '180', '--wait-alive', '--json']);
    assert.deepEqual(attach, ['attach', RUN_ID, '--json', '--timeout', '200']);
    assert.equal(existsSync(dirname(work)), false);
  }
});

test('reviewModel writes no haiku.jsonl, even from a real agent-run with MIDSCENE_RUN_DIR set', async (t) => {
  fakeHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = (state: string) => JSON.stringify({ run_id: RUN_ID, runner: 'claude', model: 'fable', state, result_text: REVIEW });
  writeFileSync(join(bin, 'agent-run'), `#!/bin/sh\nif [ "$1" = attach ]; then printf '%s' '${out('done')}'; else printf '%s' '${out('running')}'; fi\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true });
  });
  assert.deepEqual(await reviewModel('fable', 'Review', [], signal()), { text: '{"verdict":"ok"}', traceId: RUN_ID });
  assert.equal(existsSync(join(dir, 'haiku.jsonl')), false);
});

test('reviewModel asks gpt-6-astra through the opinion agent of the normal config, text only', async (t) => {
  fakeHome(t);
  let work = '';
  const { exec, calls } = fakeRun('The flow looks right.', {}, (args, { cwd, env }) => {
    if (args[0] === 'attach') return;
    work = cwd;
    assert.equal(statSync(cwd).mode & 0o777, 0o700);
    assert.equal('AGENT_RUN_CONFIG_DIR' in env, false);
    assert.deepEqual(Object.keys(env).filter((name) => /^(MIDSCENE|TARGET)_/.test(name)), []);
  }, ASTRA);
  assert.deepEqual(await reviewModel('gpt-6-astra', 'Review this flow', [], signal(), exec), { text: 'The flow looks right.', traceId: RUN_ID });
  assert.deepEqual(calls, [
    ['opinion', 'Review this flow', '--model', 'gpt-6-astra', '--cwd', work, '--timeout', '180', '--wait-alive', '--json'],
    ['attach', RUN_ID, '--json', '--timeout', '200'],
  ]);
  assert.equal(existsSync(work), false);
});

test('reviewModel refuses images for gpt-6-astra and unknown models before any agent-run', async (t) => {
  fakeHome(t);
  const { exec, calls } = fakeRun(REVIEW, {}, undefined, ASTRA);
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [JPEG_URL], signal(), exec), /reviewModel gpt-6-astra/);
  await assert.rejects(reviewModel('gpt-4', 'Review', [], signal(), exec), /reviewModel gpt-4: unknown model/);
  // A LiteLLM route reviews nothing: no bridge, no fallback.
  await assert.rejects(reviewModel(LITE, 'Review', [], signal(), exec), /unknown model/);
  assert.equal(calls.length, 0);
});

const SONNET = 'claude-sonnet-5-5';
const CODEX = 'gpt-5.6-sol';

test('reviewModel routes the extra configured reviewers: Sonnet through the haiku agent, a Codex model through opinion', async (t) => {
  fakeHome(t);
  const sonnet = fakeRun(REVIEW, {}, undefined, { runner: 'claude', model: SONNET });
  assert.deepEqual(await reviewModel(SONNET, 'Review', [JPEG_URL], signal(), sonnet.exec), { text: '{"verdict":"ok"}', traceId: RUN_ID });
  assert.equal(sonnet.calls[0]?.[0], 'midscene-haiku');
  assert.deepEqual(sonnet.calls[0]?.slice(2, 4), ['--model', SONNET]);
  const codex = fakeRun('The flow looks right.', {}, undefined, { runner: 'codex', model: CODEX });
  assert.deepEqual(await reviewModel(CODEX, 'Review', [], signal(), codex.exec), { text: 'The flow looks right.', traceId: RUN_ID });
  assert.deepEqual(codex.calls[0]?.slice(0, 4), ['opinion', 'Review', '--model', CODEX]);
  await assert.rejects(reviewModel(CODEX, 'Review', [JPEG_URL], signal(), codex.exec), /reads text only/);
  await assert.rejects(reviewModel(SONNET, 'Review', [], signal(), fakeRun(REVIEW, {}, undefined, { runner: 'codex', model: SONNET }).exec), /runner invalid_value/);
  await assert.rejects(reviewModel(CODEX, 'Review', [], signal(), fakeRun('ok', {}, undefined, { runner: 'claude', model: CODEX }).exec), /runner invalid_value/);
  await assert.rejects(reviewModel(CODEX, 'Review', [], signal(), fakeRun('ok', { run_id: 'not-a-uuid' }, undefined, { runner: 'codex', model: CODEX }).exec), /run_id invalid_format/);
});

test('reviewModel fails closed on a run of another runner or model', async (t) => {
  fakeHome(t);
  await assert.rejects(reviewModel('fable', 'Review', [], signal(), fakeRun(REVIEW, {}, undefined, { runner: 'codex', model: 'fable' }).exec), /runner invalid_value/);
  await assert.rejects(reviewModel('fable', 'Review', [], signal(), fakeRun(REVIEW, {}, undefined, { runner: 'claude', model: 'claude-opus-5-5' }).exec), /model invalid_value/);
  await assert.rejects(reviewModel('claude-opus-5-5', 'Review', [], signal(), fakeRun(REVIEW, { model: 'fable' }, undefined, { runner: 'claude', model: 'claude-opus-5-5' }).exec), /attach .* output is invalid: model invalid_value/);
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [], signal(), fakeRun('ok', {}, undefined, { runner: 'claude', model: 'gpt-6-astra' }).exec), /runner invalid_value/);
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [], signal(), fakeRun('ok', { model: 'gpt-5.6-sol' }, undefined, ASTRA).exec), /model invalid_value/);
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [], signal(), fakeRun('', {}, undefined, ASTRA).exec), /reviewModel gpt-6-astra run .* ended done without a reply/);
});

test('reviewModel errors quote neither the prompt nor the reply', async (t) => {
  fakeHome(t);
  const secret = (error: Error) => !/SECRET/.test(error.message);
  const fable = { runner: 'claude', model: 'fable' };
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeRun('{"content":"SECRET reply"}', {}, undefined, fable).exec), secret);
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeRun('SECRET reply', {}, undefined, fable).exec), secret);
  await assert.rejects(reviewModel('gpt-6-astra', 'SECRET prompt', [], signal(), fakeRun('SECRET reply', { state: 'failed' }, undefined, ASTRA).exec), secret);
  const toolCall = '{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{\\"SECRET\\":1}"}}]}';
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeRun(toolCall, {}, undefined, fable).exec), /calls pass, not a tool of the request/);
});
