// Offline: rattle/tools/check-pr.sh on a small repository in a temp dir, with this checkout's rattle/ as its base.
//   pnpm exec tsx --test scripts/check-pr.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'rattle/tools/check-pr.sh');
const DOMAIN = 'rattle/rules/01-calificare';
const RULE = `${DOMAIN}/tp2_model/src/decision.rt`;
const SPEC = `${DOMAIN}/tp2_model/specs/Decision.antt`;
const PROOF = `${DOMAIN}/tp2_model/proofs/Lib.antt`;
const VECTORS = `${DOMAIN}/tests/vectors.jsonl`;
const MUTATION = `${DOMAIN}/tests/mutations/decision-at-half.diff`;
const APP = 'console/a.ts';
const JUDGES = ['console/rattle.test.ts', 'console/rattle-vectors.test.ts'];

const repo = mkdtempSync(join(tmpdir(), 'check-pr-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const file = (path: string) => join(repo, path);
const write = (path: string, text: string) => {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), text);
};
const append = (path: string, text = '\n') => appendFileSync(file(path), text);
const replace = (path: string, from: string, to: string) => {
  const text = readFileSync(file(path), 'utf8');
  assert.ok(text.includes(from), `${path}: ${from}`);
  writeFileSync(file(path), text.replace(from, to));
};

const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', 'rattle', 'console/rattle.ts', ...JUDGES], { encoding: 'utf8' });
for (const path of new Set(listed.split('\0').filter(Boolean))) {
  mkdirSync(dirname(file(path)), { recursive: true });
  try {
    copyFileSync(join(ROOT, path), file(path));
  } catch (error) {
    // Deleted here, but not in a commit yet.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
write(APP, 'export const a = 1;\n');
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-qm', 'base');

/** The checker's verdict on one commit after main. */
function check(change: () => void, ...options: string[]) {
  git('checkout', '-q', '-f', '-B', 'pr', 'main');
  change();
  git('add', '-A');
  git('commit', '-qm', 'change');
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, '--base=main', ...options], { cwd: repo, encoding: 'utf8' });
  return `${status} ${stdout}${stderr}`;
}
const accepts = (mode: string, change: () => void, ...options: string[]) => assert.match(check(change, ...options), new RegExp(`^0 [^]*acceptat, mod ${mode}`));
const refuses = (why: RegExp, change: () => void, ...options: string[]) => {
  const verdict = check(change, ...options);
  assert.match(verdict, /^1 /);
  assert.match(verdict, why);
};

const newBody = () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'if bits != MINUS_ZERO { bits } else { 0 }');
const newContract = () => replace(RULE, 'ensures { result ≡ specs.score bits }', 'ensures { result ≡ specs.score (specs.score bits) }');

test('accepts the console, a new body under the same contract, and a repaired proof', () => {
  accepts('impl', () => append(APP));
  accepts('impl', () => { newBody(); append(APP); });
  accepts('impl', () => append(PROOF));
});

test('refuses an implementation that touches what judges it', () => {
  refuses(/L06 .*score s-a schimbat/, newContract);
  for (const path of ['rattle/tools/lint.ts', 'rattle/core/src/main.rt', 'rattle/.bazelrc', 'rattle/MODULE.bazel', 'rattle/run', '.github/workflows/check.yml']) {
    refuses(/implementare nu schimbă/, () => { mkdirSync(dirname(file(path)), { recursive: true }); append(path); });
  }
  for (const path of [SPEC, VECTORS, 'rattle/core/proofs/Guarantee.antt', 'rattle/core/BUILD.bazel']) refuses(/implementare nu schimbă/, () => append(path), '--mode=impl');
});

test('refuses an implementation that touches a public entry point or the tests that compare the binary', () => {
  for (const path of [`${DOMAIN}/tp2_model/src/lib.rt`, `${DOMAIN}/tp2_qualify_wire/src/lib.rt`, 'rattle/rules/00-wire/src/lib.rt', ...JUDGES]) {
    refuses(/implementare nu schimbă/, () => append(path));
    refuses(/implementare nu schimbă/, () => { append(path); newBody(); }, '--mode=impl');
    refuses(/implementare nu schimbă/, () => rmSync(file(path)), '--mode=impl');
  }
});

test('accepts a changed rule together with tests in the same domain', () => {
  accepts('promise', () => { append(SPEC); newContract(); append(VECTORS, '{}\n'); });
});

test('refuses a rule or its tests alone, tests of another domain, and a mix with the console', () => {
  refuses(/fără teste în rules\/01-calificare/, () => append(SPEC));
  refuses(/fără logică în rules\/01-calificare/, () => append(VECTORS, '{}\n'));
  refuses(/logic/, () => { append('rattle/rules/00-wire/specs/Lib.antt'); append(VECTORS, '{}\n'); });
  refuses(/logică nu schimbă console\/a\.ts/, () => { append(SPEC); append(VECTORS, '{}\n'); append(APP); });
  refuses(/logică nu schimbă rattle\/core\/src\/main\.rt/, () => { append(SPEC); append(VECTORS, '{}\n'); append('rattle/core/src/main.rt'); });
});

test('refuses fewer reference tests: deleted, renamed or cut', () => {
  refuses(/șters: .*vectors\.jsonl/, () => { append(SPEC); rmSync(file(VECTORS)); });
  refuses(/șters: .*decision-at-half/, () => { append(SPEC); git('mv', MUTATION, MUTATION.replace('at-half', 'moved')); });
  refuses(/a scăzut de la \d+ la 1 vectori/, () => { append(SPEC); write(VECTORS, '{}\n'); });
});

test('refuses what the linter refuses, and a branch it does not know', () => {
  refuses(/L01 .*unsafe/, () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'unsafe { bits }'));
  refuses(/referință necunoscută/, () => append(APP), '--base=none');
  assert.equal(spawnSync('bash', [SCRIPT], { cwd: repo }).status, 2);
});
