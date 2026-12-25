// node --test conformance/run.ts
// Both transports, each with the mock program as a Node script and as a static ELF in the real bwrap. Without bwrap or a C
// compiler the run fails: a suite that skips the sandbox would look green. Needs Linux, bwrap, and cc with a static libc.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HeaderMode } from '../transports/shared/codec.ts';
import { adapter as asyncEffect } from './adapters/async-effect.ts';
import { adapter as syncWorker } from './adapters/sync-worker.ts';
import { conformance, remove, type Fixture } from './suite.ts';

const dir = mkdtempSync(join(tmpdir(), 'rattle-conformance-'));
after(() => remove(dir));

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
/** Replaces a mark of the mock program with another of the same length. */
const mark = (program: Buffer, from: string, to: string) => {
  const at = program.indexOf(from);
  if (at < 0 || from.length !== to.length) throw new Error(`the mock program has no ${from}`);
  const out = Buffer.from(program);
  out.write(to, at, 'latin1');
  return out;
};
const programOf = (bytes: Buffer): Fixture['program'] => (version = 'VERSION1', header: HeaderMode = 'v2-14') =>
  mark(mark(bytes, 'VERSION1', version), 'HEADER14', header === 'v2-14' ? 'HEADER14' : 'HEADER13');

const elf = join(dir, 'mock-core');
execFileSync('cc', ['-static', '-O1', '-Wall', '-Werror', '-o', elf, fixture('mock-core.c')], { stdio: 'inherit' });

const fixtures: Fixture[] = [
  { execMode: 'direct-fixture', dir, program: programOf(readFileSync(fixture('mock-core.mjs'))) },
  { execMode: 'bwrap', dir, program: programOf(readFileSync(elf)) },
];
for (const adapter of [syncWorker, asyncEffect]) for (const it of fixtures) conformance(adapter, it);
