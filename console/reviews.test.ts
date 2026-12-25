// Reviews: the real store in memory, a fake ask, an empty temp report root. No model, no browser, no child process.
//   pnpm exec tsx --test console/reviews.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { reviewNext } from './reviews.ts';
import { openStore, type ReviewModel, type Run } from './store.ts';

const passed: Run = {
  id: 'a',
  casePath: 'cases/a.yaml',
  title: 'a',
  status: 'passed',
  queuedAt: new Date(Date.UTC(2026, 11, 17, 10)).toISOString(),
  endedAt: new Date(Date.UTC(2026, 11, 17, 10, 1)).toISOString(),
  durationMs: 1,
};

// A store with run a passed and one review of it queued for model, plus an empty report root.
function setup(t: TestContext, model: ReviewModel = 'fable') {
  const dir = mkdtempSync(join(tmpdir(), 'console-reviews-'));
  const store = openStore(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.importRun(passed);
  assert.equal(store.requestReviews(['a'], [model]), 1);
  return { store, roots: [dir] };
}

function fakeAsk(reply: () => Promise<{ text: string; traceId: string }>) {
  const calls: { model: ReviewModel; images: string[] }[] = [];
  const ask = (model: ReviewModel, _prompt: string, images: string[], _signal: AbortSignal) => {
    calls.push({ model, images });
    return reply();
  };
  return { ask, calls };
}

const saved = (store: ReturnType<typeof openStore>) => store.reviews(['a']).get('a') ?? [];

test('a valid answer saves the opinion with its trace id', async (t) => {
  const { store, roots } = setup(t);
  const traceId = randomUUID();
  const { ask, calls } = fakeAsk(async () => ({ text: JSON.stringify({ status: 'confirmed', body: 'The run did what the case asks.' }), traceId }));

  assert.equal(await reviewNext(store, roots, new AbortController().signal, ask), true);

  assert.deepEqual(calls.map((call) => call.model), ['fable']);
  const [review] = saved(store);
  assert.equal(review?.status, 'confirmed');
  assert.equal(review?.body, 'The run did what the case asks.');
  assert.equal(review?.traceId, traceId);
});

test('nothing queued returns false and asks no model', async () => {
  const store = openStore(':memory:');
  const { ask, calls } = fakeAsk(async () => ({ text: '', traceId: randomUUID() }));

  assert.equal(await reviewNext(store, [], new AbortController().signal, ask), false);

  assert.equal(calls.length, 0);
  store.close();
});

test('a model that throws ends the review as error, once, without its message', async (t) => {
  const { store, roots } = setup(t);
  const { ask, calls } = fakeAsk(async () => {
    throw new Error('secret response text from the model');
  });

  assert.equal(await reviewNext(store, roots, new AbortController().signal, ask), true);
  assert.equal(await reviewNext(store, roots, new AbortController().signal, ask), false);

  assert.equal(calls.length, 1);
  const [review] = saved(store);
  assert.equal(review?.status, 'error');
  assert.ok((review?.body ?? '').length <= 1200);
  assert.doesNotMatch(review?.body ?? '', /secret/);
});

test('an answer that is not an opinion ends the review as error and keeps the valid trace id', async (t) => {
  const { store, roots } = setup(t);
  const traceId = randomUUID();
  const { ask } = fakeAsk(async () => ({ text: 'secret prose, not an opinion', traceId }));

  assert.equal(await reviewNext(store, roots, new AbortController().signal, ask), true);

  const [review] = saved(store);
  assert.equal(review?.status, 'error');
  assert.doesNotMatch(review?.body ?? '', /secret/);
  assert.equal(review?.traceId, traceId);
});

test('an error with an invalid trace id saves no trace id', async (t) => {
  const { store, roots } = setup(t, 'gpt-6-astra');
  const { ask } = fakeAsk(async () => ({ text: 'not an opinion', traceId: 'not-a-uuid' }));

  assert.equal(await reviewNext(store, roots, new AbortController().signal, ask), true);

  const [review] = saved(store);
  assert.equal(review?.status, 'error');
  assert.equal(review?.traceId, undefined);
});
