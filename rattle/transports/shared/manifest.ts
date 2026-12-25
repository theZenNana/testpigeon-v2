// Finds the binary the gate installed and reads it once. The bytes returned here are the ones that were hashed, and they are
// the ones that run: whatever happens to the file afterwards does not matter. No environment variable can name another binary
// or another digest.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { asInfra, InfraError, type InfraCode } from './errors.ts';

export interface Layout {
  readonly root: string;
  readonly binaryName: string;
}
export interface VerifiedBinary {
  readonly digest: string;
  readonly bytes: Buffer;
}

const MANIFEST = 'core/manifest.sha256';
/** No manifest is longer: a digest, two spaces, a name and a line feed. */
const MANIFEST_BYTES = 4096n;
const WRITE_BITS = 0o222n;

const identityOf = ({ dev, ino, size, mode, mtimeNs, ctimeNs }: BigIntStats) => [dev, ino, size, mode, mtimeNs, ctimeNs].join(' ');

interface Wanted {
  readonly root: string;
  readonly relative: string;
  readonly symlink: InfraCode;
  readonly invalid: InfraCode;
  readonly check: (stat: BigIntStats) => void;
}

/** Reads a regular file under root through one descriptor, never through a link. A pipe is refused without waiting for a writer. */
function readPlain({ root, relative, symlink, invalid, check }: Wanted): Buffer {
  let fd: number | undefined;
  try {
    // The root itself may be reached through a link. Below it, nothing may.
    const path = join(realpathSync.native(root), relative);
    if (lstatSync(path).isSymbolicLink() || realpathSync.native(path) !== path) throw new InfraError(symlink, `${relative} is a symlink`);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new InfraError(invalid, `${relative} is not a regular file`);
    check(before);
    const bytes = readFileSync(fd);
    if (identityOf(fstatSync(fd, { bigint: true })) !== identityOf(before)) throw new InfraError('TOCTOU', `${relative} changed while it was read`);
    return bytes;
  } catch (error) {
    // The link appeared after lstat.
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new InfraError(symlink, `${relative} is a symlink`, { cause: error });
    throw asInfra(invalid, error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The digest the gate wrote, from exactly one line `<sha256>  <binaryName>\n`. */
export function readManifest({ root, binaryName }: Layout): string {
  const text = readPlain({
    root,
    relative: MANIFEST,
    symlink: 'SYMLINK_MANIFEST',
    invalid: 'MANIFEST_INVALID',
    check: ({ size }) => {
      if (size > MANIFEST_BYTES) throw new InfraError('MANIFEST_INVALID', `${MANIFEST} is too long`);
    },
  }).toString('latin1');
  const digest = text.slice(0, 64);
  if (!/^[0-9a-f]{64}$/.test(digest) || text !== `${digest}  ${binaryName}\n`) {
    throw new InfraError('MANIFEST_INVALID', `${MANIFEST} is not one line with the digest of ${binaryName}`);
  }
  return digest;
}

/** The bytes to run. expected is the digest the caller asked for: a manifest that names another one by now is refused. */
export function loadVerifiedBinary(layout: Layout, expected: string): VerifiedBinary {
  const digest = readManifest(layout);
  if (digest !== expected) throw new InfraError('TOCTOU', 'the manifest changed while the program was starting');
  const { root, binaryName } = layout;
  const relative = join('bin', digest, binaryName);
  const writable = (what: string) => new InfraError('WRITABLE_BINARY', `${what} has a write bit`);
  const bytes = readPlain({
    root,
    relative,
    symlink: 'SYMLINK_BINARY',
    invalid: 'BINARY_INVALID',
    check: ({ mode }) => {
      if ((mode & WRITE_BITS) !== 0n) throw writable(relative);
      if ((statSync(join(root, dirname(relative)), { bigint: true }).mode & WRITE_BITS) !== 0n) throw writable(dirname(relative));
    },
  });
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new InfraError('DIGEST_MISMATCH', `${binaryName} does not have the digest in the manifest`);
  }
  return { digest, bytes };
}
