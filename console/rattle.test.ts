// Offline. The calls need the binary that rattle/run gate installs, and bwrap; without the binary they are skipped,
// except under TP2_REQUIRE_BINARY=1, which rattle/run oracle sets.
//   pnpm exec tsx --test console/rattle.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import * as Effect from 'effect/Effect';
import { askCases, askPage, askSlow, BINARY, Reply, Request, type PageQuestion } from './rattle.ts';
import { call, CELL, closeRattle, locate, ping, rattleStatus, readManifest, readReplies, REASON, SANDBOX, STATE, warmRattle, type Frame } from './rattle-transport.ts';
import { attempt } from './scheduler.ts';
import { openStore, type Run, type Store } from './store.ts';

const dir = mkdtempSync(join(tmpdir(), 'rattle-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'the installed binary is missing: run rattle/run gate';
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
  for (const op of [59, 99, 255]) {
    for (const payload of [hex('00000000'), hex('01000000 01')]) assert.throws(() => call([{ op, payload }]), /exit code 2/, `${op} ${payload.length}`);
  }
  assert.deepEqual(call([{ op: 11, payload: hex('00000000') }]), [hex('00000000')], 'a known one answers no records');
});

test('the program itself tells a clean end, a cut request and a bad frame apart', { skip }, (t) => {
  const binary = openSync(BINARY, 'r');
  t.after(() => closeSync(binary));
  const run = (input: string) => {
    const { status, stdout } = spawnSync('/usr/bin/bwrap', SANDBOX, { input: hex(input), stdio: ['pipe', 'pipe', 'ignore', binary] });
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
  // The budget covers the start too, and no Worker starts within a millisecond.
  closeRattle();
  assert.throws(() => ping(Buffer.alloc(0), { timeout: 1 }), /ETIMEDOUT/);
});

test('a start cut short at any moment leaves no process', { skip }, () => {
  // Its own path, so that only the processes of this test are counted.
  const binary = join(dir, 'cut-short');
  copyFileSync(BINARY, binary);
  fs.chmodSync(binary, 0o755);
  const options = { binary, sha256: sha256(binary) };
  const { dev, ino } = statSync(binary);
  const holds = (file: string) => {
    try {
      const it = statSync(file);
      return it.dev === dev && it.ino === ino;
    } catch {
      return false;
    }
  };
  const mine = String(process.pid);
  const left = () => fs.readdirSync('/proc').filter((pid) => /^\d+$/.test(pid) && pid !== mine && (holds(`/proc/${pid}/exe`) || holds(`/proc/${pid}/fd/3`)));
  ping(Buffer.alloc(0), options);
  assert.ok(left().length > 0, 'a running program is found');
  let cut = 0;
  for (let timeout = 2; timeout <= 80; timeout += 2) {
    closeRattle();
    try {
      ping(Buffer.alloc(0), { ...options, timeout });
    } catch (error) {
      assert.match((error as Error).message, /ETIMEDOUT/);
      cut++;
      assert.deepEqual(left(), [], `${timeout} ms`);
    }
  }
  assert.ok(cut > 0);
  closeRattle();
  assert.deepEqual(left(), []);
});

/** Puts back the two variables of the binary. */
const keepEnv = () => {
  const { TP2_RATTLE_BIN, TP2_RATTLE_SHA } = process.env;
  return () => {
    for (const [name, value] of Object.entries({ TP2_RATTLE_BIN, TP2_RATTLE_SHA })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
};
/** The program itself, below the sandbox that waits for it. */
const programPid = () => {
  let pid = rattleStatus().pid!;
  for (;;) {
    const [below] = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ');
    if (!below) return pid;
    pid = Number(below);
  }
};
const isAlive = (pid: number) => {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
};
/** Whether a thread of this process still runs. */
const isThread = (id: number) => existsSync(`/proc/self/task/${id}`);
const until = async (holds: () => boolean) => {
  for (const end = performance.now() + 5000; !holds() && performance.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
  return holds();
};

for (const [name, signal, wanted] of [['crashed', 'SIGKILL', /exit code 137/], ['is stuck', 'SIGSTOP', /ETIMEDOUT/]] as const) {
  test(`a program that ${name} during a transaction rolls it back, and the next call starts another`, { skip }, () => {
    const file = join(dir, `${signal}.sqlite`);
    const db = new DatabaseSync(file);
    const other = new DatabaseSync(file, { timeout: 0 });
    const transaction = (work: () => void) => {
      db.exec('begin immediate');
      try {
        work();
        db.exec('commit');
      } catch (error) {
        db.exec('rollback');
        throw error;
      }
    };
    try {
      db.exec('create table t (id)');
      ping(Buffer.alloc(0));
      const { generation, pid: sandboxPid, thread } = rattleStatus();
      const pids = [sandboxPid!, programPid()];
      assert.ok(pids[0] !== pids[1] && pids.every(isAlive), pids.join(' '));
      const start = performance.now();
      assert.throws(() => transaction(() => {
        db.exec('insert into t values (1)');
        assert.throws(() => other.exec('insert into t values (2)'), /locked/, 'the lock is held');
        // The request is on its way when the program stops, so the call is the one that finds out.
        process.kill(pids[1], 'SIGSTOP');
        if (signal === 'SIGKILL') process.kill(pids[1], signal);
        ping(Buffer.alloc(100));
      }), wanted);
      // One budget, and the program is gone when the call returns: other writers wait 5 s.
      const took = performance.now() - start;
      assert.ok(signal === 'SIGKILL' ? took < 900 : took > 990 && took < 1900, `${took}`);
      assert.deepEqual(pids.filter(isAlive), []);
      assert.equal(isThread(thread!), false, 'its Worker has ended too, before another may start');
      assert.equal(db.prepare('select count(*) as n from t').get()!.n, 0);
      other.exec('insert into t values (3)');
      transaction(() => assert.equal(ping(Buffer.from('a')).toString(), 'a'));
      assert.equal(rattleStatus().generation, generation + 1);
    } finally {
      other.close();
      db.close();
    }
  });
}

test('the store rolls back when the program is stuck, and works on the next call', { skip }, () => {
  const store = openStore(':memory:');
  const run = (id: string): Run => ({ id, casePath: 'cases/a.yaml', title: 'Caz', status: 'queued', queuedAt: '2026-12-16T10:00:00.000Z', target: 't', model: 'claude-opus-5-5' });
  try {
    ping(Buffer.alloc(0));
    process.kill(programPid(), 'SIGSTOP');
    assert.throws(() => store.enqueue([run('stuck')]), /ETIMEDOUT/);
    assert.equal(store.list().length, 0);
    // Not a transaction within a transaction: the first one is over.
    store.enqueue([run('next')]);
    assert.deepEqual(store.list().map(({ id }) => id), ['next']);
  } finally {
    store.close();
  }
});

/** Everything the store does under a lock with an answer from Rattle. */
const decisions = (store: Store): Record<string, () => unknown> => {
  const run: Run = { id: 'a', casePath: 'cases/a.yaml', title: 'Caz', status: 'passed', queuedAt: '2026-12-16T10:00:00.000Z' };
  return {
    archive: () => store.archive('x'),
    archiveIds: () => store.archiveIds(['a']),
    requestReviews: () => store.requestReviews(['a'], []),
    finishReview: () => store.finishReview(1, 'error', 'text'),
    interruptReviews: () => store.interruptReviews(),
    enqueue: () => store.enqueue([]),
    beginRecording: () => store.beginRecording(run),
    claim: () => store.claim('t'),
    finish: () => store.finish(run),
    cancel: () => store.cancel('a'),
    unblock: () => store.unblock('t'),
  };
};
/** What was true at each begin immediate. */
const atLock = <T>(t: TestContext, look: () => T) => {
  const seen: T[] = [];
  const real = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql === 'begin immediate') seen.push(look());
    return real.call(this, sql);
  });
  return seen;
};

test('the program runs before the store takes the write lock', { skip }, async (t) => {
  const store = openStore(':memory:');
  const running = atLock(t, () => rattleStatus().pid !== undefined);
  for (const [name, decide] of Object.entries(decisions(store))) {
    await closeRattle();
    running.length = 0;
    try {
      decide();
    } catch (error) {
      // These two find no such run or review, under the lock.
      assert.match((error as Error).message, /^(review 1: not running|recording a: )/, name);
    }
    assert.deepEqual(running, [true], name);
  }
  store.close();
  const { generation } = rattleStatus();
  warmRattle();
  assert.equal(rattleStatus().generation, generation, 'a running program stays');
});

test('without a program nothing that needs it takes the write lock, and the rest of the store works', (t) => {
  const restoreEnv = keepEnv();
  closeRattle();
  try {
    Object.assign(process.env, { TP2_RATTLE_BIN: join(dir, 'no-program'), TP2_RATTLE_SHA: 'a'.repeat(64) });
    assert.throws(warmRattle, /ENOENT.*no-program/);
    const store = openStore(':memory:');
    const locks = atLock(t, () => true);
    for (const [name, decide] of Object.entries(decisions(store))) assert.throws(decide, /ENOENT.*no-program/, name);
    assert.deepEqual(locks, []);
    store.setGroups(['cases/a.yaml'], { zone: 'z', group: 'g' });
    assert.deepEqual([locks, store.groups().get('cases/a.yaml')], [[true], { zone: 'z', group: 'g' }]);
    store.close();
  } finally {
    restoreEnv();
  }
});

/** The transport and its Worker copied under a rattle/ of their own, with this code after the Worker's, or in place of its bwrap. */
const copyTransport = (name: string, { after = '', bwrap = '/usr/bin/bwrap' } = {}) => {
  const home = join(dir, name);
  mkdirSync(join(home, 'console'), { recursive: true });
  writeFileSync(join(home, 'package.json'), '{"type":"module"}');
  for (const file of ['rattle-transport.ts', 'rattle-worker.ts']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    writeFileSync(join(home, 'console', file), file === 'rattle-worker.ts' ? `${text.replace('/usr/bin/bwrap', bwrap)}\n${after}` : text);
  }
  const url = pathToFileURL(join(home, 'console/rattle-transport.ts'));
  return { home, worker: new URL('rattle-worker.ts', url), load: () => import(url.href) as Promise<typeof import('./rattle-transport.ts')> };
};
/** A Worker without the transport: the test holds the shared memory itself. */
const startWorker = (url: URL, binary: string) => {
  const control = new Int32Array(new SharedArrayBuffer(4 * Object.keys(CELL).length));
  const shared = Buffer.from(new SharedArrayBuffer(REASON + 256));
  const worker = new Worker(url, {
    workerData: { control, shared, generation: 1, binary, sha256: sha256(binary) }, ...(process.features.typescript && { execArgv: [] }),
  });
  const state = () => Atomics.load(control, CELL.state);
  return { control, shared, worker, state, reason: () => shared.toString('utf8', REASON, REASON + Atomics.load(control, CELL.reason)) };
};

for (const [name, hang, ends] of [['loops', 'for (;;);', true], ['is stuck in the system', 'readFileSync(PIPE);', false]] as const) {
  test(`after a Worker that ${name}, no second one starts before the first and its program have ended`, { skip }, async () => {
    const pipe = join(dir, `${ends}.pipe`);
    const isHung = join(dir, `${ends}.hung`);
    assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
    const it = await copyTransport(`hung-${ends}`, { after: `
      import { existsSync, readFileSync } from 'node:fs';
      const PIPE = ${JSON.stringify(pipe)};
      parentPort!.on('message', () => { if (existsSync(${JSON.stringify(isHung)})) ${hang} });` }).load();
    const options = { binary: BINARY, sha256: sha256(BINARY) };
    /** A writer lets the read end, and the thread with it. */
    const release = () => closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
    const restoreEnv = keepEnv();
    Object.assign(process.env, { TP2_RATTLE_BIN: BINARY, TP2_RATTLE_SHA: options.sha256 });
    try {
      it.ping(Buffer.alloc(0), options);
      const { pid, thread } = it.rattleStatus();
      assert.ok(isAlive(pid!) && isThread(thread!));
      writeFileSync(isHung, '');
      assert.throws(() => it.ping(Buffer.alloc(0), { ...options, timeout: 100 }), /ETIMEDOUT/);
      rmSync(isHung);
      if (!ends) {
        assert.ok(isThread(thread!), 'nothing ends a thread that waits in the system');
        assert.throws(() => it.ping(Buffer.alloc(0), options), /generation 1 has not stopped yet/);
        assert.equal(it.rattleStatus().generation, 1);
        release();
      }
      if (ends) assert.deepEqual([isAlive(pid!), isThread(thread!)], [false, false], 'both have ended when the call returns');
      assert.equal(it.ping(Buffer.from('a'), options).toString(), 'a');
      assert.deepEqual([it.rattleStatus().generation, isAlive(pid!), isThread(thread!)], [2, false, false]);
    } finally {
      restoreEnv();
      try {
        release();
      } catch {
        // Nobody reads any more, unless the test failed above.
      }
      await it.closeRattle();
    }
    assert.equal(it.rattleStatus().threads, 0);
  });
}

test('bytes that nobody asked for end the program, and never reach the next request', async () => {
  // It repeats each request, and a moment later sends more.
  const bwrap = join(dir, 'chatty');
  writeFileSync(bwrap, `#!${process.execPath}
process.stdin.on('data', (data) => { process.stdout.write(data); setTimeout(() => process.stdout.write('XXXX'), 200); });
`, { mode: 0o755 });
  const { control, shared, worker, state, reason } = startWorker(copyTransport('chatty-home', { bwrap }).worker, '/bin/true');
  const exited = new Promise((resolve) => { worker.once('exit', resolve); });
  const request = hex('09000000 0100000000000000 00');
  request.copy(shared);
  Atomics.store(control, CELL.size, request.length);
  Atomics.store(control, CELL.state, STATE.busy);
  worker.postMessage('request');
  assert.ok(await until(() => state() !== STATE.busy));
  assert.equal(state(), STATE.reply, reason());
  // The main thread has written the next request, and the Worker has not read it yet.
  shared.fill('n', 0, 64);
  Atomics.store(control, CELL.state, STATE.busy);
  assert.ok(await until(() => state() !== STATE.busy));
  assert.equal(state(), STATE.gone);
  assert.equal(reason(), 'bytes after the reply');
  assert.equal(shared.toString('utf8', 0, 64), 'n'.repeat(64));
  await exited;
});

test('a missing manifest or a bad binary says so, not that the time is over', async () => {
  const { worker: url, load } = copyTransport('no-manifest');
  const restoreEnv = keepEnv();
  try {
    delete process.env.TP2_RATTLE_BIN;
    const it = await load();
    assert.throws(() => it.ping(Buffer.alloc(0)), /ENOENT.*manifest\.sha256/);
  } finally {
    restoreEnv();
  }
  // The Worker needs no manifest, and leaves the reason why it refuses the binary.
  const open = join(dir, 'open-to-all');
  copyFileSync('/bin/true', open);
  fs.chmodSync(open, 0o777);
  const { worker, state, reason } = startWorker(url, open);
  worker.on('error', () => {});
  assert.ok(await until(() => state() === STATE.gone));
  assert.match(reason(), /others than its owner may write/);
});

test('a binary that is a link, a pipe or open to others is refused', () => {
  const good = join(dir, 'plain');
  copyFileSync('/bin/true', good);
  const digest = sha256(good);
  const link = join(dir, 'link');
  symlinkSync(good, link);
  assert.throws(() => ping(Buffer.alloc(0), { binary: link, sha256: digest }), /ELOOP/);
  const pipe = join(dir, 'binary.pipe');
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
  assert.throws(() => ping(Buffer.alloc(0), { binary: pipe, sha256: digest }), /not a regular file/);
  for (const mode of [0o775, 0o757]) {
    fs.chmodSync(good, mode);
    assert.throws(() => ping(Buffer.alloc(0), { binary: good, sha256: digest }), /others than its owner may write/, mode.toString(8));
  }
});

test('a call from inside another is refused, and the outer one still has its answer', { skip }, () => {
  let inner: unknown;
  const frame = { op: 0, get payload() {
    try { ping(Buffer.from('inner')); } catch (error) { inner = error; }
    return Buffer.from('outer');
  } };
  assert.equal(call([frame])[0].toString(), 'outer');
  assert.match((inner as Error).message, /another call is in flight/);
  assert.equal(ping(Buffer.from('later')).toString(), 'later');
});

test('a batch over 64 MiB is refused before anything is sent', { skip }, () => {
  ping(Buffer.alloc(0));
  const { sent } = rattleStatus();
  // The payloads alone are under it; with the 13 bytes before each they are not.
  const payload = Buffer.alloc(LIMIT - 9);
  assert.throws(() => call(Array.from({ length: 8 }, () => ({ op: 0, payload }))), /over 64 MiB/);
  assert.equal(rattleStatus().sent, sent);
});

test('closing leaves no program and no Worker, and the next call starts again', { skip }, async () => {
  ping(Buffer.alloc(0));
  const pids = [rattleStatus().pid!, programPid()];
  assert.ok(pids.every(isAlive));
  await closeRattle();
  assert.deepEqual([pids.filter(isAlive), rattleStatus().threads, rattleStatus().pid], [[], 0, undefined]);
  await closeRattle();
  assert.equal(ping(Buffer.from('a')).toString(), 'a');
});

test('a process that never closes the program ends at once and leaves nothing behind', { skip }, async () => {
  const transport = new URL('./rattle-transport.ts', import.meta.url).href;
  const code = (end: string) => `import('${transport}').then((it) => { it.ping(Buffer.alloc(0)); console.log(it.rattleStatus().pid); ${end} })`;
  for (const end of ['', 'process.exit(0)', "process.kill(process.pid, 'SIGKILL')"]) {
    const { stdout, signal, status } = spawnSync(process.execPath, ['--import', 'tsx', '-e', code(end)], { encoding: 'utf8', timeout: 10_000, cwd: fileURLToPath(new URL('..', import.meta.url)) });
    assert.deepEqual([status, signal], end.includes('SIGKILL') ? [null, 'SIGKILL'] : [0, null], end);
    const pid = Number(stdout);
    assert.ok(pid > 0, stdout);
    assert.ok(await until(() => !isAlive(pid)), `${end} left ${pid}`);
  }
});

test('a request over 8 MiB never starts the program', () => {
  assert.throws(() => ping(Buffer.alloc(LIMIT - 8), { binary: join(dir, 'none') }), /over 8 MiB/);
});

test('a missing binary or another digest throws', () => {
  const binary = join(dir, 'missing');
  assert.throws(() => ping(Buffer.alloc(0), { binary }), /ENOENT/);
  copyFileSync('/bin/true', binary);
  for (const wanted of [undefined, '0'.repeat(64), '', 'x']) assert.throws(() => ping(Buffer.alloc(0), { binary, sha256: wanted }), /the digest in the manifest/, wanted);
});

test('the digest is read once, and again as soon as the file changes', { skip }, (t) => {
  const binary = join(dir, 'copy');
  copyFileSync(BINARY, binary);
  fs.chmodSync(binary, 0o755);
  const options = { binary, sha256: sha256(binary) };
  let reads = 0;
  const real = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof real>) => {
    // A write opens it with a text flag.
    if (args[0] === binary && typeof args[1] === 'number') reads++;
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 3; i++) ping(Buffer.alloc(0), options);
    assert.equal(reads, 1);
    // The same size and the same modification time: the change still shows.
    const { size, atime, mtime } = statSync(binary);
    // The system refuses to write to a program that runs.
    assert.throws(() => writeFileSync(binary, ''), /ETXTBSY/);
    closeRattle();
    writeFileSync(binary, Buffer.alloc(size));
    utimesSync(binary, atime, mtime);
    assert.throws(() => ping(Buffer.alloc(0), options), /the digest in the manifest/);
    assert.equal(reads, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a binary swapped between two calls ends the old program, and runs only with the right digest', { skip }, () => {
  const binary = join(dir, 'swapped');
  const install = (bytes: Buffer) => {
    writeFileSync(`${binary}.next`, bytes, { mode: 0o755 });
    renameSync(`${binary}.next`, binary);
    return sha256(binary);
  };
  const good = readFileSync(BINARY);
  const first = install(good);
  ping(Buffer.alloc(0), { binary, sha256: first });
  const { generation, pid } = rattleStatus();
  // The same program with a byte after its end, so with another digest.
  const second = install(Buffer.concat([good, Buffer.alloc(1)]));
  assert.throws(() => ping(Buffer.alloc(0), { binary, sha256: first }), /the digest in the manifest/, 'the manifest still has the old digest');
  assert.equal(ping(Buffer.from('a'), { binary, sha256: second }).toString(), 'a');
  assert.equal(rattleStatus().generation, generation + 1);
  assert.equal(isAlive(pid!), false);
  assert.throws(() => ping(Buffer.alloc(0), { binary, sha256: first }), /the digest in the manifest/);
});

test('only the manifest names the installed binary, and a link is no manifest', () => {
  const restoreEnv = keepEnv();
  const rattle = join(dir, 'installed');
  const digest = 'a'.repeat(64);
  const manifest = join(rattle, 'core/manifest.sha256');
  const addressed = join(rattle, 'bin', digest, 'tp2_core');
  mkdirSync(join(rattle, 'core'), { recursive: true });
  writeFileSync(manifest, `${digest}  tp2_core\n`);
  try {
    delete process.env.TP2_RATTLE_BIN;
    process.env.TP2_RATTLE_SHA = 'b'.repeat(64);
    assert.deepEqual(locate(rattle), { binary: addressed, sha256: digest }, 'TP2_RATTLE_SHA alone changes nothing');
    process.env.TP2_RATTLE_BIN = '/candidate';
    assert.deepEqual(locate(rattle), { binary: '/candidate', sha256: 'b'.repeat(64) });
    delete process.env.TP2_RATTLE_SHA;
    assert.deepEqual(locate(rattle), { binary: '/candidate', sha256: digest });
    delete process.env.TP2_RATTLE_BIN;
    mkdirSync(join(rattle, 'bin'));
    writeFileSync(join(rattle, 'bin/tp2_core'), '');
    assert.equal(locate(rattle).binary, addressed, 'the copy without a digest in its path is never used');
    renameSync(manifest, `${manifest}.real`);
    symlinkSync(`${manifest}.real`, manifest);
    assert.throws(() => locate(rattle), /ELOOP/);
    rmSync(manifest);
    assert.throws(() => locate(rattle), /ENOENT.*manifest/);
    mkdirSync(manifest);
    assert.throws(() => locate(rattle), /not a regular file/);
    writeFileSync(`${manifest}.bad`, '../../elsewhere  tp2_core\n');
    assert.throws(() => readManifest(`${manifest}.bad`), /the digest in the manifest/);
  } finally {
    restoreEnv();
  }
});

test('a reply that is short, long or for another request throws', () => {
  const frames: Frame[] = [{ op: 11, payload: Buffer.alloc(0) }];
  const good = '0a000000 0000000000000000 0b 07';
  assert.deepEqual(readReplies(hex(good), frames), [hex('07')]);
  for (const reply of ['', '0a0000', good.slice(0, -3), '08000000 0000000000000000', 'ffffffff 0000000000000000 0b 07']) {
    assert.throws(() => readReplies(hex(reply), frames), /invalid reply/, reply);
  }
  assert.throws(() => readReplies(hex(`${good} 00`), frames), /bytes after/);
  assert.throws(() => readReplies(hex(good), []), /bytes after/);
  assert.throws(() => readReplies(hex(good), [...frames, ...frames]), /invalid reply/);
  assert.throws(() => readReplies(hex(good.replace(' 00', ' 01')), frames), /another header/, 'another number');
  assert.throws(() => readReplies(hex(good.replace('0b', '0c')), frames), /another header/, 'another operation');
  assert.throws(() => readReplies(hex(good), frames, 7n), /another header/, 'the reply of an earlier call');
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
  assert.equal(bytes((to) => { to.u8(0); to.u8(255); to.u32(0); to.u32(0xffff_ffff); }), '00ff00000000ffffffff');
  for (const bad of [NaN, 1.9, -1, Infinity, '1', null]) {
    assert.throws(() => bytes((to) => to.u8(bad as never)), TypeError, `u8 ${bad}`);
    assert.throws(() => bytes((to) => to.u32(bad as never)), TypeError, `u32 ${bad}`);
  }
  assert.throws(() => bytes((to) => to.u8(256)), TypeError);
  assert.throws(() => bytes((to) => to.u32(2 ** 32)), TypeError);
});

test('a number in a reply that JavaScript cannot hold is refused, never rounded', () => {
  const u64 = (value: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(value);
    return new Reply(bytes).u64();
  };
  assert.equal(u64(2n ** 53n - 1n), Number.MAX_SAFE_INTEGER);
  for (const bad of [2n ** 53n, 2n ** 64n - 1n]) assert.throws(() => u64(bad), /over 2\^53 - 1/);
  const i64 = (value: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64LE(value);
    return new Reply(bytes).i64();
  };
  for (const good of [0, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) assert.equal(i64(BigInt(good)), good);
  for (const bad of [2n ** 53n, -(2n ** 53n), 2n ** 63n - 1n, -(2n ** 63n)]) assert.throws(() => i64(bad), /over 2\^53 - 1/, `${bad}`);
});

test('a caller cannot change the answer the next one gets', { skip }, () => {
  const question = { path: 'cases/frozen.yaml', hash: 'a'.repeat(64), test: true, models: ['claude-opus-5-5'] };
  const [answer] = askCases([question]);
  const before = structuredClone(answer);
  assert.throws(() => (answer.modes as string[]).push('HACKED'), TypeError);
  assert.throws(() => { answer.looks.large = 'blocked'; }, TypeError);
  assert.throws(() => { answer.busy = true; }, TypeError);
  assert.deepEqual(askCases([question]), [before]);
});

test('a history over 8 MiB gives its counters and any page', { skip }, () => {
  const rows: PageQuestion['rows'] = Array.from({ length: 300_000 }, (_, i) => ({ status: i % 4 ? 'passed' : 'failed', durationMs: i % 5 ? 10 : 60_001, photo: i % 3 === 0, video: false }));
  const input = { evals: false, now: 0, rows };
  assert.throws(() => askPage(input, Infinity), /over 8 MiB/, 'one record cannot hold it');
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

test('answers asked for together are still there after many others', { skip }, () => {
  const question = (now: number) => ({ run: { casePath: 'cases/a.yaml', status: 'running' as const, startedAt: '2026-12-16T10:00:00.000Z' }, now });
  const fill = (from: number, count: number) => askSlow(Array.from({ length: count }, (_, i) => question(from + i)));
  // The first lot is over what the memory holds, whatever was in it. After the second it is full again, so the next question makes room.
  fill(0, 20_001);
  fill(20_001, 20_000);
  askSlow([question(-1), question(-2)]);
  askSlow([question(-3)]);
  const sentFor = (now: number) => {
    const { sent } = rattleStatus();
    askSlow([question(now)]);
    return Number(rattleStatus().sent - sent);
  };
  assert.deepEqual([sentFor(-1), sentFor(-2)], [0, 0]);
  // A used answer outlives any number of full memories; one nobody asked for again does not.
  for (const from of [50_000, 70_000]) {
    fill(from, 20_000);
    assert.equal(sentFor(-1), 0, `${from}`);
  }
  assert.equal(sentFor(-2), 1);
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
  const restoreEnv = keepEnv();
  try {
    await assert.rejects(broken({}, () => { Object.assign(process.env, { TP2_RATTLE_BIN: BINARY, TP2_RATTLE_SHA: 'x' }); }), /the digest in the manifest/);
  } finally {
    restoreEnv();
  }
});

test('a run that broke without a readable start keeps its duration, as null in JSON', { skip }, async () => {
  const run = await broken({ queuedAt: 'soon' });
  assert.ok(Number.isNaN(run.durationMs));
  assert.match(JSON.stringify(run), /"durationMs":null/);
  assert.deepEqual([run.status, run.blocked, run.error], ['error', true, 'stop']);
});
