// The oracle of domain 07-result: asks the binary under judgment every question in vectors.jsonl, in the sandbox.
// Started by `rattle/run oracle --domain 07-result`, which says where that binary is.
//
// In a vector `=text` is a text, `#hex` are bytes, `12n` is an integer of 64 bits, and any other string names a variant.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { after, test } from 'node:test';
import { CodecError } from '../../../transports/shared/errors.ts';
import { SyncWorkerTransport, type Op } from '../../../transports/sync-worker/index.ts';
import { decode, encode, operations, type Codec, type Operation } from '../result_wire/ts/codec.ts';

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
const rules = new Map(Object.entries(operations).map(([name, operation]) => [name, ask(operation as Operation<unknown, unknown>)]));

/** A value of a vector as the codec takes it. */
function value(_key: string, it: unknown): unknown {
  if (typeof it !== 'string') return it;
  if (it.startsWith('=')) return new TextEncoder().encode(it.slice(1));
  if (it.startsWith('#')) return Uint8Array.from(it.slice(1).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  return /^-?\d+n$/.test(it) ? BigInt(it.slice(0, -1)) : it;
}

const vectors = readFileSync(new URL('vectors.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
const asked = new Set<string>();
for (const [at, line] of vectors.entries()) {
  const { rule } = JSON.parse(line) as { rule: string };
  asked.add(rule);
  test(`${rule}, vector ${at + 1}`, () => {
    const { input, expected } = JSON.parse(line, (key, it) => (key === 'rule' ? it : value(key, it)));
    const operation = rules.get(rule);
    assert.ok(operation, `${rule}: no such operation`);
    assert.deepEqual(transport.call(operation, input), expected, `${rule}: vector ${at + 1}, ${line}`);
  });
}
test('every operation has vectors', () => assert.deepEqual([...rules.keys()].filter((it) => !asked.has(it)), []));
