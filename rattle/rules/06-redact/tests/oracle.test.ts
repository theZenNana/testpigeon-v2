// The oracle of domain 06-redact: asks the binary under judgment every question in vectors.jsonl, in the sandbox.
// Started by `rattle/run oracle --domain 06-redact`, which says where that binary is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { after, test } from 'node:test';
import { CodecError, DomainError } from '../../../transports/shared/errors.ts';
import { SyncWorkerTransport, type Op } from '../../../transports/sync-worker/index.ts';
import { decode, encode, operations, type Codec, type Operation } from '../redact_wire/ts/codec.ts';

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
const rules = Object.fromEntries(Object.entries(operations).map(([name, operation]) =>
  [name, ask(operation as Operation<unknown, unknown>)])) as Record<string, Op<never, unknown>>;

/** A text crosses the wire as its UTF-16 units, and stands in vectors.jsonl as a string. */
const toUnits = (value: unknown): unknown =>
  typeof value === 'string' ? Array.from({ length: value.length }, (_, at) => value.charCodeAt(at))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, toUnits(field)]))
  : value;
/** `String.fromCharCode` cuts a larger number down to 16 bits without a word, so every unit is checked first. */
const toChar = (unit: number): string => {
  assert.ok(unit <= 65535, `reply_units: ${unit} is no UTF-16 unit`);
  return String.fromCharCode(unit);
};
const toText = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(toChar).join('')
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, toText(field)]))
  : value;

const vectors = readFileSync(new URL('vectors.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
for (const [at, line] of vectors.entries()) {
  const { rule, input, expected } = JSON.parse(line);
  test(`${rule}, vector ${at + 1}`, () => {
    assert.deepEqual(toText(transport.call(rules[rule], toUnits(input) as never)), expected, `${rule}: vector ${at + 1}, ${line}`);
  });
}

test('every operation has a vector', () => {
  const asked = new Set(vectors.map((line) => JSON.parse(line).rule));
  assert.deepEqual(Object.keys(operations).filter((name) => !asked.has(name)), []);
});

// 65563 is 27, an escape, once JavaScript cuts it down to 16 bits.
for (const name of Object.keys(operations)) {
  test(`${name} refuses a unit above 65535 in each of its texts`, () => {
    const inputs = vectors.map((line) => JSON.parse(line)).filter(({ rule }) => rule === name).map(({ input }) => toUnits(input));
    const whole = inputs.find((input) => Array.isArray(input) || Object.values(input as object).every((field) => field !== null));
    const requests = Array.isArray(whole) ? [[65563]]
      : Object.entries(whole as object).filter(([, field]) => Array.isArray(field)).map(([key]) => ({ ...(whole as object), [key]: [65563] }));
    assert.ok(requests.length > 0, `${name}: no text to ask with`);
    for (const request of requests) {
      assert.throws(() => transport.call(rules[name], request as never),
        (error) => error instanceof DomainError && error.code === 'REFUSED', `${name}: ${JSON.stringify(request)} is not refused`);
    }
  });
}

test('65535 is still a unit', () => {
  assert.deepEqual(transport.call(rules.redact, [65535] as never), [65535]);
});
