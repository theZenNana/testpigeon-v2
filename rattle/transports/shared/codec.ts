// The bytes the program reads and writes, all little-endian. A frame is [len u32][req u64][domain u8][op u8][payload], and
// len counts everything after itself. legacy-13 has no domain byte. Nothing is coerced: a value of another type or outside
// its range throws, and is never rounded, wrapped or read as 0.
import { CodecError } from './errors.ts';

/** The largest len either side accepts. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const LENGTH_BYTES = 4;
export const DEFAULT_MAX_BATCH_ITEMS = 65_536;

export type HeaderMode = 'v2-14' | 'legacy-13';
/** Bytes before the payload, the length included. */
export const HEADER_BYTES: Readonly<Record<HeaderMode, number>> = Object.freeze({ 'v2-14': 14, 'legacy-13': 13 });
export const maxPayload = (mode: HeaderMode) => MAX_FRAME_BYTES + LENGTH_BYTES - HEADER_BYTES[mode];

const U8_MAX = 0xff;
const U32_MAX = 0xffff_ffff;
const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

const show = (value: unknown) => (typeof value === 'bigint' ? `${value}n` : typeof value === 'string' ? JSON.stringify(value) : String(value));

function whole(field: string, value: unknown, max: number): number {
  if (typeof value !== 'number') throw new CodecError('TYPE', field, `expected a number, got ${typeof value}`);
  if (!Number.isInteger(value)) throw new CodecError('TYPE', field, `${value} is not an integer`);
  if (value < 0 || value > max) throw new CodecError('RANGE', field, `${value} is outside 0..${max}`);
  return value;
}

function big(field: string, value: unknown, min: bigint, max: bigint): bigint {
  if (typeof value !== 'bigint') throw new CodecError('TYPE', field, `expected a bigint, got ${typeof value}`);
  if (value < min || value > max) throw new CodecError('RANGE', field, `${show(value)} is outside ${min}..${max}`);
  return value;
}

export interface CodecLimits {
  readonly maxBytes: number;
  readonly maxBatchItems: number;
}
const DEFAULT_LIMITS: CodecLimits = { maxBytes: maxPayload('v2-14'), maxBatchItems: DEFAULT_MAX_BATCH_ITEMS };

/** Builds a payload field by field. It copies what it is given, so the caller may reuse its buffers at once. */
export class RequestWriter {
  #bytes = Buffer.alloc(256);
  #size = 0;
  readonly #limits: CodecLimits;

  constructor(limits: CodecLimits = DEFAULT_LIMITS) {
    this.#limits = limits;
  }

  /** Makes room and returns where it starts. */
  #take(field: string, size: number): number {
    const at = this.#size;
    const end = at + size;
    if (end > this.#limits.maxBytes) throw new CodecError('FRAME_LIMIT', field, `the request passes ${this.#limits.maxBytes} bytes`);
    if (end > this.#bytes.length) {
      const grown = Buffer.alloc(Math.min(Math.max(end, this.#bytes.length * 2), this.#limits.maxBytes));
      this.#bytes.copy(grown, 0, 0, at);
      this.#bytes = grown;
    }
    this.#size = end;
    return at;
  }

  u8(field: string, value: number): this {
    const it = whole(field, value, U8_MAX);
    // The offset first, here and below: #take may replace #bytes.
    const at = this.#take(field, 1);
    this.#bytes.writeUInt8(it, at);
    return this;
  }

  bool(field: string, value: boolean): this {
    if (typeof value !== 'boolean') throw new CodecError('TYPE', field, `expected a boolean, got ${typeof value}`);
    return this.u8(field, value ? 1 : 0);
  }

  u32(field: string, value: number): this {
    const it = whole(field, value, U32_MAX);
    const at = this.#take(field, 4);
    this.#bytes.writeUInt32LE(it, at);
    return this;
  }

  u64(field: string, value: bigint): this {
    const it = big(field, value, 0n, U64_MAX);
    const at = this.#take(field, 8);
    this.#bytes.writeBigUInt64LE(it, at);
    return this;
  }

  i64(field: string, value: bigint): this {
    const it = big(field, value, I64_MIN, I64_MAX);
    const at = this.#take(field, 8);
    this.#bytes.writeBigInt64LE(it, at);
    return this;
  }

  i128(field: string, value: bigint): this {
    const it = big(field, value, I128_MIN, I128_MAX);
    const at = this.#take(field, 16);
    this.#bytes.writeBigUInt64LE(it & U64_MAX, at);
    this.#bytes.writeBigInt64LE(it >> 64n, at + 8);
    return this;
  }

  /** The IEEE-754 bits of a score, as they are. */
  score(field: string, bits: bigint): this {
    return this.u64(field, bits);
  }

  /** The length as u32, then the bytes. */
  bytes(field: string, value: Uint8Array): this {
    if (!(value instanceof Uint8Array)) throw new CodecError('TYPE', field, `expected a Uint8Array, got ${typeof value}`);
    this.u32(field, value.length);
    const at = this.#take(field, value.length);
    this.#bytes.set(value, at);
    return this;
  }

  /** The number of items as u32, then each item. */
  list<A>(field: string, items: readonly A[], write: (writer: this, item: A, index: number) => void): this {
    if (!Array.isArray(items)) throw new CodecError('TYPE', field, `expected an array, got ${typeof items}`);
    if (items.length > this.#limits.maxBatchItems) {
      throw new CodecError('BATCH_LIMIT', field, `${items.length} items, over ${this.#limits.maxBatchItems}`);
    }
    this.u32(field, items.length);
    // Not forEach: it would skip the holes of a sparse array and send fewer items than announced.
    for (let index = 0; index < items.length; index++) write(this, items[index] as A, index);
    return this;
  }

  finish(): Buffer {
    return this.#bytes.subarray(0, this.#size);
  }
}

/** Reads a payload field by field, in order. Every value is a copy. */
export class ReplyReader {
  readonly #bytes: Buffer;
  readonly #maxBatchItems: number;
  #at = 0;

  constructor(payload: Uint8Array, limits: Pick<CodecLimits, 'maxBatchItems'> = DEFAULT_LIMITS) {
    this.#bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
    this.#maxBatchItems = limits.maxBatchItems;
  }

  #take(field: string, size: number): number {
    const at = this.#at;
    if (size > this.#bytes.length - at) throw new CodecError('TRUNCATED', field, 'the reply ends early');
    this.#at = at + size;
    return at;
  }

  u8(field: string): number {
    return this.#bytes.readUInt8(this.#take(field, 1));
  }

  bool(field: string): boolean {
    const tag = this.u8(field);
    if (tag > 1) throw new CodecError('RANGE', field, `${tag} is not a boolean`);
    return tag === 1;
  }

  u32(field: string): number {
    return this.#bytes.readUInt32LE(this.#take(field, 4));
  }

  u64(field: string): bigint {
    return this.#bytes.readBigUInt64LE(this.#take(field, 8));
  }

  /** For a value that must be a number. Throws where a number would lose digits. */
  u64SafeNumber(field: string): number {
    const value = this.u64(field);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CodecError('RANGE', field, `${value} is over 2^53-1`);
    return Number(value);
  }

  i64(field: string): bigint {
    return this.#bytes.readBigInt64LE(this.#take(field, 8));
  }

  i128(field: string): bigint {
    const at = this.#take(field, 16);
    return (this.#bytes.readBigInt64LE(at + 8) << 64n) | this.#bytes.readBigUInt64LE(at);
  }

  score(field: string): bigint {
    return this.u64(field);
  }

  bytes(field: string): Uint8Array {
    const size = this.u32(field);
    const at = this.#take(field, size);
    return Uint8Array.from(this.#bytes.subarray(at, at + size));
  }

  list<A>(field: string, read: (reader: this, index: number) => A): A[] {
    const count = this.u32(field);
    if (count > this.#maxBatchItems) throw new CodecError('BATCH_LIMIT', field, `${count} items, over ${this.#maxBatchItems}`);
    const items: A[] = [];
    for (let index = 0; index < count; index++) items.push(read(this, index));
    return items;
  }

  /** Throws when the reply has bytes nobody read. */
  end(): void {
    const left = this.#bytes.length - this.#at;
    if (left !== 0) throw new CodecError('TRAILING', 'end', `${left} bytes left in the reply`);
  }
}

export interface FrameHead {
  readonly request: bigint;
  /** Always 0 in legacy-13, which has no place for another. */
  readonly domain: number;
  readonly op: number;
}
export interface Frame extends FrameHead {
  readonly payload: Uint8Array;
}

/** Throws unless the header can carry this domain and operation. */
export function checkRoute(mode: HeaderMode, domain: number, op: number): void {
  whole('domain', domain, mode === 'legacy-13' ? 0 : U8_MAX);
  whole('op', op, U8_MAX);
}

/** Writes the whole frame at the start of target and returns its size. */
export function writeFrame(target: Buffer, mode: HeaderMode, { request, domain, op, payload }: Frame): number {
  checkRoute(mode, domain, op);
  big('request', request, 0n, U64_MAX);
  if (!(payload instanceof Uint8Array)) throw new CodecError('TYPE', 'payload', `expected a Uint8Array, got ${typeof payload}`);
  const head = HEADER_BYTES[mode];
  const length = head - LENGTH_BYTES + payload.length;
  if (length > MAX_FRAME_BYTES) throw new CodecError('FRAME_LIMIT', 'payload', `a frame of ${length} bytes, over ${MAX_FRAME_BYTES}`);
  target.writeUInt32LE(length, 0);
  target.writeBigUInt64LE(request, LENGTH_BYTES);
  if (mode === 'v2-14') target.writeUInt8(domain, head - 2);
  target.writeUInt8(op, head - 1);
  target.set(payload, head);
  return head + payload.length;
}

export function encodeFrame(mode: HeaderMode, frame: Frame): Buffer {
  const size = HEADER_BYTES[mode] + (frame.payload instanceof Uint8Array ? Math.min(frame.payload.length, MAX_FRAME_BYTES) : 0);
  const target = Buffer.alloc(size);
  writeFrame(target, mode, frame);
  return target;
}

/** The len a frame announces in its first four bytes. */
export function decodeLength(head: Buffer, mode: HeaderMode): number {
  if (head.length < LENGTH_BYTES) throw new CodecError('TRUNCATED', 'length', 'the frame ends early');
  const length = head.readUInt32LE(0);
  if (length > MAX_FRAME_BYTES) throw new CodecError('FRAME_LIMIT', 'length', `a frame of ${length} bytes, over ${MAX_FRAME_BYTES}`);
  if (length < HEADER_BYTES[mode] - LENGTH_BYTES) throw new CodecError('TRUNCATED', 'length', `${length} bytes do not hold a header`);
  return length;
}

/** One whole frame and nothing after it. The payload is a copy. */
export function decodeFrame(mode: HeaderMode, frame: Buffer): Frame {
  const end = LENGTH_BYTES + decodeLength(frame, mode);
  if (frame.length < end) throw new CodecError('TRUNCATED', 'payload', 'the frame ends early');
  if (frame.length > end) throw new CodecError('TRAILING', 'payload', `${frame.length - end} bytes after the frame`);
  const head = HEADER_BYTES[mode];
  return {
    request: frame.readBigUInt64LE(LENGTH_BYTES),
    domain: mode === 'v2-14' ? frame.readUInt8(head - 2) : 0,
    op: frame.readUInt8(head - 1),
    payload: Uint8Array.from(frame.subarray(head)),
  };
}

/** The payload of the reply to this request. Throws when the reply is for another one. */
export function decodeReply(mode: HeaderMode, frame: Buffer, sent: FrameHead): Uint8Array {
  const reply = decodeFrame(mode, frame);
  if (reply.request !== sent.request || reply.domain !== sent.domain || reply.op !== sent.op) {
    throw new CodecError(
      'HEADER',
      'header',
      `the reply is for ${reply.request}/${reply.domain}/${reply.op}, not ${sent.request}/${sent.domain}/${sent.op}`,
    );
  }
  return reply.payload;
}
