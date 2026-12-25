// Offline. The calls need the binary that rattle/run gate installs, and bwrap; without the binary they are skipped,
// except under TP2_REQUIRE_BINARY=1, which rattle/run oracle sets.
//   pnpm exec tsx --test console/rattle.test.ts
import assert from 'node:assert/strict';
import child, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as Effect from 'effect/Effect';
import { askPage, askSlow, BINARY, call, ping, readReplies, Request, sandbox, type Frame, type PageQuestion } from './rattle.ts';
import { attempt } from './scheduler.ts';
import { openStore, type Run } from './store.ts';

const dir = mkdtempSync(join(tmpdir(), 'rattle-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'lipsește rattle/bin/tp2_core: rulează rattle/run gate';
const LIMIT = 8 * 1024 * 1024;
const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex');
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('ping repeats the bytes, none and as many as one frame holds', { skip }, () => {
  for (const sent of [Buffer.alloc(0), Buffer.from('ș\n1 0 0:\0'), Buffer.alloc(LIMIT - 9, 'x')]) assert.ok(ping(sent).equals(sent), `${sent.length}`);
});

test('one process answers many frames, in order', { skip }, () => {
  const frames = Array.from({ length: 300 }, (_, i): Frame => ({ op: i % 3 ? 0 : 11, payload: i % 3 ? Buffer.alloc(i, i) : hex('01000000 01') }));
  assert.deepEqual(call(frames), frames.map(({ op, payload }) => (op ? hex('01000000 01') : payload)));
});

test('the program refuses an unknown operation with exit code 2, also without records', { skip }, () => {
  for (const op of [37, 99, 255]) {
    for (const payload of [hex('00000000'), hex('01000000 01')]) assert.throws(() => call([{ op, payload }]), /cod de ieșire 2/, `${op} ${payload.length}`);
  }
  assert.deepEqual(call([{ op: 11, payload: hex('00000000') }]), [hex('00000000')], 'a known one answers no records');
});

test('the program itself tells a clean end, a cut request and a bad frame apart', { skip }, () => {
  const run = (input: string) => {
    const { status, stdout } = spawnSync('/usr/bin/bwrap', sandbox(BINARY), { input: hex(input) });
    return [status, stdout.toString('hex')];
  };
  const ok = '0e000000 0500000000000000 0b 01000000 01';
  const reply = ok.replaceAll(' ', '');
  assert.deepEqual(run(''), [0, '']);
  assert.deepEqual(run(ok), [0, reply]);
  assert.deepEqual(run(`${ok} 0e0000`), [1, reply], 'cut in the length');
  assert.deepEqual(run(`${ok} 0e000000 05`), [1, reply], 'cut in the body');
  assert.deepEqual(run('00000000'), [2, ''], 'an empty body has no operation');
  assert.deepEqual(run('01008000'), [2, ''], '8 MiB and one byte');
  assert.deepEqual(run('0f000000 0500000000000000 0b 01000000 01 00'), [2, ''], 'a byte after the last record');
  assert.deepEqual(run('0e000000 0500000000000000 0b 02000000 01'), [2, ''], 'fewer records than announced');
});

test('a call that takes too long throws', { skip }, () => {
  assert.throws(() => ping(Buffer.alloc(0), { timeout: 1 }), /ETIMEDOUT/);
});

test('a request over 8 MiB never starts the program', () => {
  assert.throws(() => ping(Buffer.alloc(LIMIT - 8), { binary: join(dir, 'none') }), /peste 8 MiB/);
});

test('a missing binary or another digest throws', () => {
  const binary = join(dir, 'missing');
  assert.throws(() => ping(Buffer.alloc(0), { binary }), /ENOENT/);
  copyFileSync('/bin/true', binary);
  for (const wanted of [undefined, '0'.repeat(64), '', 'x']) assert.throws(() => ping(Buffer.alloc(0), { binary, sha256: wanted }), /digestul din manifest/, wanted);
});

test('the digest is read once, and again as soon as the file changes', { skip }, (t) => {
  const binary = join(dir, 'copy');
  copyFileSync(BINARY, binary);
  fs.chmodSync(binary, 0o755);
  const options = { binary, sha256: sha256(binary) };
  let reads = 0;
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof real>) => {
    if (args[0] === binary) reads++;
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 3; i++) ping(Buffer.alloc(0), options);
    assert.equal(reads, 1);
    // The same size and the same modification time: the change still shows.
    const { size, atime, mtime } = statSync(binary);
    writeFileSync(binary, Buffer.alloc(size));
    utimesSync(binary, atime, mtime);
    assert.throws(() => ping(Buffer.alloc(0), options), /digestul din manifest/);
    assert.equal(reads, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a reply that is short, long or for another request throws', () => {
  const frames: Frame[] = [{ op: 11, payload: Buffer.alloc(0) }];
  const good = '0a000000 0000000000000000 0b 07';
  assert.deepEqual(readReplies(hex(good), frames), [hex('07')]);
  for (const reply of ['', '0a0000', good.slice(0, -3), '08000000 0000000000000000', 'ffffffff 0000000000000000 0b 07']) {
    assert.throws(() => readReplies(hex(reply), frames), /răspuns invalid/, reply);
  }
  assert.throws(() => readReplies(hex(`${good} 00`), frames), /octeți în plus/);
  assert.throws(() => readReplies(hex(good), []), /octeți în plus/);
  assert.throws(() => readReplies(hex(good), [...frames, ...frames]), /răspuns invalid/);
  assert.throws(() => readReplies(hex(good.replace(' 00', ' 01')), frames), /alt antet/, 'another number');
  assert.throws(() => readReplies(hex(good.replace('0b', '0c')), frames), /alt antet/, 'another operation');
});

test('a number that does not fit its field is refused, never wrapped', () => {
  const bytes = (write: (to: Request) => void) => {
    const to = new Request();
    write(to);
    return to.done().toString('hex');
  };
  assert.equal(bytes((to) => to.i64(-9223372036854775808n)), '0000000000000080');
  assert.equal(bytes((to) => to.i64(9223372036854775807n)), 'ffffffffffffff7f');
  assert.equal(bytes((to) => to.score(-0)), '0000000000000080', '-0 leaves as it is');
  for (const bad of [9223372036854775808n, -9223372036854775809n, 2 ** 63, 1.5, NaN, '1', null]) assert.throws(() => bytes((to) => to.i64(bad as never)), TypeError);
  for (const bad of [-1, 1.5, 2 ** 53, NaN, '1', null]) assert.throws(() => bytes((to) => to.u64(bad as never)), TypeError);
});

test('a history over 8 MiB gives its counters and any page', { skip }, () => {
  const rows: PageQuestion['rows'] = Array.from({ length: 300_000 }, (_, i) => ({ status: i % 4 ? 'passed' : 'failed', durationMs: i % 5 ? 10 : 60_001, photo: i % 3 === 0, video: false }));
  const input = { evals: false, now: 0, rows };
  assert.throws(() => askPage(input, Infinity), /peste 8 MiB/, 'one record cannot hold it');
  const range = (from: number, step = 1) => Array.from({ length: 50 }, (_, i) => (from + i) * step);
  const counts = { queued: 0, running: 0, passed: 225_000, failed: 75_000, error: 0, interrupted: 0, all: 300_000, active: 0, slow: 60_000, video: 0 };
  assert.deepEqual(askPage(input), { ...counts, total: 300_000, photo: 100_000, pages: 6000, page: 1, places: range(0) });
  assert.deepEqual(askPage({ ...input, page: 9999 }), { ...counts, total: 300_000, photo: 100_000, pages: 6000, page: 6000, places: range(299_950) });
  assert.deepEqual(askPage({ ...input, status: 'failed', page: '800' }), { ...counts, total: 75_000, photo: 25_000, pages: 1500, page: 800, places: range(39_950, 4) });
});

test('the store lists a history over 8 MiB', { skip }, () => {
  const store = openStore(':memory:');
  try {
    // With a filter on reviews each run also sends its reviewers, here 1.6 KB of them.
    const requiredReviewModels = Array.from({ length: 100 }, (_, i) => `reviewer-${i}`.padEnd(12)) as Run['requiredReviewModels'];
    const queuedAt = (i: number) => new Date(Date.UTC(2026, 11, 16) + i * 1000).toISOString();
    for (let i = 0; i < 6000; i++) store.importRun({ id: `r${i}`, casePath: 'cases/a.yaml', title: 'Caz', status: 'passed', queuedAt: queuedAt(i), durationMs: 10, requiredReviewModels });
    const { runs, total, all, counts, page, pages } = store.listRuns({ review: 'none' });
    assert.deepEqual([total, all, counts.passed, page, pages], [6000, 6000, 6000, 1, 120]);
    assert.deepEqual(runs.map(({ id }) => id), Array.from({ length: 50 }, (_, i) => `r${5999 - i}`));
  } finally {
    store.close();
  }
});

test('answers asked for together are still there after many others', { skip }, (t) => {
  const question = (now: number) => ({ run: { casePath: 'cases/a.yaml', status: 'running' as const, startedAt: '2026-12-16T10:00:00.000Z' }, now });
  const fill = (from: number, count: number) => askSlow(Array.from({ length: count }, (_, i) => question(from + i)));
  // The first lot is over what the memory holds, whatever was in it. After the second it is full again, so the next question makes room.
  fill(0, 20_001);
  fill(20_001, 20_000);
  askSlow([question(-1), question(-2)]);
  askSlow([question(-3)]);
  const spawn = t.mock.method(child, 'spawnSync');
  syncBuiltinESMExports();
  try {
    askSlow([question(-1)]);
    askSlow([question(-2)]);
    assert.equal(spawn.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

/** A run whose execute rejects, tried once by the scheduler; its Effect must end within a second. */
const broken = async (run: Partial<Run>, reject: () => void = () => {}) => {
  const store = openStore(':memory:');
  const execute = () => {
    reject();
    return Promise.reject(new Error('stop'));
  };
  const running: Run = { id: 'a', casePath: 'cases/a.yaml', title: 'Caz', status: 'running', queuedAt: '2026-12-16T10:00:00.000Z', ...run };
  try {
    return await Effect.runPromise(attempt(store, running, dir, { targets: [], execute }).pipe(Effect.timeout('1 second')));
  } finally {
    store.close();
  }
};

test('a run that broke ends even when Rattle cannot tell how long it took', { skip }, async () => {
  const digest = process.env.TP2_RATTLE_SHA;
  try {
    await assert.rejects(broken({}, () => { process.env.TP2_RATTLE_SHA = 'x'; }), /digestul din manifest/);
  } finally {
    if (digest === undefined) delete process.env.TP2_RATTLE_SHA;
    else process.env.TP2_RATTLE_SHA = digest;
  }
});

test('a run that broke without a readable start keeps its duration, as null in JSON', { skip }, async () => {
  const run = await broken({ queuedAt: 'soon' });
  assert.ok(Number.isNaN(run.durationMs));
  assert.match(JSON.stringify(run), /"durationMs":null/);
  assert.deepEqual([run.status, run.blocked, run.error], ['error', true, 'stop']);
});
