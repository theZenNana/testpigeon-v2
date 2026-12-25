// What both transports do around the program: check and write the request, ask the cache, read the reply. The order matters.
// An invalid request throws before the cache is asked, and an invalid reply throws before anything is kept.
import { frozenCopy, keyOf, TwoGenerationCache } from './cache.ts';
import { checkRoute, decodeReply, ReplyReader, RequestWriter, type FrameHead, type HeaderMode } from './codec.ts';
import { CodecError, InfraError } from './errors.ts';
import type { Op, Settings } from './types.ts';

export class Answers {
  readonly #settings: Settings;
  readonly #cache: TwoGenerationCache;

  constructor(settings: Settings) {
    this.#settings = settings;
    this.#cache = new TwoGenerationCache({ entries: settings.cacheEntries, bytes: settings.cacheBytes });
  }

  /** The payload, copied from the input. */
  encode<I, O>(op: Op<I, O>, input: I): Buffer {
    checkRoute(this.#settings.header, op.domain, op.op);
    if (typeof op.cacheable !== 'boolean') throw new CodecError('TYPE', 'cacheable', 'every operation says whether its answers may be kept');
    if (op.kind !== undefined && op.kind !== 'n1' && op.kind !== 'n2') throw new CodecError('TYPE', 'kind', `an operation is n1 or n2, not ${String(op.kind)}`);
    if (op.kind === 'n2' && op.cacheable) throw new CodecError('TYPE', 'cacheable', 'an n2 operation changes state, so its answers may never be kept');
    const writer = new RequestWriter(this.#settings.limits);
    op.encode(writer, input);
    return writer.finish();
  }

  /** undefined for an operation that may not be cached, and for a request too long to keep. An n2 operation has no key
   * whatever it says, so its answers are neither kept nor served. */
  keyOf<I, O>(op: Op<I, O>, request: Buffer, digest: string): string | undefined {
    if (!op.cacheable || op.kind === 'n2' || request.length * 2 > this.#settings.cacheBytes) return undefined;
    return keyOf({ digest, header: this.#settings.header, domain: op.domain, op: op.op, decode: op.decode, request });
  }

  get<O>(key: string | undefined): { readonly value: O } | undefined {
    return key === undefined ? undefined : (this.#cache.get(key) as { readonly value: O } | undefined);
  }

  /** The answer in a reply that belongs to its request. */
  accept<I, O>(op: Op<I, O>, key: string | undefined, reply: Uint8Array): O {
    const reader = new ReplyReader(reply, this.#settings.limits);
    const value = op.decode(reader);
    reader.end();
    return key === undefined ? frozenCopy(value).value : this.#cache.set(key, value, reply.length);
  }
}

/** The payload of a reply. A frame that is wrong here means a broken program, not a wrong value. */
export function unwrapReply(header: HeaderMode, frame: Buffer, sent: FrameHead): Uint8Array {
  try {
    return decodeReply(header, frame, sent);
  } catch (error) {
    throw protocolError(error);
  }
}

export const protocolError = (error: unknown): InfraError => {
  const isTooLong = error instanceof CodecError && error.code === 'FRAME_LIMIT';
  return new InfraError(isTooLong ? 'FRAME_LIMIT' : 'PROTOCOL', error instanceof Error ? error.message : String(error), { cause: error });
};

export function checkGeneration(expected: number, claimed: number): void {
  if (claimed !== expected) throw new InfraError('GENERATION_MISMATCH', `a reply from generation ${claimed}, not ${expected}`);
}
