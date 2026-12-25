// The Worker of sync-worker, except that a request of four bytes 'HANG' makes its thread loop after it was passed on.
import { parentPort, workerData } from 'node:worker_threads';
import { CELL, type Start } from '../../transports/sync-worker/protocol.ts';

const { control, memory } = workerData as Start;
await import('../../transports/sync-worker/worker.ts');
parentPort!.on('message', () => {
  const frame = Buffer.from(memory, 0, Atomics.load(control, CELL.size));
  if (frame.subarray(-4).toString() === 'HANG') for (;;);
});
