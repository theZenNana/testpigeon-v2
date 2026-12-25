import { SyncWorkerTransport } from '../../transports/sync-worker/index.ts';
import type { TransportAdapter } from '../suite.ts';

class Forged extends SyncWorkerTransport {
  offset = 0;
  protected override claimedGeneration(generation: number): number {
    return generation + this.offset;
  }
}
class Hung extends SyncWorkerTransport {
  protected override workerUrl(): URL {
    return new URL('../fixtures/hung-worker.ts', import.meta.url);
  }
}

export const adapter: TransportAdapter = {
  name: 'sync-worker',
  url: import.meta.url,
  nested: 'refused',
  create(options) {
    const it = new Forged(options);
    return {
      call: async (op, input, callOptions) => it.call(op, input, callOptions),
      nested: (op, input) => it.call(op, input),
      close: async () => it.close(),
      status: () => it.status(),
      forgeGeneration: (offset) => { it.offset = offset; },
    };
  },
  createHung(options) {
    const it = new Hung(options);
    return { call: async (op, input, callOptions) => it.call(op, input, callOptions), close: async () => it.close(), status: () => it.status() };
  },
};
