// The Worker behind index.ts: one program for its whole life. It reads the manifest, checks the binary and starts exactly the
// bytes it checked. It ends with its program. The main thread judges the replies and the time.
import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { asInfra, errorToText, InfraError, type DomainError } from '../shared/errors.ts';
import { loadVerifiedBinary } from '../shared/manifest.ts';
import { CoreProcess, FRAME_MEMORY } from '../shared/process.ts';
import { CELL, STATE, type Order, type Start } from './protocol.ts';

const { control, generation, digest, settings, ...rest } = workerData as Start;
const memory = Buffer.from(rest.memory);

const show = (state: number) => {
  Atomics.store(control, CELL.generation, generation);
  Atomics.store(control, CELL.state, state);
  Atomics.notify(control, CELL.state);
};
/** Only once no program is left. */
const gone = (error: InfraError | DomainError): never => {
  Atomics.store(control, CELL.reason, memory.write(errorToText(error), FRAME_MEMORY));
  show(STATE.gone);
  process.exit();
};

/** The main thread waits for this thread to end, not only for its last word. */
Atomics.store(control, CELL.thread, Number(basename(readlinkSync('/proc/thread-self'))));

function start(): CoreProcess {
  try {
    const { bytes } = loadVerifiedBinary(settings, digest);
    return new CoreProcess({ bytes, execMode: settings.execMode, header: settings.header, target: memory.subarray(0, FRAME_MEMORY) });
  } catch (error) {
    return gone(asInfra('CRASH', error));
  }
}
const core = start();
Atomics.store(control, CELL.pid, core.pid);
const stop = (reason: InfraError) => void core.stop(reason, settings.teardownMs);
process.on('uncaughtException', (error) => stop(asInfra('CRASH', error)));
void core.closed.then(() => gone(core.failure ?? new InfraError('CRASH', 'the program ended')));

parentPort!.on('message', (order: Order) => {
  if (order === 'stop') return stop(new InfraError('CLOSED', 'stopped'));
  // A copy: the reply takes the same memory.
  const frame = Uint8Array.from(memory.subarray(0, Atomics.load(control, CELL.size)));
  core.exchange(frame).then((size) => {
    Atomics.store(control, CELL.size, size);
    show(STATE.reply);
  }, () => {
    // closed follows, and says why.
  });
});
show(STATE.idle);
