// Where the console calls the Rattle program. SyncWorkerTransport, from the kit, finds the binary, checks it, runs it in the
// sandbox and waits for its answer; here are only the root it reads, the domain of each operation and the limits of a batch.
// It fails closed: any doubt about the binary, the process or a reply throws, and nothing is decided here instead.
// rattle/run gate installs the binary, rattle/rules/00-wire has the format, and rattle.ts packs the records.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER_BYTES, MAX_FRAME_BYTES, maxPayload, type ReplyReader, type RequestWriter } from '../rattle/transports/shared/codec.ts';
import { loadVerifiedBinary, readManifest } from '../rattle/transports/shared/manifest.ts';
import { CodecError, InfraError, SyncWorkerTransport, type Op } from '../rattle/transports/sync-worker/index.ts';

const RATTLE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle');
const { binaryName } = JSON.parse(readFileSync(join(RATTLE, 'unicorn.config.json'), 'utf8')) as { binaryName: string };

/** What comes before the payload of a frame: its length, number, domain and operation. */
export const HEADER = HEADER_BYTES['v2-14'];
/** The longest body of a request or a reply, all that comes after its length; the program has the same limit. */
export const MAX_FRAME = MAX_FRAME_BYTES;
/** All the frames of one call, in each direction. */
export const MAX_BATCH = 8 * MAX_FRAME;
/** The whole budget of a call, the start of the program included. It is short because a call may run inside a SQLite
 * transaction, and other writers wait 5 s at most. */
const TIMEOUT = 1000;

/** The directory with core/manifest.sha256 and the installed binary. Production always uses the repo's rattle/; only tests
 * inject an alternate candidate root explicitly through setTestRoot(). No environment variable is read here. */
let testRoot: string | undefined;
function rootOf(): string {
  return testRoot ?? RATTLE;
}
/** For tests and oracle-runner preload only: switches the root directory and closes any active transport for another root. */
export function setTestRoot(root: string | undefined): string | undefined {
  const previous = testRoot;
  if (testRoot !== root) {
    close();
    testRoot = root;
  }
  return previous;
}

export type Binary = { binary: string; sha256: string };
/** The binary the manifest names, by its digest, and no other. Its bytes are checked when the program starts. */
export function locate(root = rootOf()): Binary {
  const sha256 = readManifest({ root, binaryName });
  return { binary: join(root, 'bin', sha256, binaryName), sha256 };
}
/** The same, after its bytes were checked against that digest. */
export function verify(root = rootOf()): Binary {
  const found = locate(root);
  loadVerifiedBinary({ root, binaryName }, found.sha256);
  return found;
}

/** The transport of a root. isClosing says that a close has begun: until it succeeds, no other transport may start a program. */
let current: { root: string; transport: SyncWorkerTransport; isClosing: boolean } | undefined;
let sent = 0n;
let inFlight = false;

function close(): void {
  if (!current) return;
  current.isClosing = true;
  current.transport.close();
  current = undefined;
}
function transport(): SyncWorkerTransport {
  const root = rootOf();
  if (current && (current.isClosing || current.root !== root)) close();
  current ??= { root, transport: new SyncWorkerTransport({ root, binaryName, timeoutMs: TIMEOUT }), isClosing: false };
  return current.transport;
}

export type Options = { timeout?: number };
/** One request. Without a domain, op is a number of the four domains that share one numbering. */
export type Frame = { op: number; payload: Uint8Array; domain?: number };

/** The last operation of domains 0 to 4 in the numbering they share: rattle/README.md has the table. */
const LAST = [0, 12, 36, 58, 77];
export function domainOf(op: number): number {
  const domain = LAST.findIndex((last) => op <= last);
  if (!Number.isSafeInteger(op) || op < 0 || domain < 0) throw new CodecError('RANGE', 'op', `no domain has the operation ${op}`);
  return domain;
}

// The kit's writer and reader know fields, not whole payloads, so these copy bytes four at a time.
function put(writer: RequestWriter, bytes: Uint8Array): void {
  const from = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 0;
  for (; at + 4 <= from.length; at += 4) writer.u32('payload', from.readUInt32LE(at));
  for (; at < from.length; at++) writer.u8('payload', from[at]);
}
function take(reader: ReplyReader, count: number): Uint8Array {
  const to = Buffer.alloc(count);
  let at = 0;
  for (; at + 4 <= count; at += 4) to.writeUInt32LE(reader.u32('payload'), at);
  for (; at < count; at++) to[at] = reader.u8('payload');
  return new Uint8Array(to.buffer, to.byteOffset, count);
}
/** All the bytes that are left. The reader does not say how many, so this reads until it refuses; a refused read takes nothing. */
function rest(reader: ReplyReader): Uint8Array {
  let bytes = Buffer.alloc(1024);
  let at = 0;
  for (const [size, read] of [[4, () => bytes.writeUInt32LE(reader.u32('payload'), at)], [1, () => bytes.writeUInt8(reader.u8('payload'), at)]] as const) {
    try {
      for (;; at += size) {
        if (at + size > bytes.length) bytes = Buffer.concat([bytes], bytes.length * 2);
        read();
      }
    } catch (error) {
      if (!(error instanceof CodecError && error.code === 'TRUNCATED')) throw error;
    }
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, at);
}

/** The replies to all the frames, or a throw. After a throw the next call starts another program. */
export function call(frames: readonly Frame[], { timeout = TIMEOUT }: Options = {}): Buffer[] {
  if (inFlight) throw new InfraError('REENTRANCY', 'another call is in flight');
  inFlight = true;
  try {
    const deadline = performance.now() + timeout;
    // Every limit is checked before the first byte leaves.
    const requests = frames.map(({ op, payload, domain = domainOf(op) }) => ({ domain, op, payload }));
    if (requests.some(({ payload }) => payload.length > maxPayload('v2-14'))) throw new CodecError('FRAME_LIMIT', 'payload', 'a request over 8 MiB');
    if (requests.reduce((sum, { payload }) => sum + HEADER + payload.length, 0) > MAX_BATCH) throw new CodecError('BATCH_LIMIT', 'batch', 'requests over 64 MiB');
    const to = transport();
    let size = 0;
    return requests.map(({ domain, op, payload }) => {
      // Never kept by the transport: rattle.ts remembers the answer of each record instead.
      const raw: Op<Uint8Array, Uint8Array> = { domain, op, cacheable: false, encode: put, decode: rest };
      const timeoutMs = Math.max(deadline - performance.now(), Number.MIN_VALUE);
      sent++;
      const reply = to.call(raw, payload, { timeoutMs });
      if ((size += HEADER + reply.length) > MAX_BATCH) throw new CodecError('BATCH_LIMIT', 'batch', 'replies over 64 MiB');
      return Buffer.from(reply.buffer, reply.byteOffset, reply.length);
    });
  } finally {
    inFlight = false;
  }
}

/** The program repeats the bytes. */
export const ping = (payload: Uint8Array, options: Options = {}): Buffer => call([{ op: 0, payload }], options)[0];

/** What rattle/run gen-wire writes for each operation of a schema.json, in ts/codec.ts. Its codecs take a writer and a reader of
 * their own, which that file does not export; fieldsTo and fieldsFrom stand for them. */
export interface Operation<Q, R> {
  readonly domain: number;
  readonly op: number;
  readonly kind: 'n1' | 'n2';
  readonly cacheable: boolean;
  readonly request: Codec<Q>;
  readonly reply: Codec<R>;
}
interface Codec<T> {
  readonly write: (to: never, value: unknown) => void;
  readonly read: (from: never) => T;
}

const double = new DataView(new ArrayBuffer(8));
const fieldsTo = (writer: RequestWriter) => ({
  u8: (value: number) => { writer.u8('payload', value); },
  u32: (value: number) => { writer.u32('payload', value); },
  u64: (value: bigint) => { writer.u64('payload', value); },
  f64: (value: number) => { double.setFloat64(0, value); writer.score('payload', double.getBigUint64(0)); },
  raw: (value: Uint8Array) => { put(writer, value); },
});
const fieldsFrom = (reader: ReplyReader) => ({
  u8: () => reader.u8('payload'),
  u32: () => reader.u32('payload'),
  u64: () => reader.u64('payload'),
  f64: () => { double.setBigUint64(0, reader.score('payload')); return double.getFloat64(0); },
  raw: (count: number) => take(reader, count),
});

/** One Op for each operation: the transport keeps its answers under the decoder, so a new one at every call would find none. */
const known = new WeakMap<object, Op<unknown, unknown>>();
/** The answer to one generated operation. The transport keeps the answers of the n1 ones, and never those of the n2 ones. */
export function callOp<Q, R>(operation: Operation<Q, R>, input: NoInfer<Q>, { timeout = TIMEOUT }: Options = {}): R {
  if (inFlight) throw new InfraError('REENTRANCY', 'another call is in flight');
  inFlight = true;
  try {
    let op = known.get(operation) as Op<Q, R> | undefined;
    if (!op) {
      const { domain, op: number, kind, cacheable, request, reply } = operation;
      op = {
        domain, op: number, kind, cacheable,
        encode: (writer, value) => { request.write(fieldsTo(writer) as never, value); },
        decode: (reader) => reply.read(fieldsFrom(reader) as never),
      };
      known.set(operation, op as Op<unknown, unknown>);
    }
    return transport().call(op, input, { timeoutMs: timeout });
  } finally {
    inFlight = false;
  }
}

/** Starts the program if it does not run yet, and throws if it cannot. For the moment before a lock is taken: the calls under the
 * lock then find it running. */
export const warmRattle = (): void => transport().warm();

/** Ends the program. When the promise resolves, neither it nor its Worker is left; the next call starts another. */
export const closeRattle = async (): Promise<void> => close();

/** For the tests: the running program, its Worker's thread, and the frames that call has sent so far. */
export const rattleStatus = () => ({ generation: 0, pid: undefined, thread: undefined, ...current?.transport.status(), sent });
