// The only way the program starts: alone, with no network, no environment and no file but itself. bwrap copies the verified
// bytes from a descriptor and gets no path, so a file changed after the check never runs. The program must be a static ELF,
// because no loader and no library is mounted.
import { InfraError } from '../../transports/shared/errors.ts';

export const BWRAP = '/usr/bin/bwrap';
/** The descriptor the parent writes the verified bytes to. */
export const BINARY_FD = 3;
export const APP = '/app/core';

const FLAGS = ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session'] as const;
/** --perms sets the mode of the next file only, so the two stay together. */
const MOUNT = ['--perms', '0555', '--ro-bind-data', String(BINARY_FD), APP] as const;

export const bwrapArgs = (): string[] => [...FLAGS, ...MOUNT, '--chdir', '/', '--', APP];

/** Throws unless the arguments isolate the program completely and mount nothing but the verified bytes. */
export function assertHardened(args: readonly string[]): void {
  const end = args.indexOf('--');
  const options = args.slice(0, end);
  const missing = FLAGS.filter((flag) => !options.includes(flag));
  if (missing.length > 0) throw new InfraError('BWRAP_ERROR', `the sandbox misses ${missing.join(' ')}`);
  const rest = options.filter((option) => !(FLAGS as readonly string[]).includes(option)).join(' ');
  if (end < 0 || rest !== [...MOUNT, '--chdir', '/'].join(' ') || args.slice(end + 1).join(' ') !== APP) {
    throw new InfraError('BWRAP_ERROR', 'the sandbox may mount only the verified bytes and start only them');
  }
}
