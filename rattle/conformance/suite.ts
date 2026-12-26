// The contract of a transport, once for all of them. An adapter only says how to create a transport and how to reach it.
// Every test here runs for each adapter, and for each way to start the program that the fixture gives.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_FRAME_BYTES, maxPayload, type HeaderMode, type RequestWriter } from '../transports/shared/codec.ts';
import { CodecError, DomainError, InfraError, type InfraCode } from '../transports/shared/errors.ts';
import type { CallOptions, ExecMode, Op, TransportOptions, TransportStatus } from '../transports/shared/types.ts';

export interface HungTransport {
  call<I, O>(op: Op<I, O>, input: I, options?: CallOptions): Promise<O>;
  close(): Promise<void>;
  status(): TransportStatus;
}
export interface TransportUnderTest extends HungTransport {
  /** The transport's own call, from inside a decoder: its answer, a promise of it, or a throw. */
  nested<I, O>(op: Op<I, O>, input: I): O | Promise<O>;
  /** Later replies claim a generation this far from their own. */
  forgeGeneration(offset: number): void;
}
export interface TransportAdapter {
  readonly name: string;
  /** Where this adapter is, for a test that needs another process. */
  readonly url: string;
  /** What a call from inside another one does. */
  readonly nested: 'refused' | 'queued';
  create(options: TransportOptions): TransportUnderTest;
  /** For a transport with a helper thread: that thread hangs after it passed on a request that ends in 'HANG'. */
  createHung?(options: TransportOptions): HungTransport;
}

export interface Fixture {
  readonly execMode: ExecMode;
  /** The program, built to answer this version and to read this header. */
  readonly program: (version?: string, header?: HeaderMode) => Buffer;
  /** A scratch directory. The caller removes it. */
  readonly dir: string;
}

const NAME = 'mock_core';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const text = (value: string) => Buffer.from(value, 'latin1');
const nothing = () => {};
const raw = (op: number, cacheable: boolean): Op<Uint8Array, string> => ({
  domain: 0, op, cacheable,
  encode: (writer, input) => { writer.bytes('payload', input); },
  decode: (reader) => Buffer.from(reader.bytes('payload')).toString('latin1'),
});

const ECHO = raw(0, false);
const ECHO_CACHED = raw(0, true);
const SLOW: Op<number, number> = { domain: 0, op: 1, cacheable: false, encode: (writer, ms) => { writer.u32('ms', ms); }, decode: (reader) => reader.u32('ms') };
/** Slow for the program, and its last bytes hang the helper thread of createHung. */
const SLOW_HANG: Op<void, void> = {
  domain: 0, op: 1, cacheable: false,
  encode: (writer) => { writer.u32('ms', 2000).u32('hang', text('HANG').readUInt32LE(0)); },
  decode: nothing,
};
const CRASH: Op<void, void> = { domain: 0, op: 2, cacheable: false, encode: nothing, decode: nothing };
const COUNT: Op<string, bigint> = {
  domain: 0, op: 3, cacheable: false,
  encode: (writer, key) => { writer.bytes('key', text(key)); },
  decode: (reader) => reader.u64('count'),
};
/** Its answer shows whether the program was asked: a cached one stays the same. */
const COUNT_CACHED: Op<string, bigint> = { ...COUNT, cacheable: true };
const VERSION: Op<void, string> = {
  domain: 0, op: 4, cacheable: true, encode: nothing,
  decode: (reader) => String.fromCharCode(...Array.from({ length: 8 }, () => reader.u8('version'))),
};
const VERSION_ASKED: Op<void, string> = { ...VERSION, cacheable: false };
const PROBE: Op<void, readonly number[]> = {
  domain: 0, op: 12, cacheable: false, encode: nothing,
  decode: (reader) => [reader.u8('env'), reader.u8('etc'), reader.u8('self')],
};

const infra = (...codes: InfraCode[]) => (error: unknown) => {
  assert.ok(error instanceof InfraError, String(error));
  assert.ok(codes.includes(error.code), `${error.code} is not ${codes.join(' or ')}: ${error.message}`);
  return true;
};
const codec = (...codes: CodecError['code'][]) => (error: unknown) => {
  assert.ok(error instanceof CodecError, String(error));
  assert.ok(codes.includes(error.code), `${error.code} is not ${codes.join(' or ')}: ${error.message}`);
  return true;
};

const read = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};
const numbersIn = (line: string) => line.split(' ').filter(Boolean).map(Number);
const treeOf = (pid: number): number[] => [pid, ...numbersIn(read(`/proc/${pid}/task/${pid}/children`)).flatMap(treeOf)];
/** Zombies of a Worker that hung. Only its own thread could collect them, and it was ended. */
const uncollected = new Set<number>();
/** Every other process started by any thread of this one, zombies included. */
const descendants = () => readdirSync('/proc/self/task')
  .flatMap((task) => numbersIn(read(`/proc/self/task/${task}/children`))).flatMap(treeOf).filter((pid) => !uncollected.has(pid));
const isRunning = (pid: number) => /^State:\s+[^ZX\s]/m.test(read(`/proc/${pid}/status`));
const isThread = (id: number) => existsSync(`/proc/self/task/${id}`);
const until = async (holds: () => boolean, ms = 5000) => {
  for (const end = performance.now() + ms; !holds() && performance.now() < end;) await sleep(5);
  return holds();
};

const homeOf = (root: string, digest: string) => join(root, 'bin', digest);
const writeManifest = (root: string, line: string) => {
  mkdirSync(join(root, 'core'), { recursive: true });
  const next = join(root, 'core/next');
  writeFileSync(next, line);
  renameSync(next, join(root, 'core/manifest.sha256'));
};
/** Runs work while the directory of a binary may be written. */
const unlocked = (home: string, work: () => void) => {
  chmodSync(home, 0o755);
  work();
  chmodSync(home, 0o555);
};
/** Puts bytes under the name of a digest, which need not be theirs. */
const place = (root: string, digest: string, bytes: Uint8Array) => {
  const home = homeOf(root, digest);
  mkdirSync(home, { recursive: true });
  unlocked(home, () => {
    const next = join(home, 'next');
    rmSync(next, { force: true });
    writeFileSync(next, bytes);
    chmodSync(next, 0o555);
    renameSync(next, join(home, NAME));
  });
};
const install = (root: string, bytes: Uint8Array) => {
  const digest = sha256(bytes);
  place(root, digest, bytes);
  writeManifest(root, `${digest}  ${NAME}\n`);
  return digest;
};
/** An installed binary has no write bits, so its directory gets them back first. */
export const remove = (dir: string) => {
  for (const it of readdirSync(dir, { recursive: true, withFileTypes: true })) if (it.isDirectory()) chmodSync(join(it.parentPath, it.name), 0o755);
  rmSync(dir, { recursive: true, force: true });
};

export function conformance(adapter: TransportAdapter, { execMode, program, dir }: Fixture): void {
  interface Bench {
    readonly it: TransportUnderTest;
    readonly root: string;
    readonly digest: string;
    /** Calls the program and returns all its processes. */
    readonly pids: () => Promise<number[]>;
  }
  const optionsFor = (root: string): TransportOptions => ({
    root, binaryName: NAME, timeoutMs: 5000, teardownMs: 3000, execMode,
    ...(execMode === 'direct-fixture' && { testOnlyAllowDirectFixture: true }),
  });
  /** Runs work on a new transport and a new installation. Whatever it does, close() must leave no process and no thread. */
  const bench = (work: (bench: Bench) => Promise<void>, options: Partial<TransportOptions> = {}, bytes = program()) => async () => {
    const root = mkdtempSync(join(dir, 'root-'));
    const digest = install(root, bytes);
    const it = adapter.create({ ...optionsFor(root), ...options });
    const seen = new Set<number>();
    const pids = async () => {
      await it.call(ECHO, text(''));
      const all = treeOf(it.status().pid!);
      all.forEach((pid) => seen.add(pid));
      return all;
    };
    let thread: number | undefined;
    try {
      await work({ it, root, digest, pids });
      thread = it.status().thread;
    } finally {
      await it.close();
    }
    assert.equal(it.status().pid, undefined);
    assert.deepEqual(descendants(), [], 'close() leaves no process, not even a zombie');
    assert.deepEqual([...seen].filter(isRunning), []);
    if (thread !== undefined) assert.equal(isThread(thread), false, 'close() leaves no Worker');
  };
  /** The next call works, on a program that is `by` starts later. */
  const recovers = async (it: TransportUnderTest, generation: number, by = 1) => {
    assert.equal(await it.call(ECHO, text('again')), 'again');
    assert.equal(it.status().generation, generation + by);
  };

  describe(`${adapter.name}, ${execMode}`, () => {
    test('one program answers many calls', bench(async ({ it }) => {
      const warnings: string[] = [];
      const onWarning = ({ name }: Error) => { if (name === 'MaxListenersExceededWarning') warnings.push(name); };
      process.on('warning', onWarning);
      assert.equal(it.status().generation, 0, 'nothing starts before the first call');
      for (let index = 0; index < 50; index++) assert.equal(await it.call(ECHO, text(`n${index}`)), `n${index}`);
      assert.equal(it.status().generation, 1);
      assert.equal(await it.call(COUNT, ''), 51n);
      assert.deepEqual(warnings, [], 'no listener is left behind by a call');
      process.off('warning', onWarning);
    }));

    test('legacy-13 frames work, and have no place for a domain', bench(async ({ it }) => {
      assert.equal(await it.call(ECHO, text('old')), 'old');
      await assert.rejects(it.call({ ...ECHO, domain: 1 }, text('')), codec('RANGE'));
    }, { header: 'legacy-13' }, program('VERSION1', 'legacy-13')));

    describe('the binary', () => {
      test('a file swapped after the start changes nothing, and never starts', bench(async ({ it, root, digest }) => {
        assert.equal(await it.call(VERSION_ASKED, undefined), 'VERSION1');
        place(root, digest, program('EVILEVIL'));
        assert.equal(await it.call(VERSION_ASKED, undefined), 'VERSION1', 'the running program is the one that was checked');
        await assert.rejects(it.call(CRASH, undefined), infra('CRASH'));
        await assert.rejects(it.call(VERSION_ASKED, undefined), infra('DIGEST_MISMATCH'));
        place(root, digest, program());
        assert.equal(await it.call(VERSION_ASKED, undefined), 'VERSION1');
      }));

      test('a file swapped again and again while programs start never runs', bench(async ({ it, root, digest }) => {
        const home = homeOf(root, digest);
        for (const [name, version] of [['good', 'VERSION1'], ['evil', 'EVILEVIL']] as const) {
          writeFileSync(join(root, name), program(version));
          chmodSync(join(root, name), 0o555);
        }
        const loop = `while :; do for it in evil good; do chmod 755 bin/*; cp $it next; mv -f next ${home}/${NAME}; chmod 555 bin/*; sleep 0.002; done; done`;
        const swapper = spawn('/bin/sh', ['-c', loop], { cwd: root, stdio: 'ignore', detached: true });
        const answers = new Set<string>();
        try {
          for (let index = 0; index < 25; index++) {
            try {
              answers.add(await it.call(VERSION_ASKED, undefined));
              await assert.rejects(it.call(CRASH, undefined), infra('CRASH'));
            } catch (error) {
              infra('DIGEST_MISMATCH', 'WRITABLE_BINARY', 'TOCTOU', 'BINARY_INVALID')(error);
            }
          }
        } finally {
          process.kill(-swapper.pid!, 'SIGKILL');
          await once(swapper, 'close');
        }
        assert.ok(!answers.has('EVILEVIL'), [...answers].join(' '));
        place(root, digest, program());
        assert.equal(await it.call(VERSION_ASKED, undefined), 'VERSION1');
      }));

      const refusals: Record<string, [InfraCode, (path: string, home: string, root: string) => void]> = {
        'a write bit': ['WRITABLE_BINARY', (path) => chmodSync(path, 0o755)],
        'a write bit for others only': ['WRITABLE_BINARY', (path) => chmodSync(path, 0o557)],
        'a directory with a write bit': ['WRITABLE_BINARY', (_path, home) => chmodSync(home, 0o755)],
        'a symlink': ['SYMLINK_BINARY', (path, home, root) => unlocked(home, () => {
          renameSync(path, join(root, 'real'));
          symlinkSync(join(root, 'real'), path);
        })],
        'a symlink for its directory': ['SYMLINK_BINARY', (_path, home, root) => {
          chmodSync(home, 0o755);
          renameSync(home, join(root, 'real'));
          chmodSync(join(root, 'real'), 0o555);
          symlinkSync(join(root, 'real'), home);
        }],
        'a directory in its place': ['BINARY_INVALID', (path, home) => unlocked(home, () => {
          rmSync(path);
          mkdirSync(path, { mode: 0o555 });
        })],
        'no file': ['BINARY_INVALID', (path, home) => unlocked(home, () => rmSync(path))],
      };
      for (const [name, [code, spoil]] of Object.entries(refusals)) {
        test(`${name} is refused`, bench(async ({ it, root, digest }) => {
          const home = homeOf(root, digest);
          spoil(join(home, NAME), home, root);
          await assert.rejects(it.call(ECHO, text('')), infra(code));
          assert.equal(it.status().pid, undefined, 'nothing runs');
        }));
      }
    });

    describe('the manifest', () => {
      const manifests: Record<string, [InfraCode, (path: string, root: string, digest: string) => void]> = {
        missing: ['MANIFEST_INVALID', (path) => rmSync(path)],
        empty: ['MANIFEST_INVALID', (_path, root) => writeManifest(root, '')],
        'for another name': ['MANIFEST_INVALID', (_path, root, digest) => writeManifest(root, `${digest}  other\n`)],
        'with two lines': ['MANIFEST_INVALID', (_path, root, digest) => writeManifest(root, `${digest}  ${NAME}\n`.repeat(2))],
        'a symlink': ['SYMLINK_MANIFEST', (path, root) => {
          renameSync(path, join(root, 'real'));
          symlinkSync(join(root, 'real'), path);
        }],
        'with a digest nobody installed': ['BINARY_INVALID', (_path, root) => writeManifest(root, `${'0'.repeat(64)}  ${NAME}\n`)],
        'with the digest of another file': ['DIGEST_MISMATCH', (_path, root) => {
          const wrong = 'a'.repeat(64);
          place(root, wrong, program());
          writeManifest(root, `${wrong}  ${NAME}\n`);
        }],
      };
      for (const [name, [code, spoil]] of Object.entries(manifests)) {
        test(`${name}: refused, also while a program runs`, bench(async ({ it, root, digest }) => {
          const path = join(root, 'core/manifest.sha256');
          await it.call(ECHO, text(''));
          spoil(path, root, digest);
          await assert.rejects(it.call(ECHO, text('')), infra(code));
          rmSync(path, { force: true });
          writeManifest(root, `${digest}  ${NAME}\n`);
          assert.equal(await it.call(ECHO, text('back')), 'back');
        }));
      }

      test('a new digest between two calls ends the old program and drops its answers', bench(async ({ it, root, pids }) => {
        assert.equal(await it.call(VERSION, undefined), 'VERSION1');
        const old = await pids();
        const { generation } = it.status();
        install(root, program('VERSION2'));
        assert.equal(await it.call(VERSION, undefined), 'VERSION2', 'the answer of the old binary is not reused');
        assert.equal(it.status().generation, generation + 1);
        assert.deepEqual(old.filter(isRunning), []);
      }));

      test('no environment variable can name a binary, a digest or a mode', () => {
        const base = new URL('..', import.meta.url).pathname;
        const sources = ['transports', 'sandbox']
          .flatMap((it) => readdirSync(join(base, it), { recursive: true, encoding: 'utf8' }).map((file) => join(base, it, file)))
          .filter((file) => file.endsWith('.ts'));
        assert.ok(sources.length > 5);
        assert.deepEqual(sources.filter((file) => /process\s*(\.|\[)\s*['"]?env|\benv\b.*node:process/.test(readFileSync(file, 'utf8'))), []);
        assert.throws(() => adapter.create({ root: '/', binaryName: NAME, execMode: 'direct-fixture' }), infra('CONFIG'));
      });
    });

    describe('frames', () => {
      // bytes() writes a u32 length first.
      const most = maxPayload('v2-14') - 4;

      test('the largest frame works, one more byte is refused before anything starts', bench(async ({ it }) => {
        assert.equal(most + 4 + 10, MAX_FRAME_BYTES);
        await assert.rejects(it.call(ECHO, Buffer.alloc(most + 1)), codec('FRAME_LIMIT'));
        assert.equal(it.status().generation, 0);
        const large = Buffer.alloc(most, 'ab');
        assert.ok((await it.call(ECHO, large)) === large.toString('latin1'));
        assert.equal(it.status().generation, 1);
      }));

      test('a batch over the limit is refused, in a request and in a reply', bench(async ({ it }) => {
        const list: Op<number[], number[]> = {
          domain: 0, op: 0, cacheable: false,
          encode: (writer, items) => { writer.list('items', items, (inner, item) => inner.u8('item', item)); },
          decode: (reader) => reader.list('items', (inner) => inner.u8('item')),
        };
        assert.deepEqual(await it.call(list, [1, 2, 3]), [1, 2, 3]);
        await assert.rejects(it.call(list, [1, 2, 3, 4]), codec('BATCH_LIMIT'));
        await assert.rejects(it.call({ ...list, encode: (writer) => { writer.u32('items', 4).u32('four', 0); } }, []), codec('BATCH_LIMIT'));
      }, { maxBatchItems: 3 }));

      test('a buffer changed after the call does not change the request', bench(async ({ it }) => {
        const input = Buffer.alloc(100_000, 'a');
        const first = it.call(ECHO, input);
        input.fill('b');
        const second = it.call(ECHO, input);
        input.fill('c');
        assert.equal(await first, 'a'.repeat(100_000));
        assert.equal(await second, 'b'.repeat(100_000));
      }));

      const wrong: [string, number, InfraCode][] = [
        ['for another request', 5, 'PROTOCOL'],
        ['for another operation', 6, 'PROTOCOL'],
        ['over 8 MiB', 7, 'FRAME_LIMIT'],
        ['too short for a header', 8, 'PROTOCOL'],
        ['cut short', 9, 'CRASH'],
        ['with bytes after it', 10, 'PROTOCOL'],
      ];
      for (const [name, op, code] of wrong) {
        test(`a reply ${name} throws, is not kept, and ends the program`, bench(async ({ it, pids }) => {
          const old = await pids();
          const { generation } = it.status();
          await assert.rejects(it.call(raw(op, true), text('x')), infra(code));
          assert.deepEqual(old.filter(isRunning), [], 'the program is gone when the call throws');
          await assert.rejects(it.call(raw(op, true), text('x')), infra(code));
          await recovers(it, generation, 2);
        }));
      }

      test('bytes nobody asked for end the program and never reach the next request', bench(async ({ it, pids }) => {
        await pids();
        const { generation } = it.status();
        assert.equal(await it.call(raw(13, false), text('x')), 'x');
        assert.ok(await until(() => it.status().pid === undefined));
        await recovers(it, generation);
      }));
    });

    describe('values', () => {
      const strange = [NaN, Infinity, -Infinity, 1.9, 'true', '1', '', null, undefined, true, {}, [1]];
      const smalls = { u8: 0xff, u32: 0xffff_ffff } as const;
      const bigs = {
        u64: [0n, 2n ** 64n - 1n], score: [0n, 2n ** 64n - 1n], i64: [-(2n ** 63n), 2n ** 63n - 1n], i128: [-(2n ** 127n), 2n ** 127n - 1n],
      } as const;
      type Write = (writer: RequestWriter) => unknown;
      const bad: [string, Write][] = [
        ...(['u8', 'u32'] as const).flatMap((kind) => [...strange, 1n, -1, smalls[kind] + 1].map((value): [string, Write] =>
          [`${kind} ${String(value)}`, (writer) => writer[kind]('field', value as number)])),
        ...(['u64', 'score', 'i64', 'i128'] as const).flatMap((kind) => [...strange, 1, bigs[kind][0] - 1n, bigs[kind][1] + 1n].map((value): [string, Write] =>
          [`${kind} ${String(value)}`, (writer) => writer[kind]('field', value as bigint)])),
        ...[0, 1, 'true', null, undefined, NaN].map((value): [string, Write] => [`bool ${String(value)}`, (writer) => writer.bool('field', value as unknown as boolean)]),
        ...['abc', [1], null, undefined, new ArrayBuffer(2)].map((value): [string, Write] =>
          [`bytes ${String(value)}`, (writer) => writer.bytes('field', value as unknown as Uint8Array)]),
        ['a string as a list', (writer) => writer.list('field', 'abc' as unknown as string[], () => {})],
        ['a hole in a list', (writer) => writer.list('field', new Array<number>(2), (inner, item) => inner.u8('item', item))],
      ];

      test('a value that does not fit throws before anything starts', bench(async ({ it }) => {
        assert.ok(bad.length > 90);
        for (const [name, write] of bad) {
          const failure = await it.call({ ...ECHO_CACHED, encode: (writer) => { write(writer); } }, text('')).then(() => undefined, (error: unknown) => error);
          assert.ok(failure instanceof CodecError && ['TYPE', 'RANGE'].includes(failure.code), `${name}: ${String(failure)}`);
        }
        assert.equal(it.status().generation, 0);
      }));

      test('the ends of every range come back as they were', bench(async ({ it }) => {
        const all: Op<void, unknown[]> = {
          domain: 0, op: 0, cacheable: false,
          encode: (writer) => {
            writer.u8('a', 0).u8('b', 0xff).u32('c', 0xffff_ffff).bool('d', true).bool('e', false)
              .i64('f', bigs.i64[0]).i64('g', bigs.i64[1]).i128('h', bigs.i128[0]).i128('i', bigs.i128[1]).i128('j', -1n)
              .u64('k', bigs.u64[1]).score('l', 0x3fe0_0000_0000_0001n).u64('m', 2n ** 53n - 1n);
          },
          decode: (reader) => [
            reader.u8('a'), reader.u8('b'), reader.u32('c'), reader.bool('d'), reader.bool('e'),
            reader.i64('f'), reader.i64('g'), reader.i128('h'), reader.i128('i'), reader.i128('j'),
            reader.u64('k'), reader.score('l'), reader.u64SafeNumber('m'),
          ],
        };
        assert.deepEqual(await it.call(all, undefined), [
          0, 0xff, 0xffff_ffff, true, false, ...bigs.i64, ...bigs.i128, -1n, bigs.u64[1], 0x3fe0_0000_0000_0001n, Number.MAX_SAFE_INTEGER,
        ]);
      }));

      test('a reply that does not fit its decoder throws, and the program stays', bench(async ({ it }) => {
        const refused = (code: CodecError['code'], write: Write, decode: Op<void, unknown>['decode']) =>
          assert.rejects(it.call({ domain: 0, op: 0, cacheable: true, encode: (writer) => { write(writer); }, decode }, undefined), codec(code));
        await refused('RANGE', (writer) => writer.u64('n', 2n ** 53n), (reader) => reader.u64SafeNumber('n'));
        await refused('RANGE', (writer) => writer.u8('n', 2), (reader) => reader.bool('n'));
        await refused('TRUNCATED', (writer) => writer.u8('n', 2), (reader) => reader.u32('n'));
        await refused('TRUNCATED', (writer) => writer.u32('n', 9), (reader) => reader.bytes('n'));
        await refused('TRAILING', (writer) => writer.u32('n', 9), (reader) => reader.u8('n'));
        assert.equal(it.status().generation, 1);
      }));
    });

    describe('the cache', () => {
      test('an invalid request is refused even after a valid one like it', bench(async ({ it }) => {
        const count: Op<{ n: number }, bigint> = { ...COUNT_CACHED, encode: (writer, { n }) => { writer.u8('n', n); } };
        const first = await it.call(count, { n: 1 });
        assert.equal(await it.call(count, { n: 1 }), first);
        for (const n of ['1', true, 1.1, 1n, null, 257]) await assert.rejects(it.call(count, { n: n as number }), codec('TYPE', 'RANGE'));
      }));

      test('an answer that was refused is not kept', bench(async ({ it }) => {
        let isBroken = true;
        const op: Op<string, bigint> = {
          ...COUNT_CACHED,
          decode: (reader) => {
            const value = reader.u64('count');
            if (isBroken) throw new CodecError('RANGE', 'count', 'refused by the test');
            return value;
          },
        };
        await assert.rejects(it.call(op, 'k'), codec('RANGE'));
        isBroken = false;
        assert.equal(await it.call(op, 'k'), 2n, 'the program is asked again');
        assert.equal(await it.call(op, 'k'), 2n);
      }));

      test('nobody can change the answer another caller gets', bench(async ({ it }) => {
        interface Answer { modes: string[]; looks: { large: string }; bytes: Uint8Array }
        const op: Op<string, Answer> = {
          domain: 0, op: 0, cacheable: true,
          encode: (writer, key) => { writer.bytes('key', text(key)); },
          decode: (reader) => ({ modes: ['a', 'b'], looks: { large: 'open' }, bytes: reader.bytes('key') }),
        };
        const wanted = { modes: ['a', 'b'], looks: { large: 'open' }, bytes: Uint8Array.from(text('key')) };
        for (let index = 0; index < 3; index++) {
          const answer = await it.call(op, 'key');
          assert.deepEqual(answer, wanted, `read ${index}`);
          assert.throws(() => answer.modes.push('HACKED'), TypeError);
          assert.throws(() => { answer.looks.large = 'blocked'; }, TypeError);
          assert.throws(() => { answer.bytes = new Uint8Array(); }, TypeError);
          answer.bytes.fill(0);
        }
      }));

      test('an answer that cannot be frozen is refused', bench(async ({ it }) => {
        for (const value of [new Map(), new Date(0), () => 1, { inner: new Set() }]) {
          const op: Op<string, unknown> = { ...COUNT_CACHED, decode: (reader) => (reader.u64('count'), value) };
          await assert.rejects(it.call(op, 'k'), codec('TYPE'));
        }
      }));

      test('two decoders of the same bytes have their own answers', bench(async ({ it }) => {
        const words: Op<string, string> = { ...COUNT_CACHED, decode: (reader) => `count ${reader.u64('count')}` };
        assert.equal(await it.call(COUNT_CACHED, 'k'), 1n);
        assert.equal(await it.call(words, 'k'), 'count 2');
        assert.equal(await it.call(COUNT_CACHED, 'k'), 1n);
      }));

      test('a full cache keeps what is in use', bench(async ({ it }) => {
        const hot = await it.call(COUNT_CACHED, 'hot');
        for (let index = 0; index < 60; index++) {
          await it.call(COUNT_CACHED, `cold ${index}`);
          assert.equal(await it.call(COUNT_CACHED, 'hot'), hot, `after ${index}`);
        }
        assert.ok((await it.call(COUNT_CACHED, 'cold 0')) > 60n, 'what is not in use goes');
      }, { cacheEntries: 5 }));

      test('answers asked for just before the cache fills are still there', bench(async ({ it }) => {
        for (let index = 0; index < 85; index++) await it.call(COUNT_CACHED, `filler ${index}`);
        const answers = new Map<string, bigint>();
        for (let index = 0; index < 50; index++) answers.set(`batch ${index}`, await it.call(COUNT_CACHED, `batch ${index}`));
        const before = await it.call(COUNT, '');
        for (const [key, answer] of answers) assert.equal(await it.call(COUNT_CACHED, key), answer);
        assert.equal(await it.call(COUNT, ''), before + 1n, 'the program was not asked once');
      }, { cacheEntries: 100 }));

      test('a cache with a small budget of bytes still answers', bench(async ({ it }) => {
        const long = 'x'.repeat(5000);
        assert.equal(await it.call(COUNT_CACHED, long), 1n);
        assert.equal(await it.call(COUNT_CACHED, long), 2n, 'too long to keep');
        assert.equal(await it.call(COUNT_CACHED, 'x'), 3n);
        assert.equal(await it.call(COUNT_CACHED, 'x'), 3n);
      }, { cacheBytes: 1000 }));

      test('a stateful operation is asked every time, and every operation must say which it is', bench(async ({ it }) => {
        assert.equal(await it.call(COUNT, 'k'), 1n);
        assert.equal(await it.call(COUNT, 'k'), 2n);
        await assert.rejects(it.call({ ...COUNT, cacheable: undefined as unknown as boolean }, 'k'), codec('TYPE'));
      }));

      test('an n2 operation marked cacheable is refused before anything starts, and one that is not is asked every time', bench(async ({ it }) => {
        for (const cacheable of [true, undefined as unknown as boolean]) {
          await assert.rejects(it.call({ ...COUNT, kind: 'n2', cacheable }, 'k'), codec('TYPE'));
        }
        await assert.rejects(it.call({ ...COUNT, kind: 'N2' as 'n2' }, 'k'), codec('TYPE'));
        assert.equal(it.status().generation, 0, 'no program was started for a refused operation');
        const step: Op<string, bigint> = { ...COUNT, kind: 'n2', cacheable: false };
        // The program counts its requests: 1, 2, 3 means the refused calls never reached it and no answer was served twice.
        for (const fresh of [1n, 2n, 3n]) assert.equal(await it.call(step, 'k'), fresh);
        // A cached answer of the same request, under n1, does not leak into the n2 operation.
        const kept: Op<string, bigint> = { ...COUNT_CACHED, kind: 'n1' };
        assert.equal(await it.call(kept, 'k'), 4n);
        assert.equal(await it.call(kept, 'k'), 4n);
        assert.equal(await it.call(step, 'k'), 5n);
      }));
    });

    describe('failures', () => {
      test('a crash throws once, is not retried, and the next call starts another program', bench(async ({ it, pids }) => {
        const old = await pids();
        const { generation } = it.status();
        await assert.rejects(it.call(CRASH, undefined), infra('CRASH'));
        assert.equal(it.status().generation, generation, 'nothing was sent again');
        assert.deepEqual(old.filter(isRunning), []);
        await recovers(it, generation);
      }));

      // Where the input ends decides the exit code of the program: 1 inside a frame, 0 between two frames. No call is answered.
      const cut: Op<number[], void> = {
        domain: 0, op: 14, cacheable: true, decode: nothing,
        encode: (writer, rest) => { for (const byte of rest) writer.u8('rest', byte); },
      };
      const cuts: [string, number[], number][] = [
        ['inside a header', [10, 0], 1],
        ['after a header', [10, 0, 0, 0], 1],
        ['inside a body', [10, 0, 0, 0, 1, 0, 0], 1],
        ['between two frames', [], 0],
      ];
      for (const [name, rest, status] of cuts) {
        test(`input that ends ${name}: exit code ${status}, seen at once, and the next call starts another program`, bench(async ({ it, pids }) => {
          const old = await pids();
          const { generation } = it.status();
          const start = performance.now();
          await assert.rejects(it.call(cut, rest), (error: unknown) => {
            infra('CRASH')(error);
            // Match the structured prefix produced by InfraError + process.ts, never stderr text after ". ".
            assert.match((error as InfraError).message, new RegExp(`^Rattle CRASH: exit code ${status}(?: in the middle of a reply)?(?:\\. |$)`));
            return true;
          });
          assert.ok(performance.now() - start < 2000, 'the end is seen at once, not at the timeout');
          assert.equal(it.status().generation, generation, 'nothing was sent again');
          assert.deepEqual(old.filter(isRunning), []);
          await recovers(it, generation);
        }));
      }

      test('SIGKILL from outside while a call runs', bench(async ({ it, pids }) => {
        const old = await pids();
        const { generation } = it.status();
        const killer = spawn('/bin/sh', ['-c', `sleep 0.2; kill -9 ${old.at(-1)}`], { stdio: 'ignore' });
        const start = performance.now();
        const [answer] = await Promise.allSettled([it.call(SLOW, 3000), once(killer, 'close')]);
        assert.ok(answer.status === 'rejected' && infra('CRASH')(answer.reason));
        assert.ok(performance.now() - start < 2000, 'the crash is seen at once, not at the timeout');
        assert.deepEqual(old.filter(isRunning), []);
        await recovers(it, generation);
      }));

      test('a program killed while nobody calls is replaced before the next call', bench(async ({ it, pids }) => {
        const old = await pids();
        const { generation } = it.status();
        process.kill(old.at(-1)!, 'SIGKILL');
        assert.ok(await until(() => it.status().pid === undefined));
        await recovers(it, generation);
      }));

      for (const [name, isStopped] of [['is slow', false], ['is stopped', true]] as const) {
        test(`a program that ${name} times out, is killed, and its late reply reaches nobody`, bench(async ({ it, pids }) => {
          const old = await pids();
          const { generation } = it.status();
          if (isStopped) process.kill(old.at(-1)!, 'SIGSTOP');
          const start = performance.now();
          await assert.rejects(it.call(SLOW, 600, { timeoutMs: 300 }), infra('TIMEOUT'));
          const took = performance.now() - start;
          assert.ok(took >= 290 && took < 1500, `${took} ms`);
          assert.deepEqual(old.filter(isRunning), []);
          await recovers(it, generation);
          await sleep(400);
          await recovers(it, generation);
        }));
      }

      test('work that needs more than half of the budget is done, in one attempt', bench(async ({ it, pids }) => {
        await pids();
        assert.equal(await it.call(SLOW, 550, { timeoutMs: 1000 }), 550);
        assert.equal(await it.call(COUNT, ''), 3n, 'one request, not two');
        assert.equal(it.status().generation, 1);
      }));

      test('a start cut short at any moment leaves no process', bench(async ({ it }) => {
        let cut = 0;
        for (let timeoutMs = 1; timeoutMs <= 120; timeoutMs += 7) {
          try {
            await it.call(ECHO, text(''), { timeoutMs });
            await assert.rejects(it.call(CRASH, undefined), infra('CRASH'));
          } catch (error) {
            infra('TIMEOUT')(error);
            cut++;
          }
          assert.deepEqual(descendants(), [], `${timeoutMs} ms`);
        }
        assert.ok(cut > 0);
      }));

      test('a reply from another generation is refused', bench(async ({ it, pids }) => {
        await pids();
        const { generation } = it.status();
        it.forgeGeneration(-1);
        await assert.rejects(it.call(ECHO_CACHED, text('x')), infra('GENERATION_MISMATCH'));
        it.forgeGeneration(0);
        await recovers(it, generation);
      }));

      test('a crash or a timeout rolls back the transaction around the call', bench(async ({ it, root }) => {
        const file = join(root, 'state.sqlite');
        const db = new DatabaseSync(file);
        const other = new DatabaseSync(file, { timeout: 0 });
        const transaction = async (work: () => Promise<unknown>) => {
          db.exec('begin immediate');
          try {
            await work();
            db.exec('commit');
          } catch (error) {
            db.exec('rollback');
            throw error;
          }
        };
        const rows = () => db.prepare('select count(*) as n from t').get()!.n;
        const failures: [InfraCode, () => Promise<unknown>][] = [
          ['CRASH', () => it.call(CRASH, undefined)],
          ['TIMEOUT', () => it.call(SLOW, 2000, { timeoutMs: 200 })],
        ];
        try {
          db.exec('create table t (id)');
          for (const [index, [code, fail]] of failures.entries()) {
            await it.call(ECHO, text(''));
            await assert.rejects(transaction(async () => {
              db.exec('insert into t values (1)');
              assert.throws(() => other.exec('insert into t values (2)'), /locked/);
              await fail();
            }), infra(code));
            assert.equal(rows(), index, 'nothing of the transaction is left');
            other.exec('insert into t values (3)');
          }
          await transaction(async () => {
            db.exec('insert into t values (4)');
            await it.call(ECHO, text('ok'));
          });
          assert.equal(rows(), 3);
        } finally {
          other.close();
          db.close();
        }
      }));

      test('a refusal by the rules is a DomainError, not a broken transport', bench(async ({ it }) => {
        const domain = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code;
        await it.call(ECHO, text(''));
        await assert.rejects(it.call(raw(11, true), text('x')), domain('REFUSED'));
        const op: Op<string, never> = { ...COUNT_CACHED, decode: () => { throw new DomainError('SOLD_OUT', 'from the payload'); } };
        await assert.rejects(it.call(op, 'k'), domain('SOLD_OUT'));
        await recovers(it, 1);
        assert.equal(await it.call(COUNT, ''), 3n, 'a refusal in the payload leaves the program running');
      }));
    });

    describe('calls and the end', () => {
      test(`a call from inside another is ${adapter.nested}, and the outer one has its answer`, bench(async ({ it }) => {
        let inner: unknown;
        const outer: Op<Uint8Array, string> = {
          ...ECHO,
          decode: (reader) => {
            const answer = ECHO.decode(reader);
            try {
              inner = it.nested(ECHO, text('inner'));
            } catch (error) {
              inner = error;
            }
            return answer;
          },
        };
        assert.equal(await it.call(outer, text('outer')), 'outer');
        if (adapter.nested === 'refused') infra('REENTRANCY')(inner);
        else assert.equal(await inner, 'inner');
        assert.equal(await it.call(ECHO, text('after')), 'after');
        assert.equal(it.status().generation, 1);
      }));

      test('calls started together each get their own answer', bench(async ({ it }) => {
        const keys = Array.from({ length: 100 }, (_, index) => `k${index}`);
        assert.deepEqual(await Promise.all(keys.map((key) => it.call(ECHO, text(key)))), keys);
      }));

      test('close() ends a call in flight, or waits for it, and leaves nothing', bench(async ({ it, pids }) => {
        const old = await pids();
        const answer = it.call(SLOW, 300).then(() => 'answered', infra('CLOSED'));
        await it.close();
        assert.ok(await answer);
        assert.deepEqual(old.filter(isRunning), []);
      }));

      test('after close() every call throws, also one the cache could answer, and closing again is fine', bench(async ({ it, pids }) => {
        await it.call(COUNT_CACHED, 'k');
        const old = await pids();
        await it.close();
        assert.deepEqual(old.filter(isRunning), []);
        await assert.rejects(it.call(COUNT_CACHED, 'k'), infra('CLOSED'));
        await it.close();
      }));

      for (const [name, end] of [['ends', ''], ['exits', 'process.exit(0)'], ['is killed', "process.kill(process.pid, 'SIGKILL')"]] as const) {
        test(`a process that ${name} without close() leaves nothing behind`, async () => {
          const root = mkdtempSync(join(dir, 'root-'));
          install(root, program());
          const script = `
            import { readFileSync } from 'node:fs';
            const { adapter } = await import(${JSON.stringify(adapter.url)});
            const it = adapter.create(${JSON.stringify(optionsFor(root))});
            await it.call({ domain: 0, op: 0, cacheable: false, encode() {}, decode() { return 0; } }, 0);
            const below = (pid) => readFileSync('/proc/' + pid + '/task/' + pid + '/children', 'utf8').split(' ').filter(Boolean).map(Number);
            const treeOf = (pid) => [pid, ...below(pid).flatMap(treeOf)];
            console.log(JSON.stringify(treeOf(it.status().pid)));
            ${end}`;
          const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'inherit'] });
          const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
          let out = '';
          child.stdout.on('data', (chunk) => { out += chunk; });
          const [status, signal] = await once(child, 'close');
          clearTimeout(timer);
          assert.deepEqual([status, signal], name === 'is killed' ? [null, 'SIGKILL'] : [0, null]);
          const pids = JSON.parse(out) as number[];
          assert.ok(pids.length >= (execMode === 'bwrap' ? 2 : 1), out);
          assert.ok(await until(() => !pids.some(isRunning)), `left ${pids.filter(isRunning).join(' ')}`);
        });
      }

      const { createHung } = adapter;
      if (createHung) {
        test('a helper thread that hangs is ended with its program before another starts', async () => {
          const root = mkdtempSync(join(dir, 'root-'));
          install(root, program());
          const it = createHung({ ...optionsFor(root), teardownMs: 500 });
          try {
            assert.equal(await it.call(ECHO, text('ok')), 'ok');
            const { pid, thread } = it.status();
            const old = treeOf(pid!);
            await assert.rejects(it.call(SLOW_HANG, undefined, { timeoutMs: 200 }), infra('TIMEOUT'));
            assert.deepEqual([old.filter(isRunning), isThread(thread!)], [[], false]);
            uncollected.add(pid!);
            assert.equal(await it.call(ECHO, text('next')), 'next');
            assert.equal(it.status().generation, 2);
          } finally {
            await it.close();
          }
        });
      }
    });

    if (execMode === 'bwrap') {
      describe('the sandbox', () => {
        test('the program has no environment, no files, no network and no way to change itself', bench(async ({ it, pids }) => {
          const [sandbox, ...inside] = await pids();
          const args = read(`/proc/${sandbox}/cmdline`).split('\0').filter(Boolean);
          assert.equal(args[0], '/usr/bin/bwrap');
          for (const flag of ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session']) assert.ok(args.includes(flag), flag);
          assert.match(args.join(' '), / --perms 0555 --ro-bind-data 3 \/app\/core .*-- \/app\/core$/);
          const app = inside.at(-1)!;
          for (const kind of ['net', 'pid', 'mnt', 'user', 'ipc', 'uts']) {
            assert.notEqual(readlinkSync(`/proc/${app}/ns/${kind}`), readlinkSync(`/proc/self/ns/${kind}`), kind);
          }
          const mounts = read(`/proc/${app}/mountinfo`).trim().split('\n').map((line) => line.split(' ')[4]);
          assert.deepEqual(mounts, ['/', '/app/core']);
          assert.deepEqual(read(`/proc/${app}/environ`).split('\0').filter((entry) => entry && !entry.startsWith('PWD=')), []);
          const [, etc, self] = await it.call(PROBE, undefined);
          assert.deepEqual([etc, self], [0, 0]);
        }));

        test('a file that is no program says so', bench(async ({ it }) => {
          await assert.rejects(it.call(ECHO, text('')), infra('BWRAP_ERROR'));
        }, {}, Buffer.from('no program')));
      });
    }
  });
}
