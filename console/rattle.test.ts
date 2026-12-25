// Offline. The calls need the binary that rattle/run gate installs, and bwrap; without the binary they are skipped,
// except under TP2_REQUIRE_BINARY=1, which rattle/run oracle sets.
//   pnpm exec tsx --test console/rattle.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import { bwrapArgs } from '../rattle/sandbox/host-bwrap/args.ts';
import { CodecError, DomainError, InfraError } from '../rattle/transports/sync-worker/index.ts';
import { askCases, askPage, askSlow, BINARY, Reply, Request, type PageQuestion } from './rattle.ts';
import { call, callOp, closeRattle, domainOf, locate, ping, rattleStatus, setTestRoot, verify, warmRattle, type Frame, type Operation } from './rattle-transport.ts';
import { attempt } from './scheduler.ts';
import { openStore, type Run, type Store } from './store.ts';

// The transport itself is judged by rattle/conformance, which rattle/run gate runs. Here is what the console adds to it.
const dir = mkdtempSync(join(tmpdir(), 'rattle-'));
after(() => {
  // The directory of an installed binary has no write bit.
  for (const it of readdirSync(dir, { recursive: true, withFileTypes: true })) if (it.isDirectory()) chmodSync(join(it.parentPath, it.name), 0o755);
  rmSync(dir, { recursive: true, force: true });
});

const REPO = fileURLToPath(new URL('..', import.meta.url));
const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'the installed binary is missing: run rattle/run gate';
const LIMIT = 8 * 1024 * 1024;
const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex');
const failsWith = (kind: typeof InfraError | typeof CodecError | typeof DomainError, code: string) => (error: unknown) => error instanceof kind && error.code === code;

/** Installs a program as the gate does, and names it in the manifest. Only its digest is right: the bytes may be anything. */
const installAt = (root: string, bytes: Uint8Array) => {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const home = join(root, 'bin', digest);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, basename(BINARY)), bytes, { mode: 0o555 });
  chmodSync(home, 0o555);
  mkdirSync(join(root, 'core'), { recursive: true });
  writeFileSync(join(root, 'core/manifest.sha256'), `${digest}  ${basename(BINARY)}\n`);
  return digest;
};
/** Reads the program from this root from now on. Returns what puts the old one back. */
const useRoot = (root: string) => {
  const before = setTestRoot(root);
  return () => {
    setTestRoot(before);
  };
};

test('ping repeats the bytes, none and as many as one frame holds', { skip }, () => {
  for (const sent of [Buffer.alloc(0), Buffer.from('ș\n1 0 0:\0'), Buffer.alloc(LIMIT - 10, 'x')]) assert.ok(ping(sent).equals(sent), `${sent.length}`);
});

test('one process answers many frames, in order', { skip }, () => {
  const frames = Array.from({ length: 300 }, (_, i): Frame => ({ op: i % 3 ? 0 : 11, payload: i % 3 ? Buffer.alloc(i, i) : hex('01000000 01') }));
  assert.deepEqual(call(frames), frames.map(({ op, payload }) => (op ? hex('01000000 01') : payload)));
});

test('the program refuses an operation its domain does not have, also without records', { skip }, () => {
  for (const [domain, op] of [[0, 1], [1, 0], [1, 13], [2, 12], [2, 37], [3, 36], [3, 59], [4, 58], [4, 78], [200, 1], [255, 0]]) {
    for (const payload of [hex('00000000'), hex('01000000 01')]) assert.throws(() => call([{ domain, op, payload }]), failsWith(DomainError, 'REFUSED'), `${domain} ${op} ${payload.length}`);
  }
  assert.deepEqual(call([{ op: 11, payload: hex('00000000') }]), [hex('00000000')], 'a known one answers no records');
  assert.deepEqual(call([{ domain: 1, op: 11, payload: hex('00000000') }]), [hex('00000000')], 'also when its domain is named');
});

test('each operation of the shared numbering has one domain, and any other number none', () => {
  assert.deepEqual([0, 1, 12, 13, 36, 37, 58, 59, 77].map(domainOf), [0, 1, 1, 2, 2, 3, 3, 4, 4]);
  for (const op of [-1, 0.5, 78, 256, NaN]) assert.throws(() => call([{ op, payload: Buffer.alloc(0) }]), failsWith(CodecError, 'RANGE'), `${op}`);
});

test('the program itself tells a clean end, a cut request and a bad frame apart', { skip }, () => {
  const run = (input: string) => {
    // The sandbox reads it to the end, so each run opens its own.
    const binary = openSync(BINARY, 'r');
    const { status, stdout } = spawnSync('/usr/bin/bwrap', bwrapArgs(), { input: hex(input), stdio: ['pipe', 'pipe', 'ignore', binary] });
    closeSync(binary);
    return [status, stdout.toString('hex')];
  };
  const ok = '0f000000 0500000000000000 01 0b 01000000 01';
  const reply = ok.replaceAll(' ', '');
  assert.deepEqual(run(''), [0, '']);
  assert.deepEqual(run(ok), [0, reply]);
  assert.deepEqual(run(`${ok} 0f0000`), [1, reply], 'cut in the length');
  assert.deepEqual(run(`${ok} 0f000000 05`), [1, reply], 'cut in the body');
  assert.deepEqual(run('00000000'), [2, ''], 'an empty body has no operation');
  assert.deepEqual(run('01008000'), [2, ''], '8 MiB and one byte');
  assert.deepEqual(run('10000000 0500000000000000 01 0b 01000000 01 00'), [2, ''], 'a byte after the last record');
  assert.deepEqual(run('0f000000 0500000000000000 01 0b 02000000 01'), [2, ''], 'fewer records than announced');
  assert.deepEqual(run('0f000000 0500000000000000 02 0b 01000000 01'), [2, ''], 'an operation of another domain');
});

test('a call that takes too long throws', { skip }, () => {
  // The budget covers the start too, and no Worker starts within a millisecond.
  closeRattle();
  assert.throws(() => ping(Buffer.alloc(0), { timeout: 1 }), failsWith(InfraError, 'TIMEOUT'));
  assert.equal(ping(Buffer.from('a')).toString(), 'a', 'the next call starts another program');
});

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

for (const [name, signal, wanted] of [['crashed', 'SIGKILL', 'CRASH'], ['is stuck', 'SIGSTOP', 'TIMEOUT']] as const) {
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
      }), failsWith(InfraError, wanted));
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
    assert.throws(() => store.enqueue([run('stuck')]), failsWith(InfraError, 'TIMEOUT'));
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
  const root = join(dir, 'no-program');
  mkdirSync(join(root, 'core'), { recursive: true });
  writeFileSync(join(root, 'core/manifest.sha256'), `${'a'.repeat(64)}  ${basename(BINARY)}\n`);
  const restoreRoot = useRoot(root);
  const isMissing = failsWith(InfraError, 'BINARY_INVALID');
  try {
    assert.throws(warmRattle, isMissing);
    const store = openStore(':memory:');
    const locks = atLock(t, () => true);
    for (const [name, decide] of Object.entries(decisions(store))) assert.throws(decide, isMissing, name);
    assert.deepEqual(locks, []);
    store.setGroups(['cases/a.yaml'], { zone: 'z', group: 'g' });
    assert.deepEqual([locks, store.groups().get('cases/a.yaml')], [[true], { zone: 'z', group: 'g' }]);
    store.close();
  } finally {
    restoreRoot();
  }
});

test('a call from inside another is refused, and the outer one still has its answer', { skip }, () => {
  let innerCall: unknown;
  const frame: Frame = {
    op: 0,
    get payload() {
      try { ping(Buffer.from('inner')); } catch (error) { innerCall = error; }
      return Buffer.from('outer');
    },
  };
  assert.equal(call([frame])[0].toString(), 'outer');
  assert.ok(failsWith(InfraError, 'REENTRANCY')(innerCall), `${innerCall}`);

  let inner: unknown;
  const outer: Operation<string, string> = {
    domain: 0, op: 0, kind: 'n2', cacheable: false,
    request: {
      write: (to: { raw: (bytes: Uint8Array) => void }, value) => {
        try { ping(Buffer.from('inner')); } catch (error) { inner = error; }
        to.raw(Buffer.from(value as string));
      },
      read: () => '',
    },
    reply: { write: () => {}, read: (from: { raw: (count: number) => Uint8Array }) => Buffer.from(from.raw(5)).toString() },
  };
  assert.equal(callOp(outer, 'outer'), 'outer');
  assert.ok(failsWith(InfraError, 'REENTRANCY')(inner), `${inner}`);
  assert.equal(ping(Buffer.from('later')).toString(), 'later');
});

test('after closeRattle(), cached console rules refuse when the binary is missing', { skip }, async () => {
  const { sha256 } = locate();
  const q = { run: { casePath: 'cases/a.yaml', status: 'running' as const, startedAt: '2026-12-16T10:00:00.000Z' }, now: Date.parse('2026-12-16T10:00:01.000Z') };
  assert.deepEqual(askSlow([q]), [false]);
  await closeRattle();
  const emptyRoot = join(dir, 'cache-no-bin');
  mkdirSync(join(emptyRoot, 'core'), { recursive: true });
  writeFileSync(join(emptyRoot, 'core/manifest.sha256'), `${sha256}  ${basename(BINARY)}\n`);
  const restore = useRoot(emptyRoot);
  try {
    assert.throws(() => askSlow([q]), failsWith(InfraError, 'BINARY_INVALID'));
  } finally {
    restore();
  }
});

test('an operation that gen-wire wrote goes through its own codec, and only a pure one is remembered', { skip }, async () => {
  const home = join(dir, 'generated');
  mkdirSync(home);
  writeFileSync(join(home, 'package.json'), '{"type":"module"}');
  writeFileSync(join(home, 'schema.json'), JSON.stringify({
    crate: 'all_wire',
    types: [{ name: 'All', struct: [
      { name: 'small', type: 'u8' }, { name: 'yes', type: 'bool' }, { name: 'count', type: 'u32' }, { name: 'id', type: 'u64' }, { name: 'when', type: 'i64' },
      { name: 'huge', type: 'i128' }, { name: 'grade', type: 'score' }, { name: 'text', type: 'bytes', max_bytes: 100 }, { name: 'maybe', type: 'Option<u32>' },
      { name: 'list', type: 'Vec<u64>', max_items: 3 },
    ] }],
    operations: ['n1', 'n2'].map((kind, at) => ({ name: `ask_${kind}`, domain: 9, op: at + 1, kind, request: { type: 'All' }, reply: { type: 'All' } })),
  }));
  execFileSync(process.execPath, [join(REPO, 'rattle/tools/gen-wire.ts'), join(home, 'schema.json')], { stdio: 'pipe' });
  type All = Record<string, unknown>;
  const { operations } = await import(pathToFileURL(join(home, 'ts/codec.ts')).href) as { operations: Record<'ask_n1' | 'ask_n2', Operation<All, All>> };
  // No program has domain 9, and ping repeats any bytes, so the reply is the request as the codec wrote it.
  const pure = { ...operations.ask_n1, domain: 0, op: 0 };
  const step = { ...operations.ask_n2, domain: 0, op: 0 };
  const value: All = {
    small: 255, yes: true, count: 4294967295, id: 2n ** 64n - 1n, when: -(2n ** 63n), huge: -(2n ** 127n), grade: -0.1,
    text: Uint8Array.from([0, 1, 2, 3, 4, 255, 254]), maybe: null, list: [1n, 2n, 3n],
  };
  assert.deepEqual([pure.kind, pure.cacheable, step.kind, step.cacheable], ['n1', true, 'n2', false]);
  assert.deepEqual({ ...callOp(pure, value) }, value);
  assert.deepEqual({ ...callOp(step, value) }, value);
  assert.throws(() => callOp(pure, { ...value, small: 256 }), /small: out of range for u8/);
  assert.throws(() => callOp(operations.ask_n1, value), failsWith(DomainError, 'REFUSED'), 'the operation names the domain itself');
  assert.equal(rattleStatus().pid, undefined, 'that ended the program');
  assert.deepEqual({ ...callOp(pure, value) }, value);
  assert.equal(rattleStatus().pid, undefined, 'the answer was remembered');
  callOp(step, value);
  assert.ok(rattleStatus().pid, 'a step is always asked');
});

test('a batch over 64 MiB is refused before anything is sent', { skip }, () => {
  ping(Buffer.alloc(0));
  const { sent } = rattleStatus();
  // The payloads alone are under it; with the 14 bytes before each they are not.
  const payload = Buffer.alloc(LIMIT - 10);
  assert.throws(() => call(Array.from({ length: 8 }, () => ({ op: 0, payload }))), /over 64 MiB/);
  assert.throws(() => call([{ op: 0, payload: Buffer.alloc(1) }, { op: 0, payload: Buffer.alloc(LIMIT - 9) }]), failsWith(CodecError, 'FRAME_LIMIT'));
  assert.equal(rattleStatus().sent, sent);
});

test('closing leaves no program and no Worker, and the next call starts again', { skip }, async () => {
  ping(Buffer.alloc(0));
  const { pid, thread } = rattleStatus();
  const pids = [pid!, programPid()];
  assert.ok(pids.every(isAlive) && isThread(thread!));
  await closeRattle();
  assert.deepEqual([pids.filter(isAlive), isThread(thread!), rattleStatus().pid], [[], false, undefined]);
  await closeRattle();
  assert.equal(ping(Buffer.from('a')).toString(), 'a');
});

test('a process that never closes the program ends at once and leaves nothing behind', { skip }, async () => {
  const transport = new URL('./rattle-transport.ts', import.meta.url).href;
  const code = (end: string) => `import('${transport}').then((it) => { it.ping(Buffer.alloc(0)); console.log(it.rattleStatus().pid); ${end} })`;
  for (const end of ['', 'process.exit(0)', "process.kill(process.pid, 'SIGKILL')"]) {
    const { stdout, signal, status } = spawnSync(process.execPath, ['--import', 'tsx', '-e', code(end)], { encoding: 'utf8', timeout: 10_000, cwd: REPO });
    assert.deepEqual([status, signal], end.includes('SIGKILL') ? [null, 'SIGKILL'] : [0, null], end);
    const pid = Number(stdout);
    assert.ok(pid > 0, stdout);
    assert.ok(await until(() => !isAlive(pid)), `${end} left ${pid}`);
  }
});

test('a binary replaced between two calls ends the old program, and runs only with the digest in the manifest', { skip }, () => {
  const root = join(dir, 'replaced');
  const good = readFileSync(BINARY);
  installAt(root, good);
  const restoreRoot = useRoot(root);
  try {
    ping(Buffer.alloc(0));
    const { generation, pid } = rattleStatus();
    // The same program with a byte after its end, so with another digest.
    const sha256 = installAt(root, Buffer.concat([good, Buffer.alloc(1)]));
    assert.equal(ping(Buffer.from('a')).toString(), 'a');
    assert.deepEqual([rattleStatus().generation, isAlive(pid!)], [generation + 1, false]);
    const { binary } = locate();
    assert.deepEqual(verify(), { binary, sha256 });
    // Other bytes under the same name: the program that runs is still the one that was checked, and no new one starts.
    chmodSync(join(root, 'bin', sha256), 0o755);
    rmSync(binary);
    writeFileSync(binary, 'other', { mode: 0o555 });
    chmodSync(join(root, 'bin', sha256), 0o555);
    assert.equal(ping(Buffer.from('b')).toString(), 'b');
    closeRattle();
    for (const start of [warmRattle, verify, () => ping(Buffer.alloc(0))]) assert.throws(start, failsWith(InfraError, 'DIGEST_MISMATCH'));
  } finally {
    restoreRoot();
  }
});

test('environment variables never name another root, and without a manifest nothing is asked', () => {
  const root = join(dir, 'named');
  const sha256 = installAt(root, Buffer.from('candidate'));
  const candidate = { binary: join(root, 'bin', sha256, basename(BINARY)), sha256 };
  const isInstalled = () => locate().binary.startsWith(join(REPO, 'rattle/bin/'));
  const prevEnv = { UNICORN_ORACLE_ROOT: process.env.UNICORN_ORACLE_ROOT, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, MSQA_OFFLINE: process.env.MSQA_OFFLINE };
  const restoreRoot = setTestRoot(undefined);
  try {
    process.env.UNICORN_ORACLE_ROOT = root;
    for (const [ctx, off] of [[undefined, undefined], ['', undefined], ['child', undefined], [undefined, '1'], ['child', '1']] as const) {
      if (ctx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = ctx;
      if (off === undefined) delete process.env.MSQA_OFFLINE;
      else process.env.MSQA_OFFLINE = off;
      assert.ok(isInstalled(), `env must never switch root (NODE_TEST_CONTEXT=${String(ctx)}, MSQA_OFFLINE=${String(off)})`);
    }
    setTestRoot(root);
    assert.deepEqual(locate(), candidate);
    rmSync(join(root, 'core/manifest.sha256'));
    for (const ask of [locate, warmRattle, () => ping(Buffer.alloc(0)), () => askSlow([])]) assert.throws(ask, failsWith(InfraError, 'MANIFEST_INVALID'));
  } finally {
    setTestRoot(restoreRoot);
    for (const [name, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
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
  let restoreRoot = () => {};
  try {
    await assert.rejects(broken({}, () => { restoreRoot = useRoot(join(dir, 'nothing-here')); }), /MANIFEST_INVALID/);
  } finally {
    restoreRoot();
  }
});

test('a run that broke without a readable start keeps its duration, as null in JSON', { skip }, async () => {
  const run = await broken({ queuedAt: 'soon' });
  assert.ok(Number.isNaN(run.durationMs));
  assert.match(JSON.stringify(run), /"durationMs":null/);
  assert.deepEqual([run.status, run.blocked, run.error], ['error', true, 'stop']);
});
