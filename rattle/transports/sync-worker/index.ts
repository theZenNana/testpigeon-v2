// A synchronous transport. The request goes into shared memory, a Worker passes it to the sandboxed program, and this thread
// sleeps in Atomics.wait until the reply is there. One program serves many calls. After a timeout, a crash, a wrong reply or a
// change of binary it is replaced, and the old Worker and program are certainly gone before the next ones start. Nothing is
// sent twice: a call that fails throws, so the transaction around it rolls back.
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { Answers, checkGeneration, unwrapReply } from '../shared/answers.ts';
import { writeFrame } from '../shared/codec.ts';
import { errorFromText, InfraError } from '../shared/errors.ts';
import { readManifest } from '../shared/manifest.ts';
import { below, isRunning } from '../shared/proc.ts';
import { FRAME_MEMORY } from '../shared/process.ts';
import { settingsOf, timeoutOf, type CallOptions, type Op, type Settings, type TransportOptions, type TransportStatus } from '../shared/types.ts';
import { CELL, MEMORY_BYTES, STATE, type Order, type Start } from './protocol.ts';

export type { CallOptions, Op, TransportOptions, TransportStatus } from '../shared/types.ts';
export { CodecError, DomainError, InfraError } from '../shared/errors.ts';

interface Daemon {
  readonly start: Start;
  readonly memory: Buffer;
  readonly worker: Worker;
  isStopping: boolean;
  hasExited: boolean;
  /** The program's processes, when its Worker could not end them itself. */
  left: readonly number[];
}

const stateOf = ({ start: { control } }: Daemon) => Atomics.load(control, CELL.state);
const cellOf = ({ start: { control } }: Daemon, cell: number) => Atomics.load(control, cell);

/** Whether the thread has ended and the program with it. The exit event would come only after this synchronous call, so the
 * system is asked. A Worker too young to have told its thread needs the event. */
function hasEnded(it: Daemon): boolean {
  const thread = cellOf(it, CELL.thread);
  if (!it.hasExited && (thread === 0 || existsSync(`/proc/self/task/${thread}`))) return false;
  return stateOf(it) === STATE.gone || !it.left.some(isRunning);
}

export class SyncWorkerTransport {
  readonly #settings: Settings;
  readonly #answers: Answers;
  readonly #lock = new Int32Array(new SharedArrayBuffer(4));
  #daemon: Daemon | undefined;
  #generation = 0;
  #request = 0n;
  #isClosed = false;

  constructor(options: TransportOptions) {
    this.#settings = settingsOf(options);
    this.#answers = new Answers(this.#settings);
  }

  /** The answer, or a throw. A throw never leaves a program that could still answer. */
  call<I, O>(op: Op<I, O>, input: I, options: CallOptions = {}): O {
    return this.#alone(() => {
      const deadline = performance.now() + timeoutOf(options.timeoutMs ?? this.#settings.timeoutMs);
      const payload = this.#answers.encode(op, input);
      const digest = readManifest(this.#settings);
      const key = this.#answers.keyOf(op, payload, digest);
      const hit = this.#answers.get<O>(key);
      if (hit) return hit.value;
      const daemon = this.#current(digest);
      let reply: Uint8Array;
      try {
        reply = this.#exchange(daemon, op, payload, deadline);
      } catch (error) {
        this.#stop(daemon);
        throw error;
      }
      return this.#answers.accept(op, key, reply);
    });
  }

  /** Starts the program if it does not run yet. For the moment before a lock is taken: the calls under it find it running. */
  warm(options: CallOptions = {}): void {
    this.#alone(() => {
      const deadline = performance.now() + timeoutOf(options.timeoutMs ?? this.#settings.timeoutMs);
      const daemon = this.#current(readManifest(this.#settings));
      try {
        this.#await(daemon, STATE.starting, deadline);
        if (stateOf(daemon) === STATE.gone) throw this.#reason(daemon);
      } catch (error) {
        this.#stop(daemon);
        throw error;
      }
    });
  }

  /** Ends the program and its Worker, and returns once both are gone. Later calls throw CLOSED. */
  close(): void {
    this.#lockOrThrow();
    try {
      this.#isClosed = true;
      if (this.#daemon && !this.#stop(this.#daemon)) throw new InfraError('TEARDOWN', `generation ${this.#generation} has not stopped yet`);
    } finally {
      Atomics.store(this.#lock, 0, 0);
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }

  status(): TransportStatus {
    const daemon = this.#daemon && stateOf(this.#daemon) !== STATE.gone && !this.#daemon.hasExited ? this.#daemon : undefined;
    const known = (cell: number) => (daemon && cellOf(daemon, cell)) || undefined;
    return { generation: this.#generation, pid: known(CELL.pid), thread: known(CELL.thread) };
  }

  /** The generation a reply claims. Only the conformance suite overrides it, to stand for a stale reply. */
  protected claimedGeneration(generation: number): number {
    return generation;
  }
  /** Only the conformance suite overrides it, to stand for a Worker that hangs. */
  protected workerUrl(): URL {
    return new URL('./worker.ts', import.meta.url);
  }

  #lockOrThrow(): void {
    if (Atomics.compareExchange(this.#lock, 0, 0, 1) !== 0) throw new InfraError('REENTRANCY', 'another call is in flight');
  }

  #alone<A>(work: () => A): A {
    this.#lockOrThrow();
    try {
      if (this.#isClosed) throw new InfraError('CLOSED', 'the transport is closed');
      return work();
    } finally {
      Atomics.store(this.#lock, 0, 0);
    }
  }

  /** The program for this digest. Another one, or one that ended, is gone before this returns. */
  #current(digest: string): Daemon {
    const daemon = this.#daemon;
    if (daemon) {
      const isUsable = !daemon.isStopping && !daemon.hasExited && stateOf(daemon) !== STATE.gone && daemon.start.digest === digest;
      if (isUsable) return daemon;
      if (!this.#stop(daemon)) throw new InfraError('TEARDOWN', `generation ${daemon.start.generation} has not stopped yet`);
    }
    return (this.#daemon = this.#start(digest));
  }

  #start(digest: string): Daemon {
    const start: Start = {
      control: new Int32Array(new SharedArrayBuffer(4 * Object.keys(CELL).length)),
      memory: new SharedArrayBuffer(MEMORY_BYTES),
      generation: ++this.#generation,
      digest,
      settings: this.#settings,
    };
    // No flags and no environment of this process: neither may change what the Worker checks.
    const worker = new Worker(this.workerUrl(), { workerData: start, name: `rattle-${start.generation}`, execArgv: [], env: {} });
    const daemon: Daemon = { start, memory: Buffer.from(start.memory), worker, isStopping: false, hasExited: false, left: [] };
    // A Worker that broke leaves its reason in the shared memory, or misses the deadline.
    worker.on('error', () => {});
    worker.on('exit', () => { daemon.hasExited = true; });
    // It does not keep the process alive. The program dies with the thread that started it.
    worker.unref();
    return daemon;
  }

  #tell({ worker }: Daemon, order: Order): void {
    worker.postMessage(order);
  }

  #reason(daemon: Daemon): Error {
    return errorFromText(daemon.memory.toString('utf8', FRAME_MEMORY, FRAME_MEMORY + cellOf(daemon, CELL.reason)));
  }

  /** Sleeps while the Worker is in this state. */
  #await(daemon: Daemon, state: number, deadline: number): void {
    while (stateOf(daemon) === state) {
      const left = deadline - performance.now();
      if (left <= 0) throw new InfraError('TIMEOUT', 'no reply in time');
      Atomics.wait(daemon.start.control, CELL.state, state, left);
    }
  }

  /** One frame there and back. The caller stops the program if this throws. */
  #exchange(daemon: Daemon, { domain, op }: Op<never, unknown>, payload: Buffer, deadline: number): Uint8Array {
    const { memory, start: { control, generation } } = daemon;
    const { header } = this.#settings;
    this.#await(daemon, STATE.starting, deadline);
    if (Atomics.compareExchange(control, CELL.state, STATE.idle, STATE.busy) !== STATE.idle) throw this.#reason(daemon);
    const sent = { request: ++this.#request, domain, op };
    Atomics.store(control, CELL.size, writeFrame(memory, header, { ...sent, payload }));
    this.#tell(daemon, 'request');
    this.#await(daemon, STATE.busy, deadline);
    if (stateOf(daemon) !== STATE.reply) throw this.#reason(daemon);
    checkGeneration(generation, this.claimedGeneration(cellOf(daemon, CELL.generation)));
    // The payload is a copy: the next request takes the same memory.
    const reply = unwrapReply(header, memory.subarray(0, cellOf(daemon, CELL.size)), sent);
    // The program may have ended meanwhile, and gone must stay.
    Atomics.compareExchange(control, CELL.state, STATE.reply, STATE.idle);
    return reply;
  }

  /** Sleeps until this holds, or for the teardown time at most. */
  #waitFor(daemon: Daemon, holds: () => boolean): boolean {
    for (const deadline = performance.now() + this.#settings.teardownMs; !holds();) {
      if (performance.now() >= deadline) return false;
      Atomics.wait(daemon.start.control, CELL.state, stateOf(daemon), 1);
    }
    return true;
  }

  /** Ends the program and its Worker, and waits for both. Until that is certain it stays the current one, so no other starts. */
  #stop(daemon: Daemon): boolean {
    if (!daemon.isStopping) {
      daemon.isStopping = true;
      const isGone = () => daemon.hasExited || stateOf(daemon) === STATE.gone;
      if (!isGone()) this.#tell(daemon, 'stop');
      this.#waitFor(daemon, isGone);
      if (stateOf(daemon) !== STATE.gone) {
        // The Worker itself hangs or broke, so this thread kills the program. Nobody collects the sandbox any more, and it
        // stays a zombie until this process ends.
        const pid = cellOf(daemon, CELL.pid);
        daemon.left = pid === 0 ? [] : [pid, ...below(pid)];
        try {
          if (pid !== 0) process.kill(-pid, 'SIGKILL');
        } catch {
          // The group has already ended.
        }
        void daemon.worker.terminate();
      }
    }
    if (!this.#waitFor(daemon, () => hasEnded(daemon))) return false;
    if (this.#daemon === daemon) this.#daemon = undefined;
    return true;
  }
}
