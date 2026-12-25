import { AsyncTransport } from '../../transports/async-effect/index.ts';
import type { TransportAdapter } from '../suite.ts';

class Forged extends AsyncTransport {
  offset = 0;
  protected override claimedGeneration(generation: number): number {
    return generation + this.offset;
  }
}

export const adapter: TransportAdapter = {
  name: 'async-effect',
  url: import.meta.url,
  nested: 'queued',
  create(options) {
    const it = new Forged(options);
    return {
      call: (op, input, callOptions) => it.call(op, input, callOptions),
      nested: (op, input) => it.call(op, input),
      close: () => it.close(),
      status: () => it.status(),
      forgeGeneration: (offset) => { it.offset = offset; },
    };
  },
};
