// Offline. The calls need the binary that rattle/gate.sh installs, and bwrap; without the binary they are skipped,
// except under TP2_REQUIRE_BINARY=1, which gate.sh sets.
//   pnpm exec tsx --test console/rattle.test.ts
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BINARY, ping, readPings } from './rattle.ts';

const dir = mkdtempSync(join(tmpdir(), 'rattle-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'lipsește rattle/bin/tp2_core: rulează rattle/gate.sh';
const record = (number: bigint, flag: boolean, text: string) => ({ number, flag, text: Buffer.from(text) });

test('a record comes back as it was sent', { skip }, () => {
  const sent = [record(-5n, true, 'ș\n1 0 0:\0')];
  assert.deepEqual(ping(sent), sent);
});

test('one call carries a whole batch, also an empty one', { skip }, () => {
  const sent = [record(-(2n ** 63n), false, ''), record(2n ** 63n - 1n, true, 'a'), ...Array.from({ length: 1000 }, (_, i) => record(BigInt(i), i % 2 === 0, 'x'.repeat(i)))];
  assert.deepEqual(ping(sent), sent);
  assert.deepEqual(ping([]), []);
});

test('the program refuses a malformed request with exit code 2', { skip }, () => {
  assert.throws(() => ping([record(2n ** 63n, false, '')]), /cod de ieșire 2/);
});

test('a call that takes too long throws', { skip }, () => {
  assert.throws(() => ping([], { timeout: 1 }), /ETIMEDOUT/);
});

test('a request over 8 MiB never starts the program', () => {
  assert.throws(() => ping([{ number: 0n, flag: false, text: Buffer.alloc(8 * 1024 * 1024) }]), /peste 8 MiB/);
});

test('a missing binary, a missing manifest or another digest throws', () => {
  const binary = join(dir, 'tp2_core');
  assert.throws(() => ping([], { binary }), /ENOENT/);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ sha256: '0'.repeat(64) }));
  assert.throws(() => ping([], { binary }), /ENOENT/);
  copyFileSync('/bin/true', binary);
  assert.throws(() => ping([], { binary }), /digestul din manifest/);
  writeFileSync(join(dir, 'manifest.json'), '{}');
  assert.throws(() => ping([], { binary }), /digestul din manifest/);
});

test('a reply that is short, long or for another count throws', () => {
  const read = (reply: string, count: number) => () => readPings(Buffer.from(reply), count);
  assert.deepEqual(read('TP2 1 0 1\n-5 1 1:a\n', 1)(), [record(-5n, true, 'a')]);
  for (const reply of ['', 'TP2 1 0 1\n', 'TP2 1 0 1\n-5 1 1:a', 'TP2 1 0 1\n-5 1 9:a\n', 'TP2 1 0 1\n-5 2 1:a\n', 'TP2 1 0 1\nx 1 1:a\n']) {
    assert.throws(read(reply, 1), /răspuns invalid/, reply);
  }
  assert.throws(read('TP2 1 0 1\n-5 1 1:a\n\n', 1), /octeți în plus/);
  assert.throws(read('TP2 1 0 1\n-5 1 1:a\n', 2), /alt antet/);
  assert.throws(read('TP2 2 0 1\n-5 1 1:a\n', 1), /alt antet/);
});
