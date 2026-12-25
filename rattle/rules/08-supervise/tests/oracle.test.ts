// The oracle of domain 08-supervise: asks the binary under judgment every question in vectors.jsonl, in the sandbox.
// Started by `rattle/run oracle --domain 08-supervise`, which says where that binary is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { after, test } from 'node:test';
import { CodecError } from '../../../transports/shared/errors.ts';
import { SyncWorkerTransport, type Op } from '../../../transports/sync-worker/index.ts';
import { decode, encode, operations, type Codec, type Operation } from '../supervise_wire/ts/codec.ts';

const { UNICORN_ORACLE_ROOT: root, UNICORN_ORACLE_BIN: program } = process.env;
if (!root || !program) throw new Error('no binary to judge: start this with `rattle/run oracle`');
const transport = new SyncWorkerTransport({ root, binaryName: basename(program), timeoutMs: 10_000 });
after(() => transport.close());

/** The operation as the transport takes it. The generated codec writes and reads every byte of the payload. */
function ask<Q, R>({ domain, op, kind, cacheable, request, reply }: Operation<Q, R>): Op<Q, R> {
  return {
    domain, op, kind, cacheable,
    encode: (writer, input) => { for (const byte of encode(request, input)) writer.u8('payload', byte); },
    decode: (reader) => {
      const payload: number[] = [];
      try {
        for (;;) payload.push(reader.u8('payload'));
      } catch (error) {
        if (!(error instanceof CodecError && error.code === 'TRUNCATED')) throw error;
      }
      return decode(reply as Codec<R>, Uint8Array.from(payload));
    },
  };
}
const rules: Record<string, Op<never, unknown>> = Object.fromEntries(
  Object.entries(operations).map(([name, operation]) => [name, ask(operation as Operation<never, unknown>)]),
);

/** A vector writes a string of bytes as {"$": "text"}, or as {"x": "ffd8"} when the bytes are no text. */
const typed = (_: string, value: unknown) => {
  if (value === null || typeof value !== 'object') return value;
  if ('$' in value) return new TextEncoder().encode(value.$ as string);
  return 'x' in value ? Uint8Array.from(Buffer.from(value.x as string, 'hex')) : value;
};

const vectors = readFileSync(new URL('vectors.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
for (const [at, line] of vectors.entries()) {
  const { rule, input, expected } = JSON.parse(line, typed);
  test(`${rule}, vector ${at + 1}`, () => {
    assert.deepEqual(transport.call(rules[rule], input as never), expected, `${rule}: vector ${at + 1}, ${line}`);
  });
}
