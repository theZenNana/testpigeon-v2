// One running program, from its start to the moment it is certainly gone. It is replaced, never repaired: after any failure it
// is killed, and nothing it still says is read.
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertHardened, BINARY_FD, BWRAP, bwrapArgs } from '../../sandbox/host-bwrap/args.ts';
import { protocolError } from './answers.ts';
import { decodeLength, LENGTH_BYTES, MAX_FRAME_BYTES, type HeaderMode } from './codec.ts';
import { asInfra, DomainError, InfraError } from './errors.ts';
import { below, isRunning } from './proc.ts';
import type { ExecMode } from './types.ts';

/** The program's exit code for a request no rule accepts. */
const REFUSED = 2;
const STDERR_TAIL = 512;
/** The memory one frame needs. */
export const FRAME_MEMORY = LENGTH_BYTES + MAX_FRAME_BYTES;

export interface Start {
  readonly bytes: Buffer;
  readonly execMode: ExecMode;
  readonly header: HeaderMode;
  /** Where replies are written, FRAME_MEMORY long. */
  readonly target: Buffer;
}

function launch(bytes: Buffer, execMode: ExecMode): ChildProcess {
  const stdio: StdioOptions = ['pipe', 'pipe', 'pipe'];
  // Its own process group, so that one signal reaches the sandbox and the program while the sandbox is still starting.
  const options = { stdio, env: {}, detached: true };
  if (execMode === 'direct-fixture') {
    // The script comes from the verified bytes too, not from the file.
    return spawn(process.execPath, ['--input-type=module', '--eval', bytes.toString()], options);
  }
  const args = bwrapArgs();
  assertHardened(args);
  stdio[BINARY_FD] = 'pipe';
  const child = spawn(BWRAP, args, options);
  const binary = child.stdio[BINARY_FD] as Socket;
  // When bwrap ends early, its exit says why.
  binary.on('error', () => {});
  binary.end(bytes);
  return child;
}

export class CoreProcess {
  /** 0 when it never started. */
  readonly pid: number;
  /** Resolves once the sandbox has exited, nobody holds its pipes, and no process that ran inside it is left. */
  readonly closed: Promise<void>;
  readonly #child: ChildProcess;
  readonly #start: Start;
  #failure: InfraError | DomainError | undefined;
  /** Its pipes are closed, so its number may soon belong to another process. */
  #hasEnded = false;
  #isClosed = false;
  /** The processes in the sandbox. The system collects them, not this process, so their end has no event. */
  #inside: readonly number[] = [];
  #got = 0;
  #waiting: { resolve: (size: number) => void; reject: (error: Error) => void } | undefined;
  #stderr = '';

  constructor(start: Start) {
    this.#start = start;
    try {
      this.#child = launch(start.bytes, start.execMode);
    } catch (error) {
      throw asInfra('BWRAP_ERROR', error);
    }
    const child = this.#child;
    this.pid = child.pid ?? 0;
    this.closed = new Promise((resolve) => {
      const close = async (code: number | null, signal: string | null) => {
        this.#hasEnded = true;
        this.#failure ??= this.#exitError(code, signal);
        while (this.#inside.some(isRunning)) await sleep(1);
        this.#isClosed = true;
        this.#waiting?.reject(this.#failure);
        this.#waiting = undefined;
        resolve();
      };
      child.on('error', (error) => {
        this.#failure ??= new InfraError('BWRAP_ERROR', error.message, { cause: error });
        // Without a process there is no close event to wait for.
        if (child.pid === undefined) void close(null, null);
      });
      child.on('close', (code, signal) => void close(code, signal));
    });
    // A program that ends closes the pipe under a request. The close event says why.
    child.stdin!.on('error', () => {});
    child.stdout!.on('error', () => {});
    child.stderr!.on('error', () => {});
    child.stderr!.on('data', (chunk: Buffer) => { this.#stderr = (this.#stderr + chunk.toString()).slice(-STDERR_TAIL); });
    child.stdout!.on('data', (chunk: Buffer) => this.#read(chunk));
  }

  get isAlive(): boolean {
    return this.#failure === undefined;
  }
  /** Why it ended. Set for certain once closed has resolved. */
  get failure(): InfraError | DomainError | undefined {
    return this.#failure;
  }

  #exitError(code: number | null, signal: string | null): InfraError | DomainError {
    if (code === REFUSED && this.#waiting && this.#got === 0) return new DomainError('REFUSED', 'no rule accepts this request');
    const how = `${code === null ? String(signal) : `exit code ${code}`}${this.#got > 0 && this.#waiting ? ' in the middle of a reply' : ''}`;
    const why = this.#stderr.trim();
    const isSandbox = this.#start.execMode === 'bwrap' && code === 1 && /^bwrap: /m.test(why);
    return new InfraError(isSandbox ? 'BWRAP_ERROR' : 'CRASH', why === '' ? how : `${how}. ${why}`);
  }

  #read(chunk: Buffer): void {
    if (this.#failure) return;
    if (!this.#waiting) return this.#fail(new InfraError('PROTOCOL', 'bytes nobody asked for'));
    const { target, header } = this.#start;
    chunk.copy(target, this.#got);
    this.#got += chunk.length;
    if (this.#got < LENGTH_BYTES) return;
    let size: number;
    try {
      size = LENGTH_BYTES + decodeLength(target.subarray(0, LENGTH_BYTES), header);
    } catch (error) {
      return this.#fail(protocolError(error));
    }
    if (this.#got > size) return this.#fail(new InfraError('PROTOCOL', 'bytes after the reply'));
    if (this.#got < size) return;
    this.#look();
    this.#waiting.resolve(size);
    this.#waiting = undefined;
  }

  /** Once is enough: the program starts no process of its own. */
  #look(): void {
    if (this.#inside.length === 0 && this.#start.execMode === 'bwrap') this.#inside = below(this.pid);
  }

  #fail(error: InfraError): void {
    this.#failure ??= error;
    if (this.#hasEnded || this.pid === 0) return;
    this.#look();
    try {
      process.kill(-this.pid, 'SIGKILL');
    } catch {
      // The group has already ended, and close follows.
    }
  }

  /** Sends one frame. Resolves with the size of the whole reply in target. Rejects only once the program is gone. */
  exchange(frame: Uint8Array): Promise<number> {
    return new Promise((resolve, reject) => {
      if (this.#isClosed) return reject(this.#failure);
      this.#got = 0;
      this.#waiting = { resolve, reject };
      if (!this.#failure) this.#child.stdin!.write(frame);
    });
  }

  /** Kills the program for this reason and waits. False when it is not certainly gone after waitMs. */
  async stop(reason: InfraError, waitMs: number): Promise<boolean> {
    this.#fail(reason);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
    await Promise.race([this.closed, late]);
    clearTimeout(timer);
    return this.#isClosed;
  }

  /** Whether a running program keeps this process from ending. */
  hold(isHeld: boolean): void {
    // A closed socket would keep one more listener for each call. The one of the binary closes once it is written.
    const sockets = (this.#child.stdio as (Socket | null)[]).filter((it) => it !== null && !it.destroyed);
    for (const it of [this.#child, ...sockets]) {
      if (isHeld) it?.ref();
      else it?.unref();
    }
  }
}
