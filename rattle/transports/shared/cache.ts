// Answers already decoded, in two generations. When the young one is full it replaces the old one, so answers still in use
// move up and there is never a full flush. No caller can change what another one gets.
import { CodecError } from './errors.ts';
import type { HeaderMode } from './codec.ts';

/** Bytes cannot be frozen, so an answer that has some is copied again for every reader. */
interface Frozen<A> {
  readonly value: A;
  readonly hasBytes: boolean;
}

/** A deeply frozen copy. Only what a reply can hold: primitives, plain objects, arrays and Uint8Array. A Map, a Date or a
 * class instance stays mutable when frozen, so it throws. */
export function frozenCopy<A>(value: A): Frozen<A> {
  let hasBytes = false;
  const copy = (it: unknown): unknown => {
    if (it instanceof Uint8Array) {
      hasBytes = true;
      return Uint8Array.from(it);
    }
    if (typeof it === 'function') throw new CodecError('TYPE', 'answer', 'a decoder may not return a function');
    if (typeof it !== 'object' || it === null) return it;
    if (Array.isArray(it)) return Object.freeze(it.map(copy));
    const prototype: unknown = Object.getPrototypeOf(it);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CodecError('TYPE', 'answer', 'a decoder may return only primitives, plain objects, arrays and Uint8Array');
    }
    return Object.freeze(Object.fromEntries(Object.entries(it).map(([key, inner]) => [key, copy(inner)])));
  };
  return { value: copy(value) as A, hasBytes };
}

const decoders = new WeakMap<object, number>();
let decoderCount = 0;
/** Two decoders read the same bytes differently, so each one has its own answers. */
const decoderId = (decode: object): number => {
  const known = decoders.get(decode);
  if (known !== undefined) return known;
  decoders.set(decode, ++decoderCount);
  return decoderCount;
};

export interface CacheKey {
  readonly digest: string;
  readonly header: HeaderMode;
  readonly domain: number;
  readonly op: number;
  readonly decode: object;
  readonly request: Buffer;
}
/** Every part has a fixed alphabet without ':', so two keys are equal only when all their parts are. */
export const keyOf = ({ digest, header, domain, op, decode, request }: CacheKey): string =>
  `${digest}:${header}:${domain}:${op}:${decoderId(decode)}:${request.toString('hex')}`;

interface Entry extends Frozen<unknown> {
  readonly weight: number;
}

export interface CacheLimits {
  /** Answers in one generation. 0 turns the cache off. */
  readonly entries: number;
  /** Weight of one generation: the characters of its keys plus the bytes of its replies. */
  readonly bytes: number;
}

export class TwoGenerationCache {
  readonly #limits: CacheLimits;
  #current = new Map<string, Entry>();
  #previous = new Map<string, Entry>();
  #weight = 0;

  constructor(limits: CacheLimits) {
    this.#limits = limits;
  }

  #put(key: string, entry: Entry): void {
    if (this.#limits.entries < 1 || entry.weight > this.#limits.bytes) return;
    this.#weight -= this.#current.get(key)?.weight ?? 0;
    this.#current.delete(key);
    if (this.#current.size >= this.#limits.entries || this.#weight + entry.weight > this.#limits.bytes) {
      this.#previous = this.#current;
      this.#current = new Map();
      this.#weight = 0;
    }
    this.#current.set(key, entry);
    this.#weight += entry.weight;
  }

  /** undefined for a miss. An answer comes wrapped, because it may itself be undefined. */
  get(key: string): { readonly value: unknown } | undefined {
    let entry = this.#current.get(key);
    if (entry === undefined) {
      entry = this.#previous.get(key);
      if (entry === undefined) return undefined;
      this.#put(key, entry);
    }
    return { value: entry.hasBytes ? frozenCopy(entry.value).value : entry.value };
  }

  /** Keeps a frozen copy and returns what the caller may have. */
  set<A>(key: string, value: A, replyBytes: number): A {
    const { value: kept, hasBytes } = frozenCopy(value);
    this.#put(key, { value: kept, hasBytes, weight: key.length + replyBytes });
    return hasBytes ? frozenCopy(kept).value : kept;
  }

  get size(): number {
    return this.#current.size + this.#previous.size;
  }
}
