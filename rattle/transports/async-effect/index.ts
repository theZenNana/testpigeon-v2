// An asynchronous transport with the guarantees of sync-worker, for a server that must not block. Calls wait in one queue and
// one sandboxed program answers them in order. After a timeout, a crash, a wrong reply or a change of binary the program is
// replaced, and the old one is certainly gone before the next one starts. Nothing is sent twice. It needs no library:
// toEffectLayer and attempt fit Effect's own constructors.
import { Answers, checkGeneration, unwrapReply } from '../shared/answers.ts';
import { encodeFrame } from '../shared/codec.ts';
import { asInfra, CodecError, DomainError, InfraError, type TransportError } from '../shared/errors.ts';
import { loadVerifiedBinary, readManifest } from '../shared/manifest.ts';
import { CoreProcess, FRAME_MEMORY } from '../shared/process.ts';
import { settingsOf, timeoutOf, type CallOptions, type Op, type Settings, type TransportOptions, type TransportStatus } from '../shared/types.ts';

export type { CallOptions, Op, TransportOptions, TransportStatus } from '../shared/types.ts';
export { CodecError, DomainError, InfraError, type TransportError } from '../shared/errors.ts';

export interface AsyncTransportOptions extends TransportOptions {
  /** Calls that may wait behind the one in flight. */
  readonly maxQueue?: number;
}
export interface AsyncCallOptions extends CallOptions {
  /** Aborted while the call waits: it is never sent. Once sent, it runs to its end, so the next call finds the program in step. */
  readonly signal?: AbortSignal;
}

interface Daemon {
  readonly core: CoreProcess;
  readonly digest: string;
  readonly generation: number;
  readonly target: Buffer;
}

export class AsyncTransport {
  readonly #settings: Settings;
  readonly #answers: Answers;
  readonly #maxQueue: number;
  #daemon: Daemon | undefined;
  #generation = 0;
  #request = 0n;
  #isClosed = false;
  /** Calls in flight and waiting. */
  #depth = 0;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: AsyncTransportOptions) {
    this.#settings = settingsOf(options);
    this.#answers = new Answers(this.#settings);
    this.#maxQueue = options.maxQueue ?? 256;
    if (!Number.isSafeInteger(this.#maxQueue) || this.#maxQueue < 0) throw new InfraError('CONFIG', 'maxQueue must be a natural number');
  }

  /** The answer, or a rejection. The input is copied before this returns, so the caller may reuse its buffers. */
  async call<I, O>(op: Op<I, O>, input: I, options: AsyncCallOptions = {}): Promise<O> {
    this.#checkOpen();
    const timeoutMs = timeoutOf(options.timeoutMs ?? this.#settings.timeoutMs);
    const payload = this.#answers.encode(op, input);
    const hit = this.#answers.get<O>(this.#answers.keyOf(op, payload, readManifest(this.#settings)));
    if (hit) return hit.value;
    if (this.#depth > this.#maxQueue) throw new InfraError('OVERLOAD', `${this.#maxQueue} calls are waiting`);
    this.#depth++;
    const answer = this.#tail.then(() => {
      options.signal?.throwIfAborted();
      return this.#dispatch(op, payload, timeoutMs);
    });
    this.#tail = answer.catch(() => {}).finally(() => { this.#depth--; });
    return answer;
  }

  /** Ends the program and resolves once it is gone. Calls in flight or waiting reject with CLOSED, and so do later ones. */
  async close(): Promise<void> {
    this.#isClosed = true;
    const daemon = this.#daemon;
    const isGone = daemon === undefined || (await this.#stop(daemon, new InfraError('CLOSED', 'the transport is closed')));
    await this.#tail;
    if (!isGone) throw new InfraError('TEARDOWN', `generation ${this.#generation} has not stopped yet`);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  status(): TransportStatus {
    const pid = this.#daemon?.core.isAlive ? this.#daemon.core.pid : undefined;
    return { generation: this.#generation, pid, thread: undefined };
  }

  /** The generation a reply claims. Only the conformance suite overrides it, to stand for a stale reply. */
  protected claimedGeneration(generation: number): number {
    return generation;
  }

  #checkOpen(): void {
    if (this.#isClosed) throw new InfraError('CLOSED', 'the transport is closed');
  }

  /** Runs alone. The manifest and the cache are read again, because both may have changed while the call waited. */
  async #dispatch<I, O>(op: Op<I, O>, payload: Buffer, timeoutMs: number): Promise<O> {
    this.#checkOpen();
    const digest = readManifest(this.#settings);
    const key = this.#answers.keyOf(op, payload, digest);
    const hit = this.#answers.get<O>(key);
    if (hit) return hit.value;
    const deadline = performance.now() + timeoutMs;
    const daemon = await this.#current(digest);
    let reply: Uint8Array;
    try {
      reply = await this.#exchange(daemon, op, payload, deadline);
    } catch (error) {
      // After any failure the pipe may hold half a frame.
      await this.#stop(daemon, asInfra('CRASH', error));
      throw error;
    }
    return this.#answers.accept(op, key, reply);
  }

  async #current(digest: string): Promise<Daemon> {
    const daemon = this.#daemon;
    if (daemon?.core.isAlive && daemon.digest === digest) return daemon;
    if (daemon && !(await this.#stop(daemon, new InfraError('CLOSED', 'another binary is installed')))) {
      throw new InfraError('TEARDOWN', `generation ${daemon.generation} has not stopped yet`);
    }
    // close() may have come while the old program ended, and would not see a new one.
    this.#checkOpen();
    const generation = ++this.#generation;
    const { header, execMode } = this.#settings;
    const { bytes } = loadVerifiedBinary(this.#settings, digest);
    // Fresh pages: the system gives memory only for the part the replies use.
    const target = Buffer.allocUnsafeSlow(FRAME_MEMORY);
    const core = new CoreProcess({ bytes, execMode, header, target });
    return (this.#daemon = { core, digest, generation, target });
  }

  /** One frame there and back. The caller stops the program if this throws. */
  async #exchange(daemon: Daemon, { domain, op }: Op<never, unknown>, payload: Buffer, deadline: number): Promise<Uint8Array> {
    const { core, target, generation } = daemon;
    const { header, teardownMs } = this.#settings;
    const sent = { request: ++this.#request, domain, op };
    const frame = encodeFrame(header, { ...sent, payload });
    let isDone = false;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      // One more turn of the event loop first: a reply that came while this thread was busy is not late.
      timer = setTimeout(() => setImmediate(() => {
        if (isDone) return;
        const error = new InfraError('TIMEOUT', 'no reply in time');
        void core.stop(error, teardownMs).then(() => reject(error));
      }), Math.max(1, deadline - performance.now()));
    });
    core.hold(true);
    try {
      const size = await Promise.race([core.exchange(frame), late]);
      checkGeneration(generation, this.claimedGeneration(daemon.generation));
      return unwrapReply(header, target.subarray(0, size), sent);
    } finally {
      isDone = true;
      clearTimeout(timer);
      core.hold(false);
    }
  }

  /** Until the program is certainly gone it stays the current one, so no other starts. */
  async #stop(daemon: Daemon, reason: InfraError): Promise<boolean> {
    if (!(await daemon.core.stop(reason, this.#settings.teardownMs))) return false;
    if (this.#daemon === daemon) this.#daemon = undefined;
    return true;
  }
}

/** Every failure of a call, as the typed error it is. Anything else is a defect in an operation's own code. */
export const toTransportError = (error: unknown): TransportError =>
  error instanceof CodecError || error instanceof DomainError ? error : asInfra('CRASH', error);

/** What Effect.tryPromise takes. */
export interface Attempt<O> {
  readonly try: (signal: AbortSignal) => Promise<O>;
  readonly catch: (error: unknown) => TransportError;
}
export const attempt = <I, O>(transport: AsyncTransport, op: Op<I, O>, input: I, options?: CallOptions): Attempt<O> => ({
  try: (signal) => transport.call(op, input, { ...options, signal }),
  catch: toTransportError,
});

/** A layer that owns one transport. build gets what Effect.acquireRelease needs, so this file does not depend on Effect. */
export const toEffectLayer = <Layer>(
  options: AsyncTransportOptions,
  build: (acquire: () => AsyncTransport, release: (transport: AsyncTransport) => Promise<void>) => Layer,
): Layer => build(() => new AsyncTransport(options), (transport) => transport.close());
