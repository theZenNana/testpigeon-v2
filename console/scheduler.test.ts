// Scheduler: the real store in memory, a fake execute the test settles by hand, manual runs in a temp midscene_run.
// No browser, no model, no child process.
//   pnpm exec tsx --test console/scheduler.test.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { scheduler } from './scheduler.ts';
import { openStore, type Run, type Store } from './store.ts';

const queued = (id: string, minute: number): Run => ({
  id,
  casePath: `cases/${id}.yaml`,
  title: id,
  status: 'queued',
  queuedAt: new Date(Date.UTC(2026, 11, 16, 10, minute)).toISOString(),
});
const passed = (run: Run): Run => ({ ...run, status: 'passed', endedAt: new Date().toISOString(), durationMs: 1 });

const tempDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'console-scheduler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Each run waits until the test settles it; an abort rejects it, the way a stopped child would.
function fakeRunner(targets: string[]) {
  const calls: string[] = [];
  const inFlight = new Map<string, { run: Run; settle: (done: Run | Error) => void }>();
  const execute = (run: Run, _dir: string, signal: AbortSignal) =>
    new Promise<Run>((resolve, reject) => {
      calls.push(run.id);
      const settle = (done: Run | Error) => {
        inFlight.delete(run.id);
        if (done instanceof Error) reject(done);
        else resolve(done);
      };
      inFlight.set(run.id, { run, settle });
      signal.addEventListener('abort', () => settle(new Error('aborted')));
    });
  return { targets, execute, calls, inFlight };
}

const until = async (what: string, check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((wake) => setTimeout(wake, 5));
  assert.ok(check(), `timed out waiting for ${what}`);
};

function start(t: TestContext, store: Store, runner: Parameters<typeof scheduler>[2], root: string) {
  const fiber = Effect.runFork(scheduler(store, '/state', runner, root, 5));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    store.close();
  });
  return fiber;
}

test('two targets run two jobs at once and the third starts on its own when a target frees up', async (t) => {
  const store = openStore(':memory:');
  const runner = fakeRunner(['T1', 'T2']);
  store.enqueue([queued('a', 1), queued('b', 2), queued('c', 3)]);
  start(t, store, runner, tempDir(t));

  await until('a and b in flight', () => runner.inFlight.size === 2);
  assert.deepEqual([...runner.inFlight.keys()].sort(), ['a', 'b']);
  const a = runner.inFlight.get('a')!.run;
  assert.notEqual(a.target, runner.inFlight.get('b')!.run.target);
  await new Promise((wake) => setTimeout(wake, 30));
  assert.equal(store.get('c')?.status, 'queued');

  runner.inFlight.get('a')!.settle(passed(a));
  await until('c in flight', () => runner.inFlight.has('c'));
  assert.equal(store.get('a')?.status, 'passed');
  assert.equal(store.get('c')?.target, a.target);
  runner.inFlight.get('b')!.settle(passed(runner.inFlight.get('b')!.run));
  runner.inFlight.get('c')!.settle(passed(runner.inFlight.get('c')!.run));
  await until('all passed', () => store.list().every((run) => run.status === 'passed'));
  assert.deepEqual(runner.calls, ['a', 'b', 'c']);
  assert.equal(store.mediaMap().size, 3);
});

test('an execute that throws ends its run blocked, without retry, and the other target keeps going', async (t) => {
  const store = openStore(':memory:');
  const runner = fakeRunner(['T1', 'T2']);
  store.enqueue([queued('bad', 1), queued('b', 2), queued('next', 3)]);
  start(t, store, runner, tempDir(t));
  await until('bad and b in flight', () => runner.inFlight.size === 2);
  const bad = runner.inFlight.get('bad')!.run;
  const b = runner.inFlight.get('b')!.run;

  runner.inFlight.get('bad')!.settle(new Error('child crashed, token=abc123'));
  await until('bad recorded', () => store.get('bad')?.status === 'error');
  const recorded = store.get('bad')!;
  assert.equal(recorded.blocked, true);
  assert.equal(recorded.error, 'child crashed, token=[redacted]');
  assert.match(recorded.endedAt ?? '', /Z$/);

  runner.inFlight.get('b')!.settle(passed(b));
  await until('next in flight', () => runner.inFlight.has('next'));
  assert.equal(store.get('next')?.target, b.target);
  runner.inFlight.get('next')!.settle(passed(runner.inFlight.get('next')!.run));
  await until('next passed', () => store.get('next')?.status === 'passed');
  await new Promise((wake) => setTimeout(wake, 30));
  assert.deepEqual(runner.calls, ['bad', 'b', 'next']);
  assert.notEqual(bad.target, b.target);
});

test('stopping the scheduler aborts the run in flight and waits for its cleanup', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  let cleaned = false;
  const execute = (_run: Run, _dir: string, signal: AbortSignal) =>
    new Promise<Run>((_resolve, reject) =>
      signal.addEventListener('abort', () => setTimeout(() => {
        cleaned = true;
        reject(new Error('aborted'));
      }, 30)));
  store.enqueue([queued('a', 1)]);
  const fiber = Effect.runFork(scheduler(store, '/state', { targets: ['T1'], execute }, tempDir(t), 5));
  await until('a claimed', () => store.get('a')?.status === 'running');
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(cleaned, true);
  // Left running for main.ts, whose store.interrupt() marks it on the next start.
  assert.equal(store.get('a')?.status, 'running');
});

// The smallest summary.json v3 that readResult accepts.
const summary = (runId: string) =>
  JSON.stringify({
    schemaVersion: 3,
    runId,
    status: 'success',
    startedAt: '2026-12-16T10:00:00.000Z',
    endedAt: '2026-12-16T10:00:05.000Z',
    durationMs: 5000,
    projects: [{ documents: [], cases: [{ name: runId, sourcePath: 'cases/01-a.yaml', attempts: [{ status: 'success' }] }] }],
  });

test('cancelling a batch aborts its running run through its cleanup, never starts its queue and lets the next batch run', async (t) => {
  const store = openStore(':memory:');
  const runner = fakeRunner(['T1']);
  // A stopped child ends like execute's own abort: interrupted and, once cleaned up, not blocked.
  const execute: typeof runner.execute = (run, dir, signal) =>
    runner.execute(run, dir, signal).catch(() => ({ ...run, status: 'interrupted' as const, endedAt: new Date().toISOString(), error: 'aborted' }));
  store.enqueue([{ ...queued('a', 1), batchId: 'x' }, { ...queued('b', 2), batchId: 'x' }, { ...queued('c', 3), batchId: 'y' }]);
  start(t, store, { targets: runner.targets, execute }, tempDir(t));
  await until('a in flight', () => runner.inFlight.has('a'));

  assert.equal(store.cancel('x'), 2);
  assert.equal(store.cancel('x'), 0, 'a second click finds nothing left to cancel');
  await until('c in flight', () => runner.inFlight.has('c'));
  assert.deepEqual(runner.calls, ['a', 'c']);
  assert.deepEqual(['a', 'b'].map((id) => [store.get(id)?.status, store.get(id)?.error, store.get(id)?.blocked]),
    [['interrupted', 'Anulată din consolă', undefined], ['interrupted', 'Anulată din consolă', undefined]]);
});

test('manual runs are imported at start and when a summary appears, once each, never half-written', async (t) => {
  const root = tempDir(t);
  const write = (runId: string, text: string) => {
    mkdirSync(join(root, 'test-results', runId), { recursive: true });
    writeFileSync(join(root, 'test-results', runId, 'summary.json'), text);
  };
  write('m1', summary('m1'));
  mkdirSync(join(root, 'test-results', 'still-running'));
  const real = openStore(':memory:');
  const imports: string[] = [];
  const store: Store = { ...real, importRun: (run) => (imports.push(run.id), real.importRun(run)) };
  // No targets: nothing runs from the console, the import still happens.
  start(t, store, { targets: [], execute: () => Promise.reject(new Error('unused')) }, root);

  await until('m1 imported', () => real.get('m1')?.status === 'passed');
  await new Promise((wake) => setTimeout(wake, 40));
  assert.deepEqual(imports, ['m1']);

  write('m2', summary('m2').slice(0, 60));
  await new Promise((wake) => setTimeout(wake, 40));
  assert.equal(real.get('m2'), undefined);

  write('m2', summary('m2'));
  await until('m2 imported', () => real.get('m2') !== undefined);
  await new Promise((wake) => setTimeout(wake, 40));
  assert.deepEqual(imports.filter((id) => id === 'm2'), ['m2']);
  assert.deepEqual(real.list().map((run) => run.id).sort(), ['m1', 'm2']);
});

test('startup backfills more than one batch and indexes manual screenshots', async (t) => {
  const store = openStore(':memory:');
  const root = tempDir(t);
  for (let i = 0; i < 41; ++i) store.importRun(passed(queued('run' + i, i)));
  store.importRun({ ...passed(queued('manual', 0)), midsceneId: 'manual' });
  const shots = join(root, 'test-results', 'manual', 'records', 'screenshots');
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(shots, 'a'.repeat(64) + '.png'), 'image');
  start(t, store, fakeRunner([]), root);
  await until('backfill finished', () => store.mediaMap().size === 42);
  assert.equal(store.mediaMap().get('manual')?.screenshotCount, 1);
});
