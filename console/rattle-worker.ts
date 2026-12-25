// The Worker behind rattle-transport.ts: one program for its whole life. It checks the binary it starts, passes frames through
// without reading them, and ends with its program. The main thread judges the replies and the time.
import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { parentPort, workerData } from 'node:worker_threads';
import { CELL, identity, MAX_FRAME, openBinary, REASON, SANDBOX, STATE, type Order, type Start } from './rattle-transport.ts';

const { control, generation, binary, sha256, ...rest } = workerData as Start;
// A Buffer arrives as a plain Uint8Array over the same memory.
const shared = Buffer.from(rest.shared.buffer);

const show = (state: number) => {
  Atomics.store(control, CELL.generation, generation);
  Atomics.store(control, CELL.state, state);
  Atomics.notify(control, CELL.state);
};

let reason: string | undefined;
/** Only once no program is left. */
const gone = (why: string): never => {
  Atomics.store(control, CELL.reason, shared.write(reason ?? why, REASON));
  show(STATE.gone);
  process.exit();
};
let running: ChildProcess | undefined;
/** The reason counts from now, but is shown when the program has exited and its pipes are closed. */
const end = (why: string) => {
  reason ??= why;
  try {
    // The whole group: while the sandbox starts, its inner process does not yet die with the outer one.
    if (running?.pid !== undefined) process.kill(-running.pid, 'SIGKILL');
  } catch {
    // The group has already ended, and close follows.
  }
};
process.on('uncaughtException', ({ message }) => (running?.pid === undefined ? gone : end)(message.replace(/^Rattle: /, '')));

// The main thread waits for this thread to end, not only for its last word.
Atomics.store(control, CELL.thread, Number(basename(readlinkSync('/proc/thread-self'))));
// The sandbox binds the open file that was checked, so a path that changes meanwhile does not matter.
const { fd, file } = openBinary(binary, sha256);
const program = running = spawn('/usr/bin/bwrap', SANDBOX, { stdio: ['pipe', 'pipe', 'ignore', fd], detached: true }) as ChildProcessByStdio<Writable, Readable, null>;
Atomics.store(control, CELL.pid, program.pid ?? 0);

program.on('error', ({ message }) => { if (program.pid === undefined) gone(message); });
program.on('close', (code, signal) => gone(code === null ? `${signal}` : `exit code ${code}`));
// A program that refuses a request closes the pipe under it; its exit code says why.
program.stdin.on('error', () => {});

let isFirst = true;
/** From the moment a request is read until its whole reply is here. The state is busy sooner, when the memory still has the request. */
let awaiting = false;
let got = 0;
program.stdout.on('data', (chunk: Buffer) => {
  if (reason !== undefined) return;
  if (!awaiting) return end('bytes after the reply');
  if (got + chunk.length > REASON) return end('a reply over 8 MiB');
  chunk.copy(shared, got);
  got += chunk.length;
  if (got < 4) return;
  const size = shared.readUInt32LE(0);
  if (size > MAX_FRAME) return end('a reply over 8 MiB');
  if (got < 4 + size) return;
  // Its bytes could change between the check and the start. From the start on, the system refuses to write to a running program.
  if (isFirst && identity(fd) !== file) return end('the binary changed while it was starting');
  isFirst = false;
  awaiting = false;
  Atomics.store(control, CELL.size, got);
  show(STATE.reply);
});

parentPort!.on('message', (order: Order) => {
  if (order === 'stop') return end('stopped');
  got = 0;
  awaiting = true;
  // A copy: the reply takes the same memory.
  program.stdin.write(Buffer.from(shared.subarray(0, Atomics.load(control, CELL.size))));
});
