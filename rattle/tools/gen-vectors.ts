#!/usr/bin/env node
/**
 * Writes the vectors of a domain from its schema.json and a reference oracle, or compares that oracle with a port of it.
 * The same schema, options and seed always give the same inputs.
 *
 *   gen-vectors.ts --schema schema.json --oracle ref.ts [--out vectors.jsonl]        adds the missing vectors, or prints them
 *   gen-vectors.ts --schema schema.json --oracle ref.ts --candidate new.ts [--out ..]  compares two modules
 *   gen-vectors.ts --schema schema.json --oracle ref.ts --bin <binary> [--out ..]    compares with a binary, in the sandbox
 *   gen-vectors.ts --schema schema.json --inputs-only [--out inputs.jsonl]           only the inputs
 *
 *   --max-boundary N   at most N boundary cases per operation (256)
 *   --max-length N     the longest list or byte string that is generated (1024)
 *   --random N         N more random inputs per operation (0), from --seed <int> (1)
 *   --threshold op.field=50,100   also v-1, v and v+1 for each value, or the next float on each side for a score. Repeatable.
 *                      An Option or a Vec adds nothing to the path, and a variant adds its name: `advance.state.open_items`.
 *                      A request that is itself a number has the path `op`
 *   --thresholds F     a JSON file with the same, { "op.field": [50, 100] }
 *
 * An oracle module exports `evaluate(opName, input)`, which may be async. Its values are the ones of the generated TypeScript
 * codec: bigint for u64, i64 and i128, number for a score, Uint8Array for bytes, null for an absent Option. In the vectors a
 * score is { "$bits": "0x..." }, bytes are a list of numbers, and large integers are plain JSON integers.
 *
 * --out only ever grows: every line in it stays as it is, and an oracle that contradicts one writes nothing.
 * In a comparison the first mismatch of each operation is shrunk until no simpler input fails, and goes to --out if given.
 * Exit codes: 0 done or no mismatch, 1 mismatch, 2 bad arguments, an oracle without an answer, or failed infrastructure.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CodecError, InfraError } from '../transports/shared/errors.ts';
import { SyncWorkerTransport, type Op } from '../transports/sync-worker/index.ts';
import { compareVectors } from './check-pr.ts';
import { generate, readSchema } from './gen-wire.ts';
import { regular } from './kit-sync.ts';

type Schema = ReturnType<typeof readSchema>;
type Operation = Schema['operations'][number];
type Def = Schema['defs'][number];
type Ty = Operation['request'];
type Prim = Extract<Ty, { is: 'prim' }>['name'];
type Evaluate = (rule: string, input: unknown) => unknown;
export type Thresholds = Record<string, ReadonlyArray<number | bigint>>;
export interface Options {
  readonly maxBoundary?: number;
  readonly maxLength?: number;
  readonly random?: number;
  readonly seed?: number;
  readonly thresholds?: Thresholds;
}

// ---- Values and their JSON

const defOf = (schema: Schema, name: string): Def => schema.defs.find((it) => it.name === name)!;
const isPlain = (def: Extract<Def, { is: 'enum' }>) => def.variants.every((it) => !it.type);
function holdsList(schema: Schema, type: Ty): boolean {
  if (type.is === 'named') {
    const def = defOf(schema, type.name);
    return (def.is === 'struct' ? def.fields : def.variants).some((it) => it.type !== undefined && holdsList(schema, it.type));
  }
  return type.is === 'option' ? holdsList(schema, type.of) : type.is !== 'prim';
}
const isBig = (prim: Prim) => prim === 'u64' || prim === 'i64' || prim === 'i128';

const view = new DataView(new ArrayBuffer(8));
const bitsOf = (score: number): bigint => (view.setFloat64(0, score), view.getBigUint64(0));
const scoreOf = (bits: bigint): number => (view.setBigUint64(0, bits), view.getFloat64(0));

/** JSON whose large integers stay exact, as bigints. */
export const parseJson = (text: string): any =>
  JSON.parse(text, (_key, value, context: { source: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source) ? BigInt(context.source) : value);

/** A valid value as a line of a vector holds it. */
function toJson(schema: Schema, type: Ty, value: any): unknown {
  switch (type.is) {
    case 'prim':
      if (type.name === 'score') return { $bits: `0x${bitsOf(value).toString(16)}` };
      return isBig(type.name) ? JSON.rawJSON(String(value)) : value;
    case 'bytes': return [...value];
    case 'option': return value === null ? null : toJson(schema, type.of, value);
    case 'vec': return value.map((it: unknown) => toJson(schema, type.of, it));
    case 'named': {
      const def = defOf(schema, type.name);
      if (def.is === 'struct') return Object.fromEntries(def.fields.map((it) => [it.name, toJson(schema, it.type, value[it.name])]));
      const held = def.variants.find((it) => it.name === value.tag)?.type;
      return held ? { tag: value.tag, value: toJson(schema, held, value.value) } : value;
    }
  }
}

/** The value in a line of a vector. What does not have the shape of its type is left as it is, for the codec to refuse. */
function fromJson(schema: Schema, type: Ty, json: any): unknown {
  switch (type.is) {
    case 'prim':
      if (type.name === 'score') return /^(0x)?[0-9a-f]{1,16}$/i.test(json?.$bits) ? scoreOf(BigInt(`0x${json.$bits.replace(/^0x/i, '')}`)) : json;
      return isBig(type.name) && Number.isSafeInteger(json) ? BigInt(json) : json;
    case 'bytes': return Array.isArray(json) && json.every((it) => Number.isInteger(it) && it >= 0 && it <= 255) ? Uint8Array.from(json) : json;
    case 'option': return json === null ? null : fromJson(schema, type.of, json);
    case 'vec': return Array.isArray(json) ? json.map((it) => fromJson(schema, type.of, it)) : json;
    case 'named': {
      if (typeof json !== 'object' || json === null) return json;
      const def = defOf(schema, type.name);
      if (def.is === 'struct') {
        const own = def.fields.filter((it) => Object.hasOwn(json, it.name));
        return { ...json, ...Object.fromEntries(own.map((it) => [it.name, fromJson(schema, it.type, json[it.name])])) };
      }
      const held = def.variants.find((it) => it.name === json.tag)?.type;
      return held && Object.hasOwn(json, 'value') ? { ...json, value: fromJson(schema, held, json.value) } : json;
    }
  }
}

// ---- The codec that gen-wire writes

interface Codec {
  readonly encode: (codec: unknown, value: unknown) => Uint8Array;
  readonly decode: (codec: unknown, payload: Uint8Array) => unknown;
  readonly operations: Record<string, { readonly request: unknown; readonly reply: unknown }>;
}
export interface Domain { readonly schema: Schema; readonly codec: Codec }

/** The schema with the codec made from it now, so a stale one on disk judges nothing. */
export async function loadDomain(text: string): Promise<Domain> {
  const schema = readSchema(text);
  const script = stripTypeScriptTypes(generate(schema).get('ts/codec.ts')!);
  return { schema, codec: await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`) };
}

/** The one text of a request or a reply, after the round trip through the codec said that it is valid. */
function textOf({ schema, codec }: Domain, operation: Operation, side: 'request' | 'reply', value: unknown): string {
  const own = codec.operations[operation.name]![side];
  const back = codec.decode(own, codec.encode(own, value));
  // A request keeps its -0, which the codec writes as 0: the old rules may tell them apart. A reply is what the wire carries.
  return JSON.stringify(toJson(schema, operation[side], side === 'request' ? value : back));
}

// ---- Inputs

/** The default comes first: it stands in every other field while one is tried. */
const EDGES: Readonly<Record<Prim, ReadonlyArray<boolean | number | bigint>>> = {
  u8: [0, 1, 127, 128, 254, 255],
  bool: [false, true],
  u32: [0, 1, 2147483647, 4294967295],
  u64: [0n, 1n, 9007199254740991n, 9007199254740992n, 18446744073709551615n],
  i64: [0n, -1n, 1n, -(1n << 63n), (1n << 63n) - 1n],
  i128: [0n, -1n, 1n, -(1n << 127n), (1n << 127n) - 1n],
  // The last two are the smallest positive number and the largest one below 1.
  score: [0, -0, 0.5, 1, Number.MIN_VALUE, 1 - Number.EPSILON / 2],
};
function rangeOf(prim: Prim): { min: bigint; max: bigint } {
  const all = EDGES[prim].map(BigInt);
  return { min: all.reduce((a, b) => (a < b ? a : b)), max: all.reduce((a, b) => (a > b ? a : b)) };
}

/** The next float above or below a score. */
const nextScore = (score: number, step: 1 | -1): number =>
  score === 0 ? step * Number.MIN_VALUE : scoreOf(bitsOf(score) + (score > 0 === step > 0 ? 1n : -1n));

function around(prim: Prim, raw: number | bigint, path: string): ReadonlyArray<number | bigint> {
  const refuse = () => { throw new Error(`threshold ${path}=${raw}: not a value of ${prim}`); };
  if (prim === 'bool') return refuse();
  if (prim === 'score') {
    const score = Number(raw);
    return Number.isFinite(score) ? [nextScore(score, -1), score, nextScore(score, 1)].filter(Number.isFinite) : refuse();
  }
  if (typeof raw === 'number' && !Number.isInteger(raw)) return refuse();
  const [at, { min, max }] = [BigInt(raw), rangeOf(prim)];
  if (at < min || at > max) return refuse();
  return [at - 1n, at, at + 1n].filter((it) => it >= min && it <= max).map((it) => (isBig(prim) ? it : Number(it)));
}

/** One from each list in turn, so that a cut at any place leaves something of all of them. */
function* inTurn<T>(lists: ReadonlyArray<ReadonlyArray<T>>): Generator<T> {
  for (let at = 0; lists.some((it) => at < it.length); at++) for (const it of lists) if (at < it.length) yield it[at]!;
}

const isPrime = (n: number) => { for (let d = 2; d * d <= n; d++) if (n % d === 0) return false; return n > 1; };

/** Which value each field takes, best first: the defaults, then one field changed at a time, then everything if that is at most
 * `cap` rows, otherwise every pair of values of any two fields. */
export function* combinations(sizes: ReadonlyArray<number>, cap: number): Generator<ReadonlyArray<number>> {
  const defaults = sizes.map(() => 0);
  yield defaults;
  yield* inTurn(sizes.map((size, field) => Array.from({ length: size - 1 }, (_, at) => defaults.with(field, at + 1))));
  const product = sizes.reduce((a, b) => a * b, 1);
  if (product <= cap) {
    for (let row = 0; row < product; row++) {
      let left = row;
      yield sizes.map((size) => { const at = left % size; left = (left - at) / size; return at; });
    }
    return;
  }
  // Modulo a prime, two lines x + field * y of different fields meet in exactly one (x, y), so p * p rows have every pair.
  let p = Math.max(sizes.length, ...sizes);
  while (!isPrime(p)) p++;
  for (let y = 0; y < p; y++) for (let x = 0; x < p; x++) yield sizes.map((size, field) => ((x + field * y) % p) % size);
}

/** mulberry32: 32 bits of state are enough for test inputs, and the sequence is the same everywhere. */
function randomOf(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest().readUInt32LE();
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let it = Math.imul(state ^ (state >>> 15), state | 1);
    it ^= it + Math.imul(it ^ (it >>> 7), it | 61);
    return ((it ^ (it >>> 14)) >>> 0) / 2 ** 32;
  };
}

export interface Case { readonly operation: Operation; readonly input: unknown; readonly text: string }

/** The inputs of every operation, each once: the boundary cases, then the random ones. `notes` says what a limit left out. */
export function inputsOf(domain: Domain, options: Options = {}): { cases: ReadonlyArray<Case>; notes: ReadonlyArray<string> } {
  const { schema } = domain;
  const { maxBoundary = 256, maxLength = 1024, random = 0, seed = 1, thresholds = {} } = options;
  const notes = new Set<string>();
  const leaves = new Map<string, ReadonlyArray<unknown>>();

  const leaf = (prim: Prim, path: string): ReadonlyArray<unknown> => {
    const known = leaves.get(path);
    if (known) return known;
    const extra = Object.hasOwn(thresholds, path) ? thresholds[path]!.flatMap((it) => around(prim, it, path)) : [];
    const all: Array<unknown> = [...EDGES[prim]];
    // Object.is, because a Set takes -0 for 0.
    for (const it of extra) if (!all.some((one) => Object.is(one, it))) all.push(it);
    leaves.set(path, all);
    return all;
  };
  const longestOf = (max: number, path: string) => {
    if (max > maxLength) notes.add(`${path}: no list is longer than ${maxLength}, and the schema allows ${max}; see --max-length`);
    return Math.min(max, maxLength);
  };

  /** At most maxBoundary values of a type, the most useful first. */
  const boundary = (type: Ty, path: string): ReadonlyArray<unknown> => {
    const out: Array<unknown> = [];
    for (const it of allOf(type, path)) {
      if (out.length === maxBoundary) {
        notes.add(`${path}: cut at ${maxBoundary} boundary cases; see --max-boundary`);
        break;
      }
      out.push(it);
    }
    return out;
  };
  function* allOf(type: Ty, path: string): Generator<unknown> {
    switch (type.is) {
      case 'prim': return yield* leaf(type.name, path);
      case 'bytes': {
        for (const it of allOf({ is: 'vec', of: { is: 'prim', name: 'u8' }, max: type.max }, path)) yield Uint8Array.from(it as number[]);
        return;
      }
      case 'option': {
        const held = boundary(type.of, path);
        yield null;
        return yield* held;
      }
      case 'vec': {
        const [items, longest] = [boundary(type.of, path), longestOf(type.max, path)];
        // Items with lists of their own would multiply the lengths, so only the default one, with empty lists, is repeated.
        const fill = holdsList(schema, type.of) ? items.slice(0, 1) : items;
        yield [];
        yield [items[0]];
        if (longest > 2) yield Array.from({ length: longest }, (_, at) => fill[at % fill.length]);
        if (longest > 1) yield [items[0], items[1 % items.length]];
        for (const it of items.slice(1)) yield [it];
        return;
      }
      case 'named': {
        const def = defOf(schema, type.name);
        if (def.is === 'enum') {
          const plain = isPlain(def);
          return yield* inTurn(def.variants.map((it): unknown[] =>
            it.type ? boundary(it.type, `${path}.${it.name}`).map((value) => ({ tag: it.name, value })) : [plain ? it.name : { tag: it.name }]));
        }
        const values = def.fields.map((it) => boundary(it.type, `${path}.${it.name}`));
        const seen = new Set<string>();
        for (const row of combinations(values.map((it) => it.length), maxBoundary)) {
          if (seen.has(row.join())) continue;
          seen.add(row.join());
          yield Object.fromEntries(def.fields.map((it, field) => [it.name, values[field]![row[field]!]]));
        }
      }
    }
  }

  const anyOf = (next: () => number) => {
    const below = (count: number) => Math.floor(next() * count);
    const word = () => BigInt(below(2 ** 32));
    const any = (type: Ty, path: string): unknown => {
      switch (type.is) {
        case 'prim': {
          const edges = leaf(type.name, path);
          if (type.name === 'bool' || below(4) === 0) return edges[below(edges.length)];
          if (type.name === 'score') return next();
          // First how many bits, then which ones: a small number is as likely as a large one.
          const { min, max } = rangeOf(type.name);
          const bits = below(max.toString(2).length + 1);
          const size = BigInt.asUintN(bits, (word() << 96n) | (word() << 64n) | (word() << 32n) | word());
          const value = min < 0n && below(2) === 0 ? -size : size;
          return isBig(type.name) ? value : Number(value);
        }
        case 'bytes': return Uint8Array.from({ length: below(Math.min(type.max, maxLength, 32) + 1) }, () => below(256));
        case 'option': return below(4) === 0 ? null : any(type.of, path);
        case 'vec': return Array.from({ length: below(Math.min(type.max, maxLength, 8) + 1) }, () => any(type.of, path));
        case 'named': {
          const def = defOf(schema, type.name);
          if (def.is === 'struct') return Object.fromEntries(def.fields.map((it) => [it.name, any(it.type, `${path}.${it.name}`)]));
          const it = def.variants[below(def.variants.length)]!;
          if (isPlain(def)) return it.name;
          return it.type ? { tag: it.name, value: any(it.type, `${path}.${it.name}`) } : { tag: it.name };
        }
      }
    };
    return any;
  };

  const cases = schema.operations.flatMap((operation) => {
    const { name, request } = operation;
    const own = new Map<string, Case>();
    const add = (input: unknown) => {
      let text: string;
      try {
        text = textOf(domain, operation, 'request', input);
      } catch (error) {
        // The only limit of the wire that a schema may pass. Anything else refused is a fault of this tool.
        if ((error as { detail?: string }).detail !== 'the message exceeds 8 MiB') throw error;
        notes.add(`${name}: an input too long for a frame is left out`);
        return;
      }
      if (!own.has(text)) own.set(text, { operation, input, text });
    };
    boundary(request, name).forEach(add);
    const target = own.size + random;
    const any = anyOf(randomOf(`${seed}/${name}`));
    for (let tries = 0; own.size < target && tries < random * 20; tries++) add(any(request, name));
    if (own.size < target) notes.add(`${name}: only ${random - (target - own.size)} of ${random} random inputs are new`);
    return [...own.values()];
  });
  const lost = Object.keys(thresholds).filter((path) => !leaves.has(path));
  if (lost.length > 0) throw new Error(`threshold ${lost.join(', ')}: no such number in a request; the numbers are ${[...leaves.keys()].join(', ')}`);
  return { cases, notes: [...notes] };
}

// ---- Shrinking

const towardsZero = function* (value: bigint): Generator<bigint> {
  for (let step = value; step !== 0n; step /= 2n) yield value - step;
};

function simplest(schema: Schema, type: Ty): unknown {
  switch (type.is) {
    case 'prim': return EDGES[type.name][0];
    case 'bytes': return new Uint8Array();
    case 'option': return null;
    case 'vec': return [];
    case 'named': {
      const def = defOf(schema, type.name);
      if (def.is === 'struct') return Object.fromEntries(def.fields.map((it) => [it.name, simplest(schema, it.type)]));
      const it = def.variants[0]!;
      return isPlain(def) ? it.name : it.type ? { tag: it.name, value: simplest(schema, it.type) } : { tag: it.name };
    }
  }
}

/** The values one step simpler, the simplest first. A chain of steps always ends. */
function* simpler(schema: Schema, type: Ty, value: any): Generator<unknown> {
  switch (type.is) {
    case 'prim': {
      if (type.name === 'bool') {
        if (value) yield false;
      } else if (type.name === 'score') {
        // The bits without the sign are in the order of the numbers, so the search ends at the first float that fails.
        const bits = bitsOf(value);
        const size = BigInt.asUintN(63, bits);
        if (size !== bits) yield scoreOf(size);
        for (const it of towardsZero(size)) yield scoreOf(it | (bits - size));
      } else {
        const whole = BigInt(value);
        const back = (it: bigint) => (isBig(type.name) ? it : Number(it));
        for (const it of towardsZero(whole)) yield back(it);
        if (whole < 0n && -whole <= rangeOf(type.name).max) yield back(-whole);
      }
      return;
    }
    case 'bytes': {
      for (const it of simpler(schema, { is: 'vec', of: { is: 'prim', name: 'u8' }, max: type.max }, [...value])) yield Uint8Array.from(it as number[]);
      return;
    }
    case 'option': {
      if (value === null) return;
      yield null;
      return yield* simpler(schema, type.of, value);
    }
    case 'vec': {
      for (let size = value.length; size > 0; size = Math.floor(size / 2)) {
        for (let at = 0; at < value.length; at += size) yield value.toSpliced(at, size);
      }
      for (const [at, item] of value.entries()) for (const it of simpler(schema, type.of, item)) yield value.with(at, it);
      return;
    }
    case 'named': {
      const def = defOf(schema, type.name);
      if (def.is === 'struct') {
        for (const field of def.fields) for (const it of simpler(schema, field.type, value[field.name])) yield { ...value, [field.name]: it };
        return;
      }
      const plain = isPlain(def);
      const now = def.variants.findIndex((it) => it.name === (plain ? value : value.tag));
      for (const it of def.variants.slice(0, now)) yield plain ? it.name : it.type ? { tag: it.name, value: simplest(schema, it.type) } : { tag: it.name };
      const held = def.variants[now]!.type;
      if (held) for (const it of simpler(schema, held, value.value)) yield { ...value, value: it };
    }
  }
}

/** An input that still fails, while none of the simpler ones next to it does. */
export async function shrink(schema: Schema, type: Ty, input: unknown, fails: (input: unknown) => Promise<boolean>): Promise<unknown> {
  search: for (;;) {
    for (const it of simpler(schema, type, input)) {
      if (await fails(it)) {
        input = it;
        continue search;
      }
    }
    return input;
  }
}

// ---- Oracles

const wordsOf = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** The answer of the reference. Without one there is nothing to record or to compare with. */
async function referenceAnswer(domain: Domain, operation: Operation, evaluate: Evaluate, input: unknown): Promise<string> {
  try {
    // A copy: an oracle that changes its input must not change the vector.
    return textOf(domain, operation, 'reply', await evaluate(operation.name, structuredClone(input)));
  } catch (error) {
    throw new Error(`${operation.name}: the reference has no valid answer for ${textOf(domain, operation, 'request', input)}: ${wordsOf(error)}`, { cause: error });
  }
}

/** The answer of the port. A throw is one too, unless the program or its sandbox failed. */
async function candidateAnswer(domain: Domain, operation: Operation, evaluate: Evaluate, input: unknown): Promise<string> {
  try {
    return textOf(domain, operation, 'reply', await evaluate(operation.name, structuredClone(input)));
  } catch (error) {
    if (error instanceof InfraError) throw new Error(`INFRA_ERROR: ${operation.name}: ${textOf(domain, operation, 'request', input)}: ${error.message}`, { cause: error });
    return `no valid answer, ${wordsOf(error)}`;
  }
}

export interface Mismatch { readonly operation: Operation; readonly first: string; readonly input: string; readonly reference: string; readonly candidate: string }

/** The first mismatch of each operation, shrunk. */
export async function compare(domain: Domain, cases: ReadonlyArray<Case>, reference: Evaluate, candidate: Evaluate): Promise<ReadonlyArray<Mismatch>> {
  const found = new Map<string, Mismatch>();
  for (const { operation, input, text } of cases) {
    if (found.has(operation.name)) continue;
    const ask = async (it: unknown) => ({ reference: await referenceAnswer(domain, operation, reference, it), candidate: await candidateAnswer(domain, operation, candidate, it) });
    const answers = await ask(input);
    if (answers.reference === answers.candidate) continue;
    const least = await shrink(domain.schema, operation.request, input, async (it) => {
      let expected: string;
      try {
        expected = await referenceAnswer(domain, operation, reference, it);
      } catch {
        // Not a counterexample, and the one found before stands.
        return false;
      }
      return expected !== (await candidateAnswer(domain, operation, candidate, it));
    });
    found.set(operation.name, { operation, first: text, input: textOf(domain, operation, 'request', least), ...(await ask(least)) });
  }
  return [...found.values()];
}

async function loadOracle(path: string): Promise<Evaluate> {
  const { evaluate } = await import(pathToFileURL(resolve(path)).href);
  if (typeof evaluate !== 'function') throw new Error(`${path}: does not export evaluate(opName, input)`);
  return evaluate;
}

/** The binary behind the transport of production, in a temporary root shaped like the installed one, as tools/oracle.sh does. */
function openBinary({ schema, codec }: Domain, path: string): { evaluate: Evaluate; close: () => void } {
  const bytes = read(path);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const root = mkdtempSync(join(tmpdir(), 'gen-vectors-'));
  const bin = join(root, 'bin', digest);
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'core'));
  writeFileSync(join(bin, 'candidate'), bytes);
  chmodSync(join(bin, 'candidate'), 0o555);
  chmodSync(bin, 0o555);
  writeFileSync(join(root, 'core/manifest.sha256'), `${digest}  candidate\n`);
  const transport = new SyncWorkerTransport({ root, binaryName: 'candidate', timeoutMs: 10_000 });
  const ops = new Map(schema.operations.map(({ name, domain, op, kind }): [string, Op<unknown, unknown>] => {
    const { request, reply } = codec.operations[name]!;
    return [name, {
      domain, op, kind, cacheable: false,
      encode: (writer, input) => { for (const byte of codec.encode(request, input)) writer.u8('payload', byte); },
      decode: (reader) => {
        const payload: number[] = [];
        try {
          for (;;) payload.push(reader.u8('payload'));
        } catch (error) {
          if (!(error instanceof CodecError && error.code === 'TRUNCATED')) throw error;
        }
        return codec.decode(reply, Uint8Array.from(payload));
      },
    }];
  }));
  return {
    evaluate: (rule, input) => transport.call(ops.get(rule)!, input),
    close: () => {
      transport.close();
      chmodSync(bin, 0o755);
      rmSync(root, { recursive: true });
    },
  };
}

// ---- Files

/** The content of a regular file that is reached through no symlink. */
function read(path: string): Buffer {
  const found = regular('/', resolve(path).slice(1));
  if (typeof found === 'string') throw new Error(`${path}: ${found}`);
  return found;
}
const textIn = (path: string) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read(path));
/** The text of --out, or nothing if it is not there yet. */
const outText = (path: string) => (regular('/', resolve(path).slice(1)) === 'missing' ? undefined : textIn(path));

// A sibling file first, then a single rename: an interruption never leaves half the vectors.
function write(path: string, text: string): void {
  const next = `${path}.next.${process.pid}`;
  writeFileSync(next, text, { flag: 'wx' });
  renameSync(next, path);
}

export interface Row { readonly operation: Operation; readonly input: string; readonly expected: string }
const lineOf = ({ operation, input, expected }: Row) => `{"rule":${JSON.stringify(operation.name)},"input":${input},"expected":${expected}}\n`;

/** The vectors with the missing rows after them. Throws if a row contradicts a vector, and the judge of the PRs has the last word. */
export function merge(domain: Domain, path: string, before: string, rows: ReadonlyArray<Row>): { text: string; added: number } {
  const known = new Map<string, string | undefined>();
  const operations = new Map(domain.schema.operations.map((it) => [it.name, it]));
  for (const [at, line] of before.split('\n').entries()) {
    if (line.trim() === '') continue;
    let row: any;
    try {
      row = parseJson(line);
    } catch (error) {
      throw new Error(`${path}:${at + 1}: ${wordsOf(error)}`);
    }
    const operation = operations.get(row?.rule);
    if (!operation) continue;
    const own = (side: 'request' | 'reply', json: unknown) => {
      try {
        return textOf(domain, operation, side, fromJson(domain.schema, operation[side], json));
      } catch {
        // A vector that this schema does not describe stays, and no generated row can be the same question.
        return undefined;
      }
    };
    const input = own('request', row.input);
    if (input !== undefined) known.set(`${operation.name} ${input}`, own('reply', row.expected));
  }
  const wrong: string[] = [];
  let [text, added] = [before === '' || before.endsWith('\n') ? before : `${before}\n`, 0];
  for (const row of rows) {
    const question = `${row.operation.name} ${row.input}`;
    if (!known.has(question)) {
      text += lineOf(row);
      added++;
    } else if ((known.get(question) ?? row.expected) !== row.expected) wrong.push(`${question}: ${known.get(question)} is recorded, the reference says ${row.expected}`);
  }
  if (wrong.length > 0) throw new Error(`nothing written: the reference contradicts ${wrong.length} vectors of ${path}\n  ${wrong.slice(0, 10).join('\n  ')}`);
  const { refusals } = compareVectors(path, before, text);
  if (refusals.length > 0) throw new Error(`nothing written: check-pr would refuse ${path}\n  ${refusals.join('\n  ')}`);
  return { text, added };
}

function append(domain: Domain, path: string, rows: ReadonlyArray<Row>): void {
  const before = outText(path);
  const { text, added } = merge(domain, path, before ?? '', rows);
  if (added > 0) write(path, text);
  console.error(`gen-vectors: ${added} new vectors in ${path}, ${rows.length - added} were already there`);
}

// ---- Command line

const USAGE = 'usage: gen-vectors --schema schema.json (--inputs-only | --oracle ref.ts [--candidate new.ts | --bin binary]) [--out vectors.jsonl]';

function integer(name: string, text: string | undefined, min: number): number | undefined {
  if (text === undefined) return undefined;
  const value = /^-?\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`--${name} ${text}: not an integer${min > Number.MIN_SAFE_INTEGER ? ` of at least ${min}` : ''}`);
  return value;
}

function thresholdsOf(file: string | undefined, inline: ReadonlyArray<string>): Thresholds {
  const all = new Map<string, Array<number | bigint>>();
  const add = (path: string, values: unknown) => {
    const isGood = Array.isArray(values) && values.length > 0 && values.every((it) => typeof it === 'number' || typeof it === 'bigint');
    if (!isGood) throw new Error(`threshold ${path}: not a list of numbers`);
    all.set(path, [...(all.get(path) ?? []), ...values]);
  };
  if (file !== undefined) {
    const found = parseJson(textIn(file));
    if (typeof found !== 'object' || found === null || Array.isArray(found)) throw new Error(`${file}: not an object like { "op.field": [50] }`);
    for (const [path, values] of Object.entries(found)) add(path, values);
  }
  for (const it of inline) {
    const [, path, values] = /^([\w.]+)=([-+.\w]+(?:,[-+.\w]+)*)$/.exec(it) ?? [];
    if (path === undefined) throw new Error(`--threshold ${it}: not like op.field=50,100`);
    let list: unknown;
    try {
      list = parseJson(`[${values}]`);
    } catch {
      // `add` says what is wrong.
    }
    add(path, list);
  }
  return Object.fromEntries(all);
}

async function main(): Promise<number> {
  const text = { type: 'string' } as const;
  const { values } = parseArgs({
    options: {
      schema: text, out: text, oracle: text, candidate: text, bin: text, 'inputs-only': { type: 'boolean', default: false },
      random: text, seed: text, 'max-boundary': text, 'max-length': text, thresholds: text, threshold: { type: 'string', multiple: true, default: [] },
    },
  });
  const { schema, out, oracle, candidate, bin, 'inputs-only': inputsOnly } = values;
  const isComparison = candidate !== undefined || bin !== undefined;
  if (schema === undefined || inputsOnly === (oracle !== undefined) || (inputsOnly && isComparison) || (candidate !== undefined && bin !== undefined)) throw new Error(USAGE);

  const domain = await loadDomain(textIn(schema));
  // Refused before any oracle runs, not after.
  const before = out === undefined ? undefined : outText(out);
  if (inputsOnly && before !== undefined) throw new Error(`${out}: exists, and inputs without answers never replace a file`);
  const { cases, notes } = inputsOf(domain, {
    maxBoundary: integer('max-boundary', values['max-boundary'], 1),
    maxLength: integer('max-length', values['max-length'], 1),
    random: integer('random', values.random, 0),
    seed: integer('seed', values.seed, Number.MIN_SAFE_INTEGER),
    thresholds: thresholdsOf(values.thresholds, values.threshold),
  });
  for (const note of notes) console.error(`gen-vectors: note: ${note}`);

  if (inputsOnly) {
    const lines = cases.map(({ operation, text: input }) => `{"rule":${JSON.stringify(operation.name)},"input":${input}}\n`).join('');
    if (out === undefined) process.stdout.write(lines);
    else write(out, lines);
    return 0;
  }

  const reference = await loadOracle(oracle!);
  if (!isComparison) {
    const rows: Row[] = [];
    for (const { operation, input, text: asked } of cases) rows.push({ operation, input: asked, expected: await referenceAnswer(domain, operation, reference, input) });
    if (out === undefined) process.stdout.write(rows.map(lineOf).join(''));
    else append(domain, out, rows);
    return 0;
  }

  const other = bin === undefined ? { evaluate: await loadOracle(candidate!), close: () => {} } : openBinary(domain, bin);
  let found: ReadonlyArray<Mismatch>;
  try {
    found = await compare(domain, cases, reference, other.evaluate);
  } finally {
    other.close();
  }
  for (const it of found) {
    console.log(`MISMATCH ${it.operation.name}\n  first found: ${it.first}\n  input:       ${it.input}\n- reference:   ${it.reference}\n+ candidate:   ${it.candidate}`);
  }
  if (found.length === 0) {
    console.log(`gen-vectors: PASS, ${cases.length} inputs, 0 mismatches`);
    return 0;
  }
  if (out !== undefined) append(domain, out, found.map(({ operation, input, reference: expected }) => ({ operation, input, expected })));
  return 1;
}

if (import.meta.main) {
  // `stripTypeScriptTypes` is still experimental and warns on every run.
  process.removeAllListeners('warning');
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`gen-vectors: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
