// opusClient offline: an injected completion in place of Opus, no network, no agent-run; the last test drives a real
// PlaywrightAgent on a local headless Chromium page through the SDK's own chat completion call.
//   MSQA_OFFLINE=1 node --import tsx --test nodes/opus-client.test.ts
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { chromium, type Page } from 'playwright';
import { getAgent } from '../packs/demo/midscene.config.ts';
import { type Message, prepare } from './haiku.ts';
import { OPUS, opusClient } from './opus-client.ts';

type Call = { request: Record<string, unknown>; signal: AbortSignal };
const fake = (reply: Message | ((call: Call) => Promise<Message>)) => {
  const calls: Call[] = [];
  const complete = async (request: Record<string, unknown>, signal: AbortSignal) => {
    calls.push({ request, signal });
    return typeof reply === 'function' ? reply({ request, signal }) : reply;
  };
  return { complete, calls };
};

// The SDK's own OpenAI instance must stay unused: any property read on it throws.
const untouchable = new Proxy({}, { get: () => assert.fail('the SDK OpenAI instance was used') });
const clientOf = async (complete: Parameters<typeof opusClient>[0]) => (await opusClient(complete)(untouchable, {})) as {
  chat: { completions: { create: (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown> } };
};
const MESSAGES = [{ role: 'user', content: 'hi' }];

function restore(saved: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

test('create hands the request without model and stream to the completion, with the SDK signal, and answers one choice on claude-opus-5-5', async () => {
  const { complete, calls } = fake({ content: '<data-json>{"ok":true}</data-json>' });
  const client = await clientOf(complete);
  const signal = new AbortController().signal;
  const body = { model: OPUS, messages: MESSAGES, temperature: 0, response_format: { type: 'json_object' }, stream: false };
  assert.deepEqual(await client.chat.completions.create(body, { signal }), {
    object: 'chat.completion',
    model: OPUS,
    choices: [{ index: 0, message: { role: 'assistant', content: '<data-json>{"ok":true}</data-json>' }, finish_reason: 'stop', logprobs: null }],
  });
  assert.deepEqual(calls[0]?.request, { messages: MESSAGES, temperature: 0, response_format: { type: 'json_object' } });
  assert.equal(calls[0]?.signal, signal);
});

test('create keeps the tool calls of the message and finishes with tool_calls', async () => {
  const tool_calls = [{ id: 'c1', type: 'function' as const, function: { name: 'click', arguments: '{"x":1}' } }];
  const client = await clientOf(fake({ content: null, tool_calls }).complete);
  const completion = (await client.chat.completions.create({ model: OPUS, messages: MESSAGES }, { signal: new AbortController().signal })) as {
    choices: Array<{ message: unknown; finish_reason: string }>;
  };
  assert.deepEqual(completion.choices[0]?.message, { role: 'assistant', content: null, tool_calls });
  assert.equal(completion.choices[0]?.finish_reason, 'tool_calls');
});

test('create refuses another model, a stream and a missing signal before any completion', async () => {
  const { complete, calls } = fake({ content: 'never' });
  const client = await clientOf(complete);
  const signal = new AbortController().signal;
  for (const model of ['claude-haiku-5-5', 'claude-opus-5', undefined])
    await assert.rejects(client.chat.completions.create({ model, messages: MESSAGES }, { signal }), /answers claude-opus-5-5 only/);
  await assert.rejects(client.chat.completions.create({ model: OPUS, messages: MESSAGES, stream: true }, { signal }), /non-stream only/);
  await assert.rejects(client.chat.completions.create({ model: OPUS, messages: MESSAGES }), /needs the request signal/);
  assert.equal(calls.length, 0);
});

test('create honours the signal: aborted before, nothing is asked; aborted during, the answer is dropped', async () => {
  const { complete, calls } = fake({ content: 'late' });
  const client = await clientOf(complete);
  await assert.rejects(client.chat.completions.create({ model: OPUS, messages: MESSAGES }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 0);
  const controller = new AbortController();
  const during = fake(async () => {
    controller.abort();
    return { content: 'late' };
  });
  await assert.rejects((await clientOf(during.complete)).chat.completions.create({ model: OPUS, messages: MESSAGES }, { signal: controller.signal }), {
    name: 'AbortError',
  });
});

test("a real PlaywrightAgent sends its JPEG screenshot through the SDK's chat completion call to the injected completion, which prepare() accepts", async (t) => {
  const names = ['MIDSCENE_MODEL_NAME', 'MIDSCENE_MODEL_FAMILY', 'MIDSCENE_MODEL_BASE_URL', 'MIDSCENE_MODEL_API_KEY', 'MIDSCENE_RUN_DIR'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const dir = await mkdtemp(join(tmpdir(), 'opus-client-'));
  // As console/runner.ts sets a Claude model: an address nothing listens on, a dummy key.
  Object.assign(process.env, {
    MIDSCENE_MODEL_NAME: OPUS,
    MIDSCENE_MODEL_FAMILY: 'glm-v',
    MIDSCENE_MODEL_BASE_URL: 'http://127.0.0.1:0/v1',
    MIDSCENE_MODEL_API_KEY: 'dummy',
    MIDSCENE_RUN_DIR: dir,
  });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    restore(saved);
    await rm(dir, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.setContent('<h1>Invoices</h1>');
  let jpegs = 0;
  const { complete, calls } = fake(async ({ request }) => {
    const work = await mkdtemp(join(dir, 'prepare-'));
    const prepared = await prepare(request, work);
    for (let i = 1; i <= prepared.images; i++) if ((await readFile(join(work, `image-${i}.jpg`))).subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) jpegs++;
    return { content: '<observation>The heading reads Invoices.</observation><data-json>{"title":"Invoices"}</data-json>' };
  });
  const agent = new PlaywrightAgent(page, { createOpenAIClient: opusClient(complete), generateReport: false });
  assert.deepEqual(await agent.aiQuery({ title: 'the text of the main heading, string' }), { title: 'Invoices' });
  assert.equal(calls.length, 1);
  assert.ok(jpegs >= 1, 'prepare() saved the SDK screenshot as a JPEG file');
});

test('the pack getAgent gives the Agent opusClient only on claude-opus-5-5 in the large stage, on a fake page that asks no model', (t) => {
  const saved = { MIDSCENE_MODEL_NAME: process.env.MIDSCENE_MODEL_NAME, MSQA_STAGE: process.env.MSQA_STAGE };
  t.after(() => restore(saved));
  // What the PlaywrightAgent constructor touches on a page.
  const page = { on: () => {}, evaluate: async () => {} } as unknown as Page;
  const cases: Array<[string, string | undefined, boolean]> = [
    [OPUS, 'large', true],
    [OPUS, 'small', false],
    [OPUS, undefined, false],
    ['claude-haiku-5-5', 'large', false],
  ];
  for (const [model, stage, opus] of cases) {
    process.env.MIDSCENE_MODEL_NAME = model;
    if (stage === undefined) delete process.env.MSQA_STAGE;
    else process.env.MSQA_STAGE = stage;
    const agent = getAgent({ context: { page, startedAt: new Date() } });
    assert.equal(typeof agent.opts.createOpenAIClient === 'function', opus, `${model} ${stage}`);
  }
});
