// Offline: scripts/check-pr.sh on a small repository in a temp dir, with this checkout's rattle/ as its base.
//   pnpm exec tsx --test scripts/check-pr.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'scripts/check-pr.sh');
const DOMAIN = 'rattle/rules/01-calificare';
const RULE = `${DOMAIN}/tp2_model/src/decision.rt`;
const SPEC = `${DOMAIN}/tp2_model/specs/Decision.antt`;
const PROOF = `${DOMAIN}/tp2_model/proofs/Lib.antt`;
const VECTORS = `${DOMAIN}/tests/vectors.jsonl`;
const MUTATION = `${DOMAIN}/tests/mutations/decision-at-half.diff`;
const MANIFEST = 'rattle/core/manifest.sha256';
const REGISTRY = 'rattle/core/mutations.tsv';
const APP = 'console/a.ts';
/** Outside rattle/tools/, what adapts or judges the binary and changes only by the maintainer's hand. */
const BOUNDARY = [
  'package.json',
  'console/rattle-transport.ts',
  'console/rattle.test.ts',
  'console/rattle-vectors.test.ts',
  'rattle/tests/oracle-runner',
  'scripts/oracle-root.ts',
  'scripts/check-pr.sh',
  'scripts/check-pr.test.ts',
];
const IMPLS = `${DOMAIN}/tp2_model/proofs/Impls.antt`;
const NEW_VECTOR = '{"rule":"isLiteModel","input":["a new question"],"expected":false}\n';

const repo = mkdtempSync(join(tmpdir(), 'check-pr-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const file = (path: string) => join(repo, path);
const write = (path: string, text: string) => {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), text);
};
const append = (path: string, text = '\n') => {
  mkdirSync(dirname(file(path)), { recursive: true });
  appendFileSync(file(path), text);
};
const replace = (path: string, from: string, to: string) => {
  const text = readFileSync(file(path), 'utf8');
  assert.ok(text.includes(from), `${path}: ${from}`);
  writeFileSync(file(path), text.replace(from, to));
};
/** The register of the mutations, as a run of the gate would leave it for these sources: the judge refuses an old one. */
const register = () => {
  const sources = execFileSync(process.execPath, [join(ROOT, 'rattle/tools/lint/index.ts'), '--root', file('rattle'), '--sources'], { encoding: 'utf8' }).trim();
  const rows = globSync('{core,rules/**}/tests/mutations/*.diff', { cwd: file('rattle') }).map((path) =>
    [path, createHash('sha256').update(readFileSync(join(file('rattle'), path))).digest('hex'), path.endsWith('.pair.diff') ? 'oracle' : 'proof', 'x\n'].join('\t'));
  const [digest] = readFileSync(file(MANIFEST), 'utf8').split(' ', 1);
  write(REGISTRY, `# sources ${sources} binary ${digest}\n${rows.join('')}`);
};

const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', 'rattle', 'console/rattle.ts', ...BOUNDARY], { encoding: 'utf8' });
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
register();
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
  register();
  git('add', '-A');
  git('commit', '-qm', 'change');
}
function judge(...options: string[]) {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, '--base=main', ...options], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${status} ${stdout}${stderr}`;
}
const accepts = (mode: string, change: () => void, ...options: string[]) => assert.match(check(change, ...options), new RegExp(`^0 [^]*accepted, mode ${mode}`));
const refuses = (why: RegExp, change: () => void, ...options: string[]) => {
  const verdict = check(change, ...options);
  assert.match(verdict, /^1 [^]*REFUSED, mode /);
  assert.match(verdict, why);
};
const IMPL = /a PR of implementation does not change/;
const BY_HAND = /changes only by the maintainer's hand/;

/** The vectors, each line changed or dropped. */
const eachVector = (edit: (line: string, at: number) => string | undefined) =>
  write(VECTORS, readFileSync(file(VECTORS), 'utf8').trimEnd().split('\n').map(edit).filter((line) => line !== undefined).join('\n') + '\n');
const newBody = () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'if bits != MINUS_ZERO { bits } else { 0 }');
const newContract = () => replace(RULE, 'ensures { result ≡ specs.score bits }', 'ensures { result ≡ specs.score (specs.score bits) }');
/** A rule with its test, the smallest PR of logic. */
const newLogic = () => { append(SPEC); append(VECTORS, NEW_VECTOR); };

test('accepts the console, a new body under the same contract, and a repaired proof', () => {
  accepts('impl', () => append(APP));
  accepts('impl', () => { newBody(); append(APP); });
  accepts('impl', () => append(PROOF));
});

test('refuses an implementation that touches what judges it', () => {
  refuses(/L06 .*contract of score changed/, newContract);
  for (const path of ['rattle/tools/lint/rules.ts', 'rattle/core/src/main.rt', 'rattle/.bazelrc', 'rattle/MODULE.bazel', 'rattle/run', 'rattle/unicorn.config.json']) refuses(IMPL, () => append(path));
  for (const path of [SPEC, VECTORS, 'rattle/core/proofs/Guarantee.antt', 'rattle/core/BUILD.bazel']) refuses(IMPL, () => append(path), '--mode=impl');
});

test('refuses an implementation that touches a public entry point, the transport, or proofs/Impls.antt', () => {
  for (const path of [`${DOMAIN}/tp2_model/src/lib.rt`, 'rattle/rules/00-wire/src/lib.rt', 'rattle/transports/sync-worker/index.ts', 'rattle/sandbox/host-bwrap/args.ts', IMPLS]) {
    refuses(IMPL, () => { append(path); newBody(); }, '--mode=impl');
  }
  refuses(IMPL, () => rmSync(file(`${DOMAIN}/tp2_qualify_wire/src/lib.rt`)), '--mode=impl');
});

test('refuses the files that only the maintainer integrates, in both modes', () => {
  for (const path of [...BOUNDARY, '.github/workflows/check.yml']) {
    refuses(BY_HAND, () => append(path));
    refuses(BY_HAND, () => { append(path); newLogic(); }, '--mode=promise');
  }
});

test('refuses a second place that starts the program', () => {
  refuses(/other files start the binary: console\/b\.ts instead of none/, () => write('console/b.ts', "import { spawn } from 'node:child_process';\nspawn('/usr/bin/bwrap', []);\n"));
});

test('refuses weaker promises that keep the name of the function', () => {
  const RESPOND = 'rattle/core/src/respond.rt';
  refuses(/L06 .*contract of respond changed/, () => {
    replace(RESPOND, '#[total]\npub fn respond', 'pub fn respond');
    append(RESPOND, '\nconst DECOY: &str = "\n#[total]\npub fn respond(body: &[u8]) -> Option<Vec<u8>>\n    ensures { result ≡ specs.respond body.now }\n{\n";\n');
  });
  refuses(/L04 .*decision\.rt/, () => append(RULE, '\n#[partial] pub fn sneaky() -> u8 { 0 }\n'));
});

test('refuses a symbolic link, also outside rattle/, and attributes that hide a file from the judge', () => {
  refuses(/evil\.rt is a symbolic link/, () => symlinkSync('/etc/hostname', file(`${DOMAIN}/tp2_model/src/evil.rt`)));
  refuses(/console\/b\.ts is a symbolic link/, () => symlinkSync('a.ts', file('console/b.ts')), '--mode=impl');
  refuses(/console\/a\.ts is a symbolic link/, () => { rmSync(file(APP)); symlinkSync('rattle.ts', file(APP)); });
  refuses(/\.gitattributes changes only by/, () => write('.gitattributes', '*.rt export-ignore\n'));
  refuses(/specs\/\.gitattributes changes only by/, () => { newLogic(); write(`${dirname(SPEC)}/.gitattributes`, '* export-ignore\n'); });
});

test('judges the commit, not the working tree', () => {
  const unsafe = () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'unsafe { bits }');
  // The commit is wrong, and the files on disk are those of main.
  commit(unsafe);
  git('checkout', '-q', '-f', 'main');
  assert.match(judge('--head=pr'), /^1 [^]*L01 .*unsafe/);
  commit(() => { unsafe(); newLogic(); });
  git('checkout', '-q', '-f', 'main');
  assert.match(judge('--head=pr', '--mode=promise'), /^1 [^]*L01 .*unsafe/);
  // The commit is right, and only the files on disk are wrong.
  commit(() => append(APP));
  unsafe();
  assert.match(judge(), /^0 [^]*accepted, mode impl/);
  git('checkout', '-q', '-f', 'main');
});

test('refuses a directory for artifacts, and a new domain without a schema', () => {
  refuses(/BUILD\.bazel is in a directory for artifacts/, () => { newLogic(); write(`${DOMAIN}/bin/tp2_evil/BUILD.bazel`, 'rattle_library(\n    name = "tp2_evil",\n)\n'); });
  refuses(/L13 .*05-new/, () => write('rattle/rules/05-new/tp2_new/BUILD.bazel', 'rattle_library(\n    name = "tp2_new",\n)\n'), '--mode=promise');
});

test('accepts a changed rule together with tests in the same domain', () => {
  accepts('promise', () => { newLogic(); newContract(); });
});

test('refuses a rule or its tests alone, tests of another domain, and a mix with the console', () => {
  refuses(/logic changed without tests in rules\/01-calificare/, () => append(SPEC));
  refuses(/reference tests changed without logic in rules\/01-calificare/, () => append(VECTORS, NEW_VECTOR));
  refuses(/logic changed without tests in rules\/00-wire/, () => { append('rattle/rules/00-wire/specs/Lib.antt'); append(VECTORS, NEW_VECTOR); });
  for (const path of [APP, 'rattle/core/src/main.rt']) refuses(new RegExp(`a PR of logic does not change ${path}`), () => { newLogic(); append(path); });
});

test('refuses fewer reference tests: deleted, renamed or cut', () => {
  refuses(/a reference test is gone: .*vectors\.jsonl/, () => { append(SPEC); rmSync(file(VECTORS)); });
  refuses(/a reference test is gone: .*decision-at-half/, () => { append(SPEC); git('mv', MUTATION, MUTATION.replace('at-half', 'moved')); });
  refuses(/lost (\d+) of \1 questions/, () => { append(SPEC); write(VECTORS, NEW_VECTOR); });
});

test('keeps every question of the vectors, while an answer may change with its rule', () => {
  const [first] = readFileSync(join(ROOT, VECTORS), 'utf8').split('\n', 1);
  refuses(/lost 1 of \d+ questions/, () => { append(SPEC); eachVector((line) => (line === first ? line.replace('"input":', '"input":[0],"was":') : line)); });
  refuses(/cannot be read as vectors/, () => { append(SPEC); append(VECTORS, 'not json\n'); });
  refuses(/cannot be read as vectors: .*without expected/, () => { append(SPEC); append(VECTORS, '{"rule":"isLiteModel","input":["no answer"]}\n'); });
  accepts('promise', () => { append(SPEC); eachVector((line) => JSON.stringify({ ...JSON.parse(line), expected: 'another' })); });
  accepts('promise', () => { append(SPEC); eachVector((line, at) => (at ? line : JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse())))); });
});

test('shows the vectors with a new answer, and only those', () => {
  const [first] = readFileSync(join(ROOT, VECTORS), 'utf8').split('\n', 1);
  const { rule } = JSON.parse(first);
  const one = check(() => { append(SPEC); eachVector((line, at) => (at ? line : JSON.stringify({ ...JSON.parse(line), expected: 'another' }))); });
  assert.match(one, /^0 [^]*vectors\.jsonl: 1 vectors have another answer/);
  assert.ok(one.split('\n').some((line) => line.includes(`[${JSON.stringify(rule)},`) && line.endsWith(' is now "another"')), one);
  // The same vectors in another spelling say nothing new.
  const none = check(() => { append(SPEC); eachVector((line, at) => (at ? line : `${line} `)); });
  assert.match(none, /^0 /);
  assert.doesNotMatch(none, /another answer/);
});

test('refuses what the linter refuses, and a branch it does not know', () => {
  refuses(/L01 .*unsafe/, () => replace(RULE, 'if bits == MINUS_ZERO { 0 } else { bits }', 'unsafe { bits }'));
  assert.match(check(() => append(APP), '--base=none'), /^2 [^]*unknown commit: none/);
  assert.equal(spawnSync('bash', [SCRIPT], { cwd: repo }).status, 2);
});
