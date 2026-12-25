// Offline: rattle/check-pr.sh on small repositories in a temp dir.
//   pnpm exec tsx --test scripts/check-pr.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle/check-pr.sh');
const RULE = 'rattle/rules/01-x/tp2_x/src/lib.rt';
const PROOF = 'rattle/rules/01-x/tp2_x/proofs/Lib.antt';
const VECTORS = 'rattle/tests/01-x/vectors.jsonl';
const root = mkdtempSync(join(tmpdir(), 'check-pr-'));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);

function write(dir: string, paths: string[], content: string) {
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function status(change: (dir: string) => void) {
  const dir = mkdtempSync(join(root, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, [RULE, PROOF, VECTORS, 'console/a.ts'], 'old\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'switch', '-qc', 'pr');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'change');
  return spawnSync('bash', [SCRIPT, 'main'], { cwd: dir }).status;
}

const edits = (...paths: string[]) => status(dir => write(dir, paths, 'new\n'));

test('accepts integration, a rule with its tests, and a repaired proof', () => {
  assert.equal(edits('console/a.ts', 'rattle/src/tp2_core/src/main.rt'), 0);
  assert.equal(edits(RULE, VECTORS), 0);
  assert.equal(edits(PROOF), 0);
});

test('refuses a mix, and a rule or its tests alone', () => {
  assert.equal(edits(RULE, VECTORS, 'console/a.ts'), 1);
  assert.equal(edits(PROOF, 'console/a.ts'), 1);
  assert.equal(edits(RULE), 1);
  assert.equal(edits(VECTORS), 1);
});

test('sees deletions and both ends of a rename', () => {
  assert.equal(status(dir => rmSync(join(dir, VECTORS))), 1);
  assert.equal(status(dir => git(dir, 'mv', RULE, 'console/moved.rt')), 1);
});
