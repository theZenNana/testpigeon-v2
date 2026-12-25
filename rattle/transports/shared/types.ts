import { DEFAULT_MAX_BATCH_ITEMS, HEADER_BYTES, maxPayload, type CodecLimits, type HeaderMode, type ReplyReader, type RequestWriter } from './codec.ts';
import { InfraError } from './errors.ts';

/** One question the program answers. Declare it once, as a constant. */
export interface Op<I, O> {
  readonly domain: number;
  readonly op: number;
  /** Required, so nobody caches a stateful operation by omission. true only when equal requests always have equal answers. */
  readonly cacheable: boolean;
  /** n1 is a pure decision. n2 is a step of a state machine: its answer depends on what the program holds, so it must
   * say cacheable: false, and it is refused before the program is asked when it does not. */
  readonly kind?: 'n1' | 'n2';
  /** Checks the input and writes it. It runs before the cache is asked. */
  readonly encode: (writer: RequestWriter, input: I) => void;
  /** Reads the whole reply. It may throw a DomainError for an answer that is a refusal. */
  readonly decode: (reader: ReplyReader) => O;
}

/** direct-fixture runs a Node script without a sandbox. It is for the conformance suite. */
export type ExecMode = 'bwrap' | 'direct-fixture';

export interface TransportOptions {
  /** The directory with core/manifest.sha256 and bin/<digest>/<binaryName>. */
  readonly root: string;
  readonly binaryName: string;
  readonly header?: HeaderMode;
  /** The whole budget of a call from its dispatch, the start of the program included. There is no second attempt. */
  readonly timeoutMs?: number;
  /** How long a stopped program may take to be gone, on top of the budget. */
  readonly teardownMs?: number;
  readonly maxBatchItems?: number;
  readonly cacheEntries?: number;
  readonly cacheBytes?: number;
  readonly execMode?: ExecMode;
  /** Only the conformance suite sets it. No environment variable stands for it. */
  readonly testOnlyAllowDirectFixture?: boolean;
}

export interface CallOptions {
  readonly timeoutMs?: number;
}

export interface TransportStatus {
  /** 0 before the first start. Each start is a new generation. */
  readonly generation: number;
  /** The process this transport started, while it runs: the sandbox, or Node for a direct fixture. */
  readonly pid: number | undefined;
  /** The Worker's thread as the system numbers it, for a transport that has one. */
  readonly thread: number | undefined;
}

export type Settings = Required<Omit<TransportOptions, 'testOnlyAllowDirectFixture'>> & { readonly limits: CodecLimits };

/** The options with their defaults. Throws for a value no transport may run with. */
export function settingsOf(options: TransportOptions): Settings {
  const refuse = (detail: string): never => {
    throw new InfraError('CONFIG', detail);
  };
  const count = (name: string, value: number, min: number) =>
    Number.isSafeInteger(value) && value >= min ? value : refuse(`${name} must be an integer of at least ${min}, not ${String(value)}`);
  const { root, binaryName, header = 'v2-14', execMode = 'bwrap' } = options;
  if (typeof root !== 'string' || root === '') refuse('root is missing');
  if (typeof binaryName !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(binaryName)) refuse('binaryName must be a plain file name');
  if (!Object.hasOwn(HEADER_BYTES, header)) refuse(`unknown header ${String(header)}`);
  if (execMode !== 'bwrap' && execMode !== 'direct-fixture') refuse(`unknown execMode ${String(execMode)}`);
  if (execMode === 'direct-fixture' && options.testOnlyAllowDirectFixture !== true) refuse('direct-fixture has no sandbox and is only for tests');
  const maxBatchItems = count('maxBatchItems', options.maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS, 1);
  return Object.freeze({
    root,
    binaryName,
    header,
    execMode,
    timeoutMs: timeoutOf(options.timeoutMs ?? 1000),
    teardownMs: count('teardownMs', options.teardownMs ?? 1000, 1),
    maxBatchItems,
    cacheEntries: count('cacheEntries', options.cacheEntries ?? 10_000, 0),
    cacheBytes: count('cacheBytes', options.cacheBytes ?? 32 * 1024 * 1024, 0),
    limits: Object.freeze({ maxBytes: maxPayload(header), maxBatchItems }),
  });
}

/** setTimeout turns anything over 2^31-1 into 1 ms, and NaN never expires in Atomics.wait. */
export function timeoutOf(value: number): number {
  if (typeof value !== 'number' || !(value > 0) || value > 0x7fff_ffff) throw new InfraError('CONFIG', `timeoutMs must be between 0 and 2^31-1, not ${String(value)}`);
  return value;
}
