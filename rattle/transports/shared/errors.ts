// Three kinds of failure, never mixed. InfraError: the program or its transport failed, so there is no answer. CodecError: a
// value does not fit the wire, in a request or in a reply. DomainError: the program ran and refused, or a decoder says so.
// None of them comes with a fallback answer.

export type InfraCode =
  /** A file or the manifest changed while it was being checked. */
  | 'TOCTOU'
  | 'SYMLINK_MANIFEST'
  /** The manifest is missing, unreadable, or not one line with the digest and the name of the binary. */
  | 'MANIFEST_INVALID'
  | 'SYMLINK_BINARY'
  /** The binary is missing, unreadable or not a regular file. */
  | 'BINARY_INVALID'
  | 'WRITABLE_BINARY'
  | 'DIGEST_MISMATCH'
  | 'TIMEOUT'
  | 'CRASH'
  | 'REENTRANCY'
  | 'GENERATION_MISMATCH'
  /** The sandbox itself did not start. */
  | 'BWRAP_ERROR'
  /** The program announced or sent a reply over the limit. */
  | 'FRAME_LIMIT'
  /** The reply has another header, another length, or bytes nobody asked for. */
  | 'PROTOCOL'
  | 'OVERLOAD'
  /** A stopped program is not confirmed gone yet, so no other may start. */
  | 'TEARDOWN'
  | 'CONFIG'
  | 'CLOSED';

export type CodecCode = 'TYPE' | 'RANGE' | 'FRAME_LIMIT' | 'BATCH_LIMIT' | 'TRUNCATED' | 'TRAILING' | 'HEADER';

export class InfraError extends Error {
  override readonly name = 'InfraError';
  readonly code: InfraCode;
  constructor(code: InfraCode, detail: string, options?: ErrorOptions) {
    super(`Rattle ${code}: ${detail}`, options);
    this.code = code;
  }
}

export class CodecError extends Error {
  override readonly name = 'CodecError';
  readonly code: CodecCode;
  readonly field: string;
  constructor(code: CodecCode, field: string, detail: string) {
    super(`Rattle ${code}: ${field}: ${detail}`);
    this.code = code;
    this.field = field;
  }
}

export class DomainError extends Error {
  override readonly name = 'DomainError';
  /** REFUSED: no rule accepts the request (exit code 2). Decoders may throw their own codes. */
  readonly code: string;
  constructor(code: string, detail: string) {
    super(`Rattle ${code}: ${detail}`);
    this.code = code;
  }
}

export type TransportError = InfraError | CodecError | DomainError;

/** An error thrown by Node, as an InfraError. An InfraError stays what it is. */
export const asInfra = (code: InfraCode, error: unknown): InfraError =>
  error instanceof InfraError ? error : new InfraError(code, error instanceof Error ? error.message : String(error), { cause: error });

/** The part of the message after the code. */
const detailOf = ({ code, message }: InfraError | DomainError) => message.slice(`Rattle ${code}: `.length);

/** An error as text for another thread, short enough for its place in the shared memory. */
export const errorToText = (error: InfraError | DomainError): string =>
  JSON.stringify({ name: error.name, code: error.code, detail: detailOf(error).slice(0, 1000) });

export function errorFromText(text: string): InfraError | DomainError {
  const { name, code, detail } = JSON.parse(text) as { name: string; code: string; detail: string };
  return name === 'DomainError' ? new DomainError(code, detail) : new InfraError(code as InfraCode, detail);
}
