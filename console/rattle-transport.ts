// The only place that finds, checks and starts the Rattle program; rattle-worker.ts, its other half, runs in a Worker and
// holds the process. It fails closed: any doubt about the binary, the process or a reply throws, and nothing is decided here
// instead. rattle/run gate installs the binary, rattle/rules/00-wire has the format, and rattle.ts packs the records.
//
// Calls are synchronous. The request goes into shared memory, the Worker passes it to the program, and this thread sleeps in
// Atomics.wait until the reply is there. One program serves many calls. It is replaced, never repaired, after a timeout, a
// crash, a refused request or a change of binary, and each replacement is a new generation with its own memory.
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const RATTLE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle');
/** The longest body of a request or a reply; the program has the same limit. */
export const MAX_FRAME = 8 * 1024 * 1024;
/** All the frames of one call, in each direction. */
const MAX_BATCH = 8 * MAX_FRAME;
/** What comes before the payload of a frame: its length, number and operation. */
const HEADER = 13;
/** The whole budget of a call, the start of the program included. It is short because a call may run inside a SQLite
 * transaction, and other writers wait 5 s at most. */
const TIMEOUT = 1000;
/** How long a stopped program may take to be gone, on top of the budget, and as long again for a Worker that hangs. */
const TEARDOWN = 1000;
const PING = 0;

type Binary = { binary: string; sha256: string };
export type Options = { binary?: string; sha256?: string; timeout?: number };
/** One request or reply: [length u32][number u64][op u8][payload], all little-endian. */
export type Frame = { op: number; payload: Buffer };

const digestOf = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const mismatch = () => new Error('Rattle: the binary does not have the digest in the manifest');

/** Opens a regular file, never through a link: that could name a file the gate never saw. All that is checked and read later is
 * this open file, whatever its path names by then. A pipe in its place is refused too, without waiting for a writer. */
function openRegular(path: string): { fd: number; stat: BigIntStats } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error(`Rattle: ${path} is not a regular file`);
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The digest the gate wrote. */
export function readManifest(path: string): string {
  const { fd } = openRegular(path);
  try {
    const digest = readFileSync(fd, 'utf8').split(' ', 1)[0];
    if (!/^[0-9a-f]{64}$/.test(digest)) throw mismatch();
    return digest;
  } finally {
    closeSync(fd);
  }
}

/** The binary to run and the digest it must have: the one the gate installed under its digest, and no other. Only offline
 * test and gate oracle runs (NODE_TEST_CONTEXT or MSQA_OFFLINE=1) may point TP2_RATTLE_BIN at an uninstalled candidate, and
 * only then may TP2_RATTLE_SHA stand for the manifest. Production runs always read core/manifest.sha256 exclusively. */
export function locate(rattle = RATTLE): Binary {
  const { TP2_RATTLE_BIN, TP2_RATTLE_SHA, NODE_TEST_CONTEXT, MSQA_OFFLINE } = process.env;
  const manifest = () => readManifest(join(rattle, 'core/manifest.sha256'));
  if ((NODE_TEST_CONTEXT !== undefined || MSQA_OFFLINE === '1') && TP2_RATTLE_BIN !== undefined) {
    return { binary: TP2_RATTLE_BIN, sha256: TP2_RATTLE_SHA ?? manifest() };
  }
  const sha256 = manifest();
  return { binary: join(rattle, 'bin', sha256, 'tp2_core'), sha256 };
}

/** Another value as soon as the file is replaced, written to or given another mode, even with the same size and modification time. */
const identityOf = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) => [dev, ino, size, mtimeNs, ctimeNs].join(' ');
export const identity = (fd: number) => identityOf(fstatSync(fd, { bigint: true }));

/** The open binary and its identity from before its bytes were read; throws unless they have the digest. */
export function openBinary(binary: string, sha256: string): { fd: number; file: string } {
  const { fd, stat } = openRegular(binary);
  try {
    if (stat.mode & 0o022n) throw new Error('Rattle: others than its owner may write to the binary');
    if (digestOf(readFileSync(fd)) !== sha256) throw mismatch();
    return { fd, file: identityOf(stat) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

let checked = '';
/** The binary and its digest, equal to the expected one. The file is read again only when its identity changes. */
export function verify(options: Options = {}): Binary {
  const found = locate();
  const { binary = found.binary, sha256 = found.sha256 } = options;
  if (checked !== `${sha256} ${identityOf(lstatSync(binary, { bigint: true }))}`) {
    const { fd, file } = openBinary(binary, sha256);
    closeSync(fd);
    checked = `${sha256} ${file}`;
  }
  return { binary, sha256 };
}

/** The program alone: no network, no environment, no file but itself. It is the open file at descriptor 3, not a path. */
export const SANDBOX = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind-fd', '3', '/app', '--chdir', '/', '--', '/app'];

/** Reads the replies to these frames, numbered from first, in order and nothing after them. */
export function readReplies(reply: Buffer, frames: readonly Pick<Frame, 'op'>[], first = 0n): Buffer[] {
  let at = 0;
  const payloads = frames.map(({ op }, index) => {
    const end = reply.length < at + HEADER ? NaN : at + 4 + reply.readUInt32LE(at);
    if (!(end >= at + HEADER && end <= reply.length)) throw new Error('Rattle: invalid reply');
    if (reply.readBigUInt64LE(at + 4) !== first + BigInt(index) || reply[at + 12] !== op) throw new Error('Rattle: the reply has another header');
    const payload = reply.subarray(at + HEADER, end);
    at = end;
    return payload;
  });
  if (at !== reply.length) throw new Error('Rattle: bytes after the reply');
  return payloads;
}

/** Places in the control memory. size counts the bytes of the request or the reply, reason those of the text that says why the
 * program ended. pid is the sandbox's and thread the Worker's own, as the system numbers them; 0 before they are known. */
export const CELL = { state: 0, generation: 1, size: 2, reason: 3, pid: 4, thread: 5 } as const;
/** Where that text is in the shared memory: after the longest frame, since the program may end while a request is written. */
export const REASON = 4 + MAX_FRAME;
/** gone is the last state: the program has exited, its pipes are closed, and the Worker is ending. */
export const STATE = { idle: 0, busy: 1, reply: 2, gone: 3 } as const;
export type Start = Binary & { control: Int32Array<SharedArrayBuffer>; shared: Buffer<SharedArrayBuffer>; generation: number };
/** What the Worker is told: a request is in the shared memory, or end the program. */
export type Order = 'request' | 'stop';

/** left: the program's processes when its Worker could not end them itself. */
type Daemon = Start & { worker: Worker; exited: Promise<void>; hasExited: boolean; isStopping: boolean; left: number[] };
let daemon: Daemon | undefined;
/** Every Worker whose thread has not ended yet. */
const threads = new Set<Daemon>();
let generation = 0;
let sent = 0n;
let isCalling = false;

const tell = ({ worker }: Daemon, order: Order) => worker.postMessage(order);
const stateOf = ({ control }: Daemon) => Atomics.load(control, CELL.state);
const isGone = (it: Daemon) => it.hasExited || stateOf(it) === STATE.gone;
const runs = ({ binary, sha256 }: Binary) => daemon !== undefined && !daemon.isStopping && !isGone(daemon) && daemon.binary === binary && daemon.sha256 === sha256;

function start({ binary, sha256 }: Binary): Daemon {
  const it: Start = {
    control: new Int32Array(new SharedArrayBuffer(4 * Object.keys(CELL).length)), shared: Buffer.from(new SharedArrayBuffer(REASON + 256)),
    generation: ++generation, binary, sha256,
  };
  const worker = new Worker(new URL('./rattle-worker.ts', import.meta.url), {
    workerData: it, name: `rattle-${generation}`,
    // A Node that reads TypeScript itself starts the Worker 100 ms sooner without the loader of this process.
    ...(process.features.typescript && { execArgv: [] }),
  });
  const exited = new Promise<void>((resolve) => { worker.once('exit', () => resolve()); });
  const started: Daemon = { ...it, worker, exited, hasExited: false, isStopping: false, left: [] };
  threads.add(started);
  // A Worker that broke leaves its reason in the shared memory, or misses the deadline.
  worker.on('error', () => {});
  worker.on('exit', () => { started.hasExited = true; threads.delete(started); });
  // It must not keep the process alive. The program dies with the thread that started it.
  worker.unref();
  return started;
}

/** This process and all below it. */
const treeOf = (pid: number): number[] => {
  let below = '';
  try {
    below = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
  } catch {
    // It has ended, or isRunning finds that it has not.
  }
  return [pid, ...below.split(' ').filter(Boolean).flatMap((it) => treeOf(Number(it)))];
};
/** A zombie no longer runs. The sandbox of a Worker that was ended stays one, since nobody is left to collect it. */
const isRunning = (pid: number) => {
  try {
    return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch (error) {
    return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
};

/** Whether the Worker's thread has ended and its program with it. The exit event would come only after this synchronous call, so
 * the system is asked. A Worker too young to have told its thread needs the event. */
function hasEnded(it: Daemon): boolean {
  const thread = Atomics.load(it.control, CELL.thread);
  if (!it.hasExited && (thread === 0 || existsSync(`/proc/self/task/${thread}`))) return false;
  return stateOf(it) === STATE.gone || !it.left.some(isRunning);
}

/** Sleeps until this holds, or for the teardown time at most. */
function waitFor(it: Daemon, holds: () => boolean): boolean {
  for (const deadline = performance.now() + TEARDOWN; !holds();) {
    if (performance.now() >= deadline) return false;
    Atomics.wait(it.control, CELL.state, stateOf(it), 1);
  }
  return true;
}

/** Ends the program and its Worker, and waits for both. Until that is certain it stays the current one, so no other can start. */
function stop(it: Daemon): boolean {
  if (!it.isStopping) {
    it.isStopping = true;
    if (!isGone(it)) tell(it, 'stop');
    waitFor(it, () => isGone(it));
    if (stateOf(it) !== STATE.gone) {
      // The Worker itself hangs or broke. The program dies with its thread.
      it.left = treeOf(Atomics.load(it.control, CELL.pid));
      void it.worker.terminate();
    }
  }
  if (!waitFor(it, () => hasEnded(it))) return false;
  if (daemon === it) daemon = undefined;
  return true;
}

function current(wanted: Binary): Daemon {
  if (daemon && !runs(wanted) && !stop(daemon)) {
    throw new Error(`Rattle: generation ${daemon.generation} has not stopped yet`);
  }
  return (daemon ??= start(wanted));
}

const reasonOf = ({ control, shared }: Daemon) => shared.toString('utf8', REASON, REASON + Atomics.load(control, CELL.reason)) || 'the worker ended';

/** One frame there and back. The caller stops the program if this throws. */
function exchange(it: Daemon, { op, payload }: Frame, deadline: number): Buffer {
  const { control, shared } = it;
  const number = ++sent;
  if (Atomics.compareExchange(control, CELL.state, STATE.idle, STATE.busy) !== STATE.idle) throw new Error(`Rattle: ${reasonOf(it)}`);
  shared.writeUInt32LE(payload.length + HEADER - 4, 0);
  shared.writeBigUInt64LE(number, 4);
  shared.writeUInt8(op, 12);
  payload.copy(shared, HEADER);
  Atomics.store(control, CELL.size, payload.length + HEADER);
  tell(it, 'request');
  while (stateOf(it) === STATE.busy) {
    const left = deadline - performance.now();
    if (left <= 0) throw new Error('Rattle: ETIMEDOUT');
    Atomics.wait(control, CELL.state, STATE.busy, left);
  }
  if (stateOf(it) !== STATE.reply) throw new Error(`Rattle: ${reasonOf(it)}`);
  if (Atomics.load(control, CELL.generation) !== it.generation) throw new Error('Rattle: a reply from another generation');
  // A copy: the next request takes the same memory.
  const [reply] = readReplies(Buffer.from(shared.subarray(0, Atomics.load(control, CELL.size))), [{ op }], number);
  Atomics.compareExchange(control, CELL.state, STATE.reply, STATE.idle);
  return reply;
}

/** The replies to all the frames, or a throw. After a throw the next call starts another program. */
export function call(frames: readonly Frame[], options: Options = {}): Buffer[] {
  if (isCalling) throw new Error('Rattle: another call is in flight');
  isCalling = true;
  try {
    const deadline = performance.now() + (options.timeout ?? TIMEOUT);
    // Every limit is checked before the first byte leaves.
    const requests = frames.map(({ op, payload }) => ({ op, payload }));
    if (requests.some(({ payload }) => payload.length + HEADER - 4 > MAX_FRAME)) throw new Error('Rattle: a request over 8 MiB');
    if (requests.reduce((sum, { payload }) => sum + HEADER + payload.length, 0) > MAX_BATCH) throw new Error('Rattle: a batch over 64 MiB');
    const it = current(verify(options));
    try {
      let size = 0;
      return requests.map((request) => {
        const reply = exchange(it, request, deadline);
        if ((size += HEADER + reply.length) > MAX_BATCH) throw new Error('Rattle: the replies are over 64 MiB');
        return reply;
      });
    } catch (error) {
      stop(it);
      throw error;
    }
  } finally {
    isCalling = false;
  }
}

/** The program repeats the bytes. */
export const ping = (payload: Buffer, options: Options = {}): Buffer => call([{ op: PING, payload }], options)[0];

/** Starts the program if it does not run yet, and throws if it cannot. For the moment before a lock is taken: the calls under the
 * lock then find it running. */
export function warmRattle(): void {
  const wanted = verify();
  if (!runs(wanted)) ping(Buffer.alloc(0), wanted);
}

/** Ends the program at once; the promise resolves when no Worker is left. */
export async function closeRattle(): Promise<void> {
  if (daemon) stop(daemon);
  await Promise.all([...threads].map((it) => {
    it.worker.ref();
    return it.exited;
  }));
}

/** For the tests: the running program and its Worker's thread, the calls' frames so far and the Workers whose exit was not seen yet. */
export const rattleStatus = () => ({
  generation, sent, threads: threads.size, pid: daemon && !isGone(daemon) ? Atomics.load(daemon.control, CELL.pid) : undefined,
  thread: daemon && !isGone(daemon) ? Atomics.load(daemon.control, CELL.thread) : undefined,
});
