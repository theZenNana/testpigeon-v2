// The validations queued after a recording, offline: io replaces the console, so nothing is queued and nobody sleeps.
//   node --import tsx --test scripts/record-stages.test.ts
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as Effect from 'effect/Effect';
import { type BatchStatus, MidsceneError } from '../console/mcp-client.ts';
import { io, validate } from './record.ts';

const CASE = 'cases/60-org-rename.yaml';
const original = { ...io };
afterEach(() => Object.assign(io, original));

const status = (fields: Partial<typeof BatchStatus.Type>): typeof BatchStatus.Type => ({
  batchId: 'b', count: 1, counts: { queued: 1, running: 0, passed: 0, failed: 0, error: 0, interrupted: 0 },
  reviews: {}, models: ['sub/gpt-6-astra'], requiredReviewCount: 0, verifyDb: true, done: false,
  stoppedUnverified: false, unverified: 0, blocked: false, pollAfterSeconds: 30, url: 'https://console.test/runs?q=b',
  firstRun: 'r', nextOffset: null, failures: [], ...fields,
});
const passed = status({ counts: { passed: 1 }, done: true, pollAfterSeconds: null });

// Each poll answers with the next status; the last one repeats.
function fake(statuses: (typeof BatchStatus.Type | MidsceneError)[]) {
  const queued: { requestId: string; cases?: readonly string[]; verifyDb?: boolean }[] = [];
  const slept: number[] = [];
  io.startBatch = input => {
    queued.push(input);
    return Effect.succeed({
      batchId: input.requestId, count: 1, model: 'sub/gpt-6-astra', models: ['sub/gpt-6-astra'], requiredReviewCount: 0,
      verifyDb: input.verifyDb ?? true, url: 'https://console.test/runs?q=' + input.requestId, pollAfterSeconds: 30,
    });
  };
  io.batchStatus = () => {
    const next = statuses.length > 1 ? statuses.shift()! : statuses[0];
    return next instanceof MidsceneError ? Effect.fail(next) : Effect.succeed(next);
  };
  io.sleep = seconds => Effect.sync(() => void slept.push(seconds));
  return { queued, slept };
}

test('queues verifyDb=false under a new id only after verifyDb=true passed', async () => {
  const { queued, slept } = fake([status({ counts: { running: 1 }, pollAfterSeconds: 15 }), passed]);
  await Effect.runPromise(validate(CASE));
  assert.deepEqual(queued.map(q => [q.cases, q.verifyDb]), [[[CASE], true], [[CASE], false]]);
  assert.notEqual(queued[0].requestId, queued[1].requestId);
  assert.deepEqual(slept, [30, 15]);
});

test('a failed run stops at once and never queues verifyDb=false', async () => {
  const { queued, slept } = fake([status({ counts: { failed: 1 }, done: false })]);
  await assert.rejects(Effect.runPromise(validate(CASE)), /failed 1.*Nu am pus verifyDb=false/s);
  assert.deepEqual(queued.map(q => q.verifyDb), [true]);
  assert.deepEqual(slept, [30]);
});

test('an interrupted run is refused', async () => {
  const { queued } = fake([status({ counts: { interrupted: 1 }, done: true })]);
  await assert.rejects(Effect.runPromise(validate(CASE)), /interrupted 1/);
  assert.equal(queued.length, 1);
});

test('a finished batch without a passed run with a model is refused', async () => {
  for (const finished of [
    status({ count: 0, counts: {}, done: true }),
    { ...passed, models: [] },
    { ...passed, blocked: true },
    { ...passed, stoppedUnverified: true },
  ]) {
    const { queued } = fake([finished]);
    await assert.rejects(Effect.runPromise(validate(CASE)), /fără o rulare trecută cu model/);
    assert.equal(queued.length, 1);
  }
});

test('an unreadable status ends the wait without queueing verifyDb=false', async () => {
  const { queued } = fake([new MidsceneError({ message: 'Consola Midscene nu răspunde.' })]);
  await assert.rejects(Effect.runPromise(validate(CASE)), /Nu pot citi starea/);
  assert.equal(queued.length, 1);
});

test('gives up after an hour of polls without a result', async () => {
  const { queued, slept } = fake([status({ counts: { queued: 1 } })]);
  await assert.rejects(Effect.runPromise(validate(CASE)), /nu s-a terminat în 60 minute/);
  assert.equal(queued.length, 1);
  assert.equal(slept.reduce((sum, s) => sum + s, 0), 3600);
});

test('a refused first batch queues nothing else and does not wait', async () => {
  const { slept } = fake([passed]);
  io.startBatch = () => Effect.fail(new MidsceneError({ message: 'Consola a refuzat lotul. HTTP 400.' }));
  await assert.rejects(Effect.runPromise(validate(CASE)), /verifyDb=true \(requestId .*\) nu a intrat în coadă: Consola a refuzat/);
  assert.deepEqual(slept, []);
});
