// The only place that starts the Rattle program. It fails closed: any doubt about the binary or its reply throws, and
// nothing here decides in TypeScript instead. rattle/gate.sh installs the binary; rattle/src/tp2_wire/specs/Lib.antt has the format.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BINARY = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle/bin/tp2_core');
const LIMIT = 8 * 1024 * 1024;

export type Options = { binary?: string; timeout?: number };
export type Ping = { number: bigint; flag: boolean; text: Buffer };

function verify(binary: string) {
  const manifest: unknown = JSON.parse(readFileSync(join(dirname(binary), 'manifest.json'), 'utf8'));
  const expected = typeof manifest === 'object' && manifest !== null && 'sha256' in manifest ? manifest.sha256 : undefined;
  if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== expected) {
    throw new Error('Rattle: binarul nu are digestul din manifest');
  }
}

// The default timeout is short because a call may run inside a SQLite transaction, and other writers wait 5 s at most.
function run(request: Buffer, { binary = BINARY, timeout = 1000 }: Options) {
  if (request.length > LIMIT) throw new Error('Rattle: cerere peste 8 MiB');
  verify(binary);
  const { error, signal, status, stdout } = spawnSync('/usr/bin/bwrap', [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', binary, '/app', '--chdir', '/', '--', '/app',
  ], { input: request, timeout, killSignal: 'SIGKILL', maxBuffer: LIMIT });
  if (error) throw new Error(`Rattle: ${error.message}`, { cause: error });
  if (status !== 0) throw new Error(`Rattle: ${signal ?? `cod de ieșire ${status}`}`);
  return stdout;
}

const pingHeader = (count: number) => `TP2 1 0 ${count}\n`;

/** Reads a whole reply with exactly `count` records. */
export function readPings(reply: Buffer, count: number): Ping[] {
  let at = 0;
  const until = (stop: string, form: RegExp) => {
    const end = reply.indexOf(stop, at);
    const found = reply.toString('latin1', at, Math.max(at, end));
    if (end < 0 || !form.test(found)) throw new Error('Rattle: răspuns invalid');
    at = end + 1;
    return found;
  };
  if (until('\n', /^TP2 /) + '\n' !== pingHeader(count)) throw new Error('Rattle: alt antet în răspuns');
  const records = Array.from({ length: count }, () => {
    const number = BigInt(until(' ', /^-?\d{1,19}$/));
    const flag = until(' ', /^[01]$/) === '1';
    const size = Number(until(':', /^\d{1,7}$/));
    const text = reply.subarray(at, at + size);
    at += size;
    until('\n', /^$/);
    return { number, flag, text };
  });
  if (at !== reply.length) throw new Error('Rattle: octeți în plus în răspuns');
  return records;
}

/** Sends the records in one call; the program repeats them. */
export function ping(records: Ping[], options: Options = {}): Ping[] {
  const request = Buffer.concat([
    Buffer.from(pingHeader(records.length)),
    ...records.flatMap(({ number, flag, text }) => [Buffer.from(`${number} ${flag ? 1 : 0} ${text.length}:`), text, Buffer.from('\n')]),
  ]);
  return readPings(run(request, options), records.length);
}
