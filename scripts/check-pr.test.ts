// Offline: rattle/tools/check-pr.sh on a small repository in a temp dir, with this checkout's rattle/ as its base.
//   pnpm exec tsx --test scripts/check-pr.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
/** What starts the binary, and what decides which checks run. */
const BOUNDARY = ['console/rattle-transport.ts', 'console/rattle-worker.ts', 'package.json', 'scripts/check-pr.test.ts'];
const IMPLS = `${DOMAIN}/tp2_model/proofs/Impls.antt`;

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

const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', 'rattle', 'console/rattle.ts', ...JUDGES, ...BOUNDARY], { encoding: 'utf8' });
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
write(IMPLS, '-- No implementations yet.\n');
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-qm', 'base');

/** The checker's verdict on one commit after main. */
function check(change: () => void, ...options: string[]) {
  commit(change);
  return judge(...options);
}
function commit(change: () => void) {
  git('checkout', '-q', '-f', '-B', 'pr', 'main');
  git('clean', '-qfd');
  change();
  git('add', '-A');
  git('commit', '-qm', 'change');
}
function judge(...options: string[]) {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, '--base=main', ...options], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${status} ${stdout}${stderr}`;
}
const accepts = (mode: string, change: () => void, ...options: string[]) => assert.match(check(change, ...options), new RegExp(`^0 [^]*acceptat, mod ${mode}`));
const refuses = (why: RegExp, change: () => void, ...options: string[]) => {
  const verdict = check(change, ...options);
  assert.match(verdict, /^1 /);
  assert.match(verdict, why);
};

/** The vectors, each line changed or dropped. */
const eachVector = (edit: (line: string, at: number) => string | undefined) =>
  write(VECTORS, readFileSync(file(VECTORS), 'utf8').trimEnd().split('\n').map(edit).filter((line) => line !== undefined).join('\n') + '\n');
const newBody = () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'if bits != MINUS_ZERO { bits } else { 0 }');
const newContract = () => replace(RULE, 'ensures { result ≡ specs.score bits }', 'ensures { result ≡ specs.score (specs.score bits) }');

test('accepts the console, a new body under the same contract, and a repaired proof', () => {
  accepts('impl', () => append(APP));
  accepts('impl', () => { newBody(); append(APP); });
  accepts('impl', () => append(PROOF));
});

test('refuses an implementation that touches what judges it', () => {
  refuses(/L06 .*score s-a schimbat/, newContract);
  for (const path of ['rattle/tools/lint.ts', 'rattle/core/manifest.sha256', 'rattle/core/src/main.rt', 'rattle/.bazelrc', 'rattle/MODULE.bazel', 'rattle/run', '.github/workflows/check.yml']) {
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
  // A new test beside them, too.
  for (const path of ['console/rattle-extra.test.ts', 'console/rattle.extra.test.ts']) refuses(/implementare nu schimbă/, () => write(path, 'export {};\n'), '--mode=impl');
});

test('refuses an implementation that touches the transport, the checks themselves or proofs/Impls.antt', () => {
  for (const path of [...BOUNDARY, IMPLS, 'rattle/core/proofs/Impls.antt']) {
    refuses(/implementare nu schimbă/, () => append(path));
    refuses(/implementare nu schimbă/, () => { append(path); append(APP); }, '--mode=impl');
  }
});

test('refuses weaker promises that keep the name of the function', () => {
  const RESPOND = 'rattle/core/src/respond.rt';
  refuses(/L06 .*respond s-a schimbat/, () => {
    replace(RESPOND, '#[total]\npub fn respond', 'pub fn respond');
    append(RESPOND, '\nconst DECOY: &str = "\n#[total]\npub fn respond(body: &[u8]) -> Option<Vec<u8>>\n    ensures { result ≡ specs.respond body.now }\n{\n";\n');
  });
  refuses(/L04 .*decision\.rt/, () => append(RULE, '\n#[partial] pub fn sneaky() -> u8 { 0 }\n'));
});

test('refuses a symbolic link, also outside rattle/, and attributes that hide a file from the judge', () => {
  refuses(/symbolic link .*evil\.rt/, () => symlinkSync('/etc/hostname', file(`${DOMAIN}/tp2_model/src/evil.rt`)));
  refuses(/symbolic link .*console\/b\.ts/, () => symlinkSync('a.ts', file('console/b.ts')), '--mode=impl');
  refuses(/symbolic link .*console\/a\.ts/, () => { rmSync(file(APP)); symlinkSync('rattle.ts', file(APP)); });
  refuses(/neither mode changes \.gitattributes/, () => write('.gitattributes', '*.rt export-ignore\n'));
  refuses(/neither mode changes .*specs\/\.gitattributes/, () => { append(SPEC); append(VECTORS, '{}\n'); write(`${dirname(SPEC)}/.gitattributes`, '* export-ignore\n'); });
});

test('judges the commit, not the working tree', () => {
  const unsafe = () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'unsafe { bits }');
  // The commit is wrong, and the files on disk are those of main.
  commit(unsafe);
  git('checkout', '-q', '-f', 'main');
  assert.match(judge('--head=pr'), /^1 [^]*L01 .*unsafe/);
  commit(() => { unsafe(); append(SPEC); append(VECTORS, '{}\n'); });
  git('checkout', '-q', '-f', 'main');
  assert.match(judge('--head=pr', '--mode=promise'), /^1 [^]*L01 .*unsafe/);
  // The commit is right, and only the files on disk are wrong.
  commit(() => append(APP));
  unsafe();
  assert.match(judge(), /^0 [^]*acceptat, mod impl/);
  git('checkout', '-q', '-f', 'main');
});

test('refuses a crate under a directory named bin/', () => {
  refuses(/L02 .*bin\/tp2_evil.*proved = True/, () => {
    append(SPEC);
    append(VECTORS, '{}\n');
    write(`${DOMAIN}/bin/tp2_evil/BUILD.bazel`, 'rattle_library(\n    name = "tp2_evil",\n)\n');
  });
});

test('accepts a changed rule together with tests in the same domain', () => {
  accepts('promise', () => { append(SPEC); newContract(); append(VECTORS, '{}\n'); });
});

test('refuses a rule or its tests alone, tests of another domain, and a mix with the console', () => {
  refuses(/fără teste în rules\/01-calificare/, () => append(SPEC));
  refuses(/fără logică în rules\/01-calificare/, () => append(VECTORS, '{}\n'));
  refuses(/logic/, () => { append('rattle/rules/00-wire/specs/Lib.antt'); append(VECTORS, '{}\n'); });
  refuses(/logică nu schimbă console\/a\.ts/, () => { append(SPEC); append(VECTORS, '{}\n'); append(APP); });
  for (const path of ['rattle/core/src/main.rt', 'rattle/core/manifest.sha256']) {
    refuses(new RegExp(`logică nu schimbă ${path}`), () => { append(SPEC); append(VECTORS, '{}\n'); append(path); });
  }
});

test('refuses fewer reference tests: deleted, renamed or cut', () => {
  refuses(/șters: .*vectors\.jsonl/, () => { append(SPEC); rmSync(file(VECTORS)); });
  refuses(/șters: .*decision-at-half/, () => { append(SPEC); git('mv', MUTATION, MUTATION.replace('at-half', 'moved')); });
  refuses(/a scăzut de la \d+ la 1 vectori/, () => { append(SPEC); write(VECTORS, '{}\n'); });
});

test('keeps every question of the vectors, while an answer may change with its rule', () => {
  const [first] = readFileSync(join(ROOT, VECTORS), 'utf8').split('\n', 1);
  refuses(/lost \d+ questions/, () => { append(SPEC); eachVector(() => first); });
  refuses(/lost 1 questions/, () => { append(SPEC); eachVector((line) => (line === first ? line.replace('"input":', '"input":[0],"was":') : line)); });
  refuses(/not one JSON object per line/, () => { append(SPEC); append(VECTORS, 'not json\n'); });
  accepts('promise', () => { append(SPEC); eachVector((line) => JSON.stringify({ ...JSON.parse(line), expected: 'another' })); });
  accepts('promise', () => { append(SPEC); eachVector((line, at) => (at ? line : JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse())))); });
});

test('shows the vectors with a new answer, and only those', () => {
  const [first] = readFileSync(join(ROOT, VECTORS), 'utf8').split('\n', 1);
  const { rule } = JSON.parse(first);
  const one = check(() => { append(SPEC); eachVector((line, at) => (at ? line : JSON.stringify({ ...JSON.parse(line), expected: 'another' }))); });
  assert.match(one, /^0 [^]*vectors\.jsonl has 1 new or changed answers/);
  assert.ok(one.split('\n').some((line) => line.startsWith(`[${JSON.stringify(rule)},`) && line.endsWith(',"another"]')), one);
  // The same vectors in another spelling say nothing new.
  const none = check(() => { append(SPEC); eachVector((line, at) => (at ? line : `${line} `)); });
  assert.match(none, /^0 /);
  assert.doesNotMatch(none, /changed answers/);
});

test('refuses what the linter refuses, and a branch it does not know', () => {
  refuses(/L01 .*unsafe/, () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'unsafe { bits }'));
  refuses(/referință necunoscută/, () => append(APP), '--base=none');
  assert.equal(spawnSync('bash', [SCRIPT], { cwd: repo }).status, 2);
});
