// The oracle of domain 10-record: asks the binary under judgment every question in vectors.jsonl, in the sandbox.
// Started by `rattle/run oracle --domain 10-record`, which says where that binary is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { after, test } from 'node:test';
import { CodecError } from '../../../transports/shared/errors.ts';
import { SyncWorkerTransport, type Op } from '../../../transports/sync-worker/index.ts';
import { decode, encode, operations, type Codec, type Operation } from '../record_wire/ts/codec.ts';

const { UNICORN_ORACLE_ROOT: root, UNICORN_ORACLE_BIN: program } = process.env;
if (!root || !program) throw new Error('no binary to judge: start this with `rattle/run oracle`');
const transport = new SyncWorkerTransport({ root, binaryName: basename(program), timeoutMs: 10_000 });
after(() => transport.close());

type Schema = {
  types: { name: string; struct?: { name: string; type: string }[]; enum?: { name: string; type?: string }[] }[];
  operations: { name: string; request: { type: string } }[];
};
const schema: Schema = JSON.parse(readFileSync(new URL('../schema.json', import.meta.url), 'utf8'));
const types = new Map(schema.types.map((it) => [it.name, it]));
const requests = new Map(schema.operations.map(({ name, request }) => [name, request.type]));

/** A value of a vector as the codec takes it: a text as its UTF-8 bytes, an integer of 64 bits as a bigint. */
function toWire(type: string, value: unknown): unknown {
  const [, outer, inner] = /^(Option|Vec)<(.+)>$/.exec(type) ?? [];
  if (outer === 'Option') return value === null ? null : toWire(inner, value);
  if (outer === 'Vec') return (value as unknown[]).map((it) => toWire(inner, it));
  if (type === 'bytes') return new TextEncoder().encode(value as string);
  if (type === 'i64' || type === 'u64') return BigInt(value as number);
  const known = types.get(type);
  if (known?.struct) return Object.fromEntries(known.struct.map(({ name, type }) => [name, toWire(type, (value as Record<string, unknown>)[name])]));
  if (typeof value !== 'object' || value === null) return value;
  const { tag, value: held } = value as { tag: string; value?: unknown };
  const carried = known?.enum?.find(({ name }) => name === tag)?.type;
  return carried ? { tag, value: toWire(carried, held) } : { tag };
}

/** A reply as the vectors write it. */
function toJson(value: unknown): unknown {
  if (value instanceof Uint8Array) return new TextDecoder('utf-8', { fatal: true }).decode(value);
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, it]) => [name, toJson(it)]));
}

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

const vectors = readFileSync(new URL('vectors.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
const asked = new Set<string>();
for (const [at, line] of vectors.entries()) {
  const { rule, input, expected } = JSON.parse(line);
  asked.add(rule);
  test(`${rule}, vector ${at + 1}`, () => {
    const reply = transport.call(rules.get(rule)!, toWire(requests.get(rule)!, input));
    assert.deepEqual(toJson(reply), expected, `${rule}: vector ${at + 1}, ${line}`);
  });
}

test('every rule has a vector', () => {
  assert.deepEqual([...asked].sort(), [...rules.keys()].sort(), 'vectors: a rule has none');
});
