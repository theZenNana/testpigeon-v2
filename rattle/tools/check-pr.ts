// The boundary between a PR of logic and one of implementation. The judge is the one of --base, not the one that the PR brings,
// and what it judges is the whole commit --head: the working tree is never read.
//   promise  changes rules: schema.json, specs/, lemmas/, src/ and proofs/, with tests in exactly the same domains, and no
//            application code. It lists the vectors that have another answer and the native tests that changed, for the
//            reviewer to go through. No question, no native test and no schema.json goes away
//   impl     changes the application or the bodies of functions: signatures, contracts, schemas and reference tests stay, and
//            the native ones, in tests.rt or under any #[test], are reference tests too
//   auto     promise if the PR touches a schema.json, specs/, lemmas/, tests/, a BUILD.bazel or Guarantee.antt, otherwise impl
// In both modes every generated *_wire crate of the commit must be, byte for byte, what the gen-wire of the judge writes from
// the schema.json of its domain: a generated file is never edited by hand, whatever else the PR changes. In a project with
// unicorn.config.json the lint (L13) also refuses a new domain without a schema.json and a router written by hand. Only the
// maintainer can excuse a domain, in legacyDomains, because neither mode changes the config. A router that gen-dispatch wrote at
// the base stays a generated one, even beside such a domain.
// Neither mode changes the judge and what it stands on: the tools and options of rattle/, core/src/main.rt, the transport with
// its tests and package.json, the workflows. The maintainer integrates those by hand.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { frameOf } from './lint/parser.ts';
import { startsSandbox, REGISTRY, isTestFile, lintFrame } from './lint/rules.ts';
import { codeAround, domainDirs, encodersOf, lintRepo, packageOf, projectOf, transportOf, walk, wireDrift } from './lint/repo.ts';

export type Mode = 'promise' | 'impl';
export type Verdict = { mode: Mode; base: string; from: string; head: string; files: number; refusals: string[]; notes: string[] };
class Unusable extends Error {}

/** Git on one repository, whatever GIT_* the caller has, and never through its working tree. */
export type Git = (...args: string[]) => string;
export function gitOf(gitDir: string): Git {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return (...args) => {
    const { status, stdout, stderr } = spawnSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 30 });
    if (status !== 0) throw new Unusable(`git ${args[0]}: ${stderr.trim() || 'failed'}`);
    return stdout;
  };
}
export function gitDirHere(): string {
  const { status, stdout } = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' });
  if (status !== 0) throw new Unusable('not in a git repository');
  return stdout.trim();
}
export function commitOf(git: Git, ref: string): string {
  try {
    return git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`).trim();
  } catch {
    throw new Unusable(`unknown commit: ${ref}`);
  }
}

/** A commit, or a part of it, as files. */
export function extract(gitDir: string, commit: string, to: string, ...paths: string[]) {
  mkdirSync(to, { recursive: true });
  const archive = `${to}.tar`;
  gitOf(gitDir)('archive', `--output=${archive}`, commit, ...paths);
  const file = openSync(archive, 'r');
  const { status, stderr } = spawnSync('tar', ['-x', '-C', to], { stdio: [file, 'ignore', 'pipe'], encoding: 'utf8' });
  closeSync(file);
  rmSync(archive);
  if (status !== 0) throw new Unusable(`tar: ${stderr}`);
}

const lines = (text: string) => text.split('\0').filter(Boolean);

// ---- Vectors

function jq(program: string, text: string): string[] {
  const { status, stdout, stderr, error } = spawnSync('jq', ['-cS', program], { input: text, encoding: 'utf8', maxBuffer: 1 << 30 });
  // After an error in one row jq goes on, and its status is that of the last row.
  if (error || status !== 0 || stderr) throw new Error(stderr?.trim().split('\n')[0] || `jq: ${error?.message}`);
  return stdout.split('\n').filter(Boolean);
}
const QUESTION = 'if type == "object" and (.rule | type) == "string" and has("input") then [.rule, .input] else error("a vector without rule or input") end';
/** `null` is an answer, and a missing one is not. */
const ANSWER = 'if has("expected") then .expected else error("a vector without expected") end';

/** What a vector asks is its rule and its input. A rule that changes may change the answer, but no question goes away. */
export function compareVectors(path: string, before: string, after: string): { refusals: string[]; notes: string[] } {
  const refusals: string[] = [];
  const notes: string[] = [];
  const answers = (text: string, answer: string) => {
    const questions = jq(QUESTION, text);
    const all = jq(answer, text);
    const known = new Map<string, string>();
    questions.forEach((question, at) => {
      if ((known.get(question) ?? all[at]) !== all[at]) refusals.push(`${path} has two answers for ${question.slice(0, 200)}`);
      known.set(question, all[at]);
    });
    return known;
  };
  let was: Map<string, string>;
  let is: Map<string, string>;
  try {
    // An old jq reads every number as a double, and two questions could become one.
    if (jq('.', '18446744073709551615')[0] !== '18446744073709551615') throw new Error('this jq rounds large integers; use 1.7 or later');
    // An old vector may lack its answer, so that a PR can add it.
    [was, is] = [answers(before, '.expected'), answers(after, ANSWER)];
  } catch (error) {
    return { refusals: [`${path} cannot be read as vectors: ${(error as Error).message}`], notes };
  }
  const lost = [...was.keys()].filter((it) => !is.has(it)).toSorted();
  if (lost.length) refusals.push(`${path} lost ${lost.length} of ${was.size} questions (rule, input), the first ${lost[0].slice(0, 200)}`);
  const changed = [...was].filter(([question, answer]) => is.has(question) && is.get(question) !== answer);
  if (changed.length) notes.push(`${path}: ${changed.length} vectors have another answer. The PR has to explain each`, ...changed.map(([question, answer]) => `  ${question}: ${answer} is now ${is.get(question)}`));
  const added = [...is.keys()].filter((it) => !was.has(it)).length;
  if (added) notes.push(`${path}: ${added} new vectors`);
  return { refusals, notes };
}

/** The native tests of one .rt file. Logic may change what a test checks, but no test goes away. */
function compareTests(path: string, before: string, after: string): { refusals: string[]; notes: string[] } {
  try {
    const [was, is] = [frameOf(before).tests, frameOf(after).tests];
    // An import or a helper of the tests is not one.
    const gone = was.filter(({ name, text }) => /# \[ test \]|\] mod \w/.test(text) && !is.some((it) => it.name === name));
    const changed = was.filter(({ name, text }) => is.some((it) => it.name === name) && !is.some((it) => it.text === text));
    return {
      refusals: gone.map(({ name }) => `a reference test is gone: ${path} (${name})`),
      notes: changed.map(({ name }) => `${path}: the reference test ${name} changed. The PR has to explain it`),
    };
  } catch (error) {
    return { refusals: [`the native tests of ${path} cannot be compared: ${(error as Error).message}`], notes: [] };
  }
}

// ---- Paths

/** Outside rattle/, what starts the binary and what decides which checks run, as it was at the base. */
export function boundaryOf(repository: string): { transport: string[]; frozen: Set<string> } {
  const root = join(repository, 'rattle');
  const code = codeAround(root);
  const transport = transportOf(code);
  const near = [...transport, ...encodersOf(code, transport)];
  const { binary } = projectOf(root);
  const speaksOf = [binary, 'bwrap', 'vectors.jsonl', ...near.map((path) => `/${basename(path)}`)];
  const tests = [...code].filter(([path, text]) => isTestFile(path) && near.some((it) => dirname(it) === dirname(path)) && speaksOf.some((it) => text.includes(it))).map(([path]) => path);
  const packages = transport.filter((path) => startsSandbox(code.get(path)!)).map((path) => packageOf(repository, path)).filter((it) => it !== undefined);
  return { transport, frozen: new Set([...transport, ...tests, ...packages, 'package.json']) };
}
const isInfra = (path: string) => /^\.github\/|(?:^|\/)check-(?:pr|rattle)[^/]*$|(?:^|\/)seccomp[^/]*\.json$|(?:^|\/)\.git(?:attributes|modules)$/.test(path);

/** The TypeScript that gen-wire writes, from the schema.json of its domain. */
const CODEC = /^(rattle\/rules\/\d{2}-[^/]+)\/[^/]+_wire\/ts\/codec(?:\.boundary\.test)?\.ts$/;

const SCHEMA = /^(rattle\/rules\/\d{2}-[^/]+)\/schema\.json$/;
const ROUTER = 'rattle/core/src/respond.rt';
/** The three files that `gen-dispatch` writes. Changing only them when wiring a new/updated domain does not require a dummy core test. */
const ROUTER_FILES = new Set([ROUTER, 'rattle/core/specs/Lib.antt', 'rattle/core/BUILD.bazel']);

/** Why the generated crates of a commit, extracted in `repository`, are not what gen-wire writes. The same comparison as in the
 * lint, which makes it only for a project with a config. */
export function generatedDrift(repository: string, wirePath: string): string[] {
  const root = join(realpathSync(repository), 'rattle');
  return domainDirs(root, { wirePath }).flatMap((name) => wireDrift(root, name)).map((why) => `rattle/${why}`);
}

function pathRules(wirePath: string, hasRegister: boolean) {
  const crate = `(?:wire|${RegExp.escape(wirePath)}|rules/\\d{2}-[^/]+(?:/[^/]+)?)`;
  const written = hasRegister ? 'mutations\\.tsv|manifest\\.sha256' : 'mutations\\.tsv';
  return {
    common: new RegExp(`^rattle/(?:README\\.md|core/(?:${written}|src/(?!main\\.rt$)[^/]+\\.rt|proofs/(?:Events|Invariants|Lib)\\.antt)|${crate}/(?:src/.+\\.rt|proofs/.+\\.antt))$`),
    promised: new RegExp(`^rattle/(?:core/(?:BUILD\\.bazel|specs/.+|tests/.+|proofs/Guarantee\\.antt)|${crate}/(?:BUILD\\.bazel|specs/.+|lemmas/.+|tests/.+)|rules/\\d{2}-[^/]+/schema\\.json)$|${CODEC.source}`),
    // The specification reaches the public functions of a crate through the first two, and tests.rt has its native test.
    judged: new RegExp(`^rattle/(?:${crate}/src/lib\\.rt|.+/proofs/(?:.+/)?Impls\\.antt|.+/src/(?:.+/)?tests\\.rt)$`),
    domain: new RegExp(`^rattle/(rules/[^/]+|core|wire|${RegExp.escape(wirePath)})/`),
  };
}

/** Judges the commit `head` against where it left `base`. */
export function judge(gitDir: string, baseRef: string, headRef: string, asked: Mode | 'auto' = 'auto'): Verdict {
  const git = gitOf(gitDir);
  const [base, head] = [commitOf(git, baseRef), commitOf(git, headRef)];
  let from: string;
  try {
    from = git('merge-base', base, head).trim();
  } catch {
    throw new Unusable(`no common ancestor with ${baseRef}`);
  }
  const refusals: string[] = [];
  const notes: string[] = [];
  const refuse = (message: string) => void refusals.push(message);

  // The whole tree of the PR, not only what it changed.
  const tree = lines(git('ls-tree', '-r', '-z', head)).map((row) => ({ mode: row.slice(0, 6), path: row.slice(row.indexOf('\t') + 1) }));
  for (const { mode, path } of tree) {
    if (mode === '120000') refuse(`${path} is a symbolic link`);
    if (mode === '160000') refuse(`${path} is a submodule`);
    if (/^rattle\/(?:.+\/)?(?:bin|build|\.bazel)\//.test(path)) refuse(`${path} is in a directory for artifacts`);
    if (/\.(?:axioms|unproved)$/.test(path)) refuse(`${path} is an artifact of a build without proofs`);
  }

  // --no-renames: a rename shows as a deletion and an addition, so both paths are judged.
  const changes = lines(git('diff', '-z', '--no-renames', '--name-status', from, head));
  const changed = changes.flatMap((state, at) => (at % 2 ? [] : [{ state, path: changes[at + 1] }]));
  const isReference = (path: string) => /^rattle\/.*(?:\/(?:specs|lemmas|tests)\/|\/BUILD\.bazel$|\/proofs\/Guarantee\.antt$)|^rattle\/rules\/[^/]+\/schema\.json$/.test(path);
  const mode = asked === 'auto' ? (changed.some(({ path }) => isReference(path)) ? 'promise' : 'impl') : asked;

  const work = mkdtempSync(join(tmpdir(), 'check-pr-'));
  try {
    const [was, is] = [join(work, 'base'), join(work, 'head')];
    extract(gitDir, from, was);
    extract(gitDir, head, is);
    if (!existsSync(join(was, 'rattle/core'))) throw new Unusable('the base has no rattle/core; the maintainer installs the first one by hand');
    // `git archive` leaves out what .gitattributes says. What is not here was not judged.
    const here = new Set(walk(is, '.').map(({ path }) => path));
    const unseen = tree.filter(({ mode: it, path }) => it !== '160000' && !here.has(path));
    if (unseen.length) refuse(`${unseen[0].path} is in the commit, but not in its archive`);

    const { wirePath, hasConfig } = projectOf(join(was, 'rattle'));
    const registry = join(was, 'rattle', REGISTRY);
    // Without its first line, the register of an older project does not say what it was made from.
    const headLine = existsSync(registry) ? readFileSync(registry, 'utf8') : '';
    const hasRegister = hasConfig || headLine.startsWith('# sources ');
    const { transport, frozen } = boundaryOf(was);
    const { common, promised, judged, domain } = pathRules(wirePath, hasRegister);
    const [ruled, tested] = [new Set<string>(), new Set<string>()];
    for (const { state, path } of changed) {
      if (frozen.has(path) || isInfra(path)) refuse(`${path} changes only by the maintainer's hand`);
      else if (state === 'D' && /^rattle\/.*tests\//.test(path)) refuse(`a reference test is gone: ${path}`);
      // Without its schema a generated codec would no longer be checked against anything.
      else if (state === 'D' && SCHEMA.test(path)) refuse(`${path} is gone`);
      else if (mode === 'impl') {
        if (path.startsWith('rattle/') && (!common.test(path) || judged.test(path))) refuse(`a PR of implementation does not change ${path}`);
      } else if (!common.test(path) && !promised.test(path)) refuse(`a PR of logic does not change ${path}`);
      const schema = CODEC.exec(path)?.[1].concat('/schema.json');
      if (schema && !changed.some((it) => it.path === schema)) refuse(`${path} changed without ${schema}`);
      const of = domain.exec(path)?.[1];
      if (of && path.includes('/tests/')) tested.add(of);
      else if (of && /\/(?:specs|lemmas|src)\/|\/BUILD\.bazel$|\/Guarantee\.antt$|\/schema\.json$/.test(path)) ruled.add(of);
    }
    const now = transportOf(codeAround(join(is, 'rattle')));
    if (now.join() !== transport.join()) refuse(`other files start the binary: ${now.join(', ') || 'none'} instead of ${transport.join(', ') || 'none'}`);

    const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : undefined);
    const hasBanner = (dir: string) => /^\/\/ GENERATED BY unicorn gen-dispatch\b/.test(read(dir, ROUTER) ?? '');
    const coreLogicFiles = changed.filter(({ path }) => path.startsWith('rattle/core/') && !/^rattle\/core\/(?:mutations\.tsv|manifest\.sha256)$/.test(path)).map(({ path }) => path);
    const generatedRouterOnly = hasConfig
      && coreLogicFiles.length > 0
      && coreLogicFiles.every((path) => ROUTER_FILES.has(path))
      && [...ruled].some((it) => it.startsWith('rules/'))
      && hasBanner(is);
    // legacyDomains excuses a router that was always by hand. From the head alone nobody can tell it from this one.
    if (hasBanner(was) && !hasBanner(is)) refuse(`${ROUTER} was written by gen-dispatch and does not go back to a router by hand`);
    // The same one-way latch holds for every generated *_dispatch crate: once gen-dispatch wrote it at the base, it stays generated.
    const DISPATCH_BANNER = /^\/\/ GENERATED BY unicorn gen-dispatch\b/;
    const dispatchChecked = new Set<string>();
    for (const { path } of changed) {
      const m = /^(rattle\/rules\/\d{2}-[\w-]+\/\w+_dispatch)\//.exec(path);
      if (m) dispatchChecked.add(`${m[1]}/src/lib.rt`);
    }
    for (const lib of dispatchChecked) {
      if (DISPATCH_BANNER.test(read(was, lib) ?? '') && !DISPATCH_BANNER.test(read(is, lib) ?? '')) {
        refuse(`${lib} was written by gen-dispatch and does not go back to a dispatcher by hand`);
      }
    }
    if (mode === 'promise') {
      for (const it of ruled) if (!tested.has(it) && !(it === 'core' && generatedRouterOnly)) refuse(`logic changed without tests in ${it}`);
      for (const it of tested) if (!ruled.has(it)) refuse(`reference tests changed without logic in ${it}`);
      for (const { state, path } of changed) {
        const isVectors = state !== 'D' && /^rattle\/.*tests\/.*\.jsonl$/.test(path);
        if (!isVectors && (state === 'A' || !/^rattle\/.*\.rt$/.test(path))) continue;
        const { refusals: lost, notes: other } = (isVectors ? compareVectors : compareTests)(path, read(was, path) ?? '', read(is, path) ?? '');
        refusals.push(...lost);
        notes.push(...other);
      }
    } else {
      for (const { state, path } of changed) {
        if (state === 'A' || !/^rattle\/.*\.rt$/.test(path)) continue;
        for (const { id, file, line, msg } of lintFrame(path, read(was, path) ?? '', read(is, path))) refuse(`${id} ${file}:${line} ${msg}`);
      }
    }
    for (const { id, file, line, msg } of lintRepo(join(is, 'rattle'), !hasRegister)) refuse(`${id} ${file}:${line} ${msg}`);
    // The whole tree, like the lint: a schema.json with only its whitespace changed does not open its codec to a hand edit.
    for (const drift of generatedDrift(is, wirePath)) refuse(drift);
    if (!hasRegister) notes.push(`${REGISTRY} does not say which sources it was made from, so it was not compared with them`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { mode, base, from, head, files: changed.length, refusals: [...new Set(refusals)], notes };
}

/** The files of the judge. It runs from a copy of the base's. */
const JUDGE = ['rattle/tools', 'rattle/schemas'];

function main(): number {
  const { values } = parseArgs({ options: { mode: { type: 'string', default: 'auto' }, base: { type: 'string' }, head: { type: 'string', default: 'HEAD' }, json: { type: 'boolean' } } });
  if (!values.base || !['auto', 'promise', 'impl'].includes(values.mode)) throw new Unusable('usage: check-pr.sh --base=<ref> [--head=<ref>] [--mode=auto|promise|impl] [--json]');
  const gitDir = gitDirHere();
  const git = gitOf(gitDir);
  const base = commitOf(git, values.base);
  if (!process.env.UNICORN_JUDGE) {
    if (git('ls-tree', base, 'rattle/tools/check-pr.ts')) {
      const work = mkdtempSync(join(tmpdir(), 'judge-'));
      try {
        extract(gitDir, base, work, ...JUDGE.filter((path) => git('ls-tree', base, path)));
        const args = [join(work, 'rattle/tools/check-pr.ts'), `--mode=${values.mode}`, `--base=${base}`, `--head=${commitOf(git, values.head)}`, ...(values.json ? ['--json'] : [])];
        return spawnSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, GIT_DIR: gitDir, UNICORN_JUDGE: base } }).status ?? 2;
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    console.error(`check-pr: ${values.base} has no judge of the kit yet, so the one of ${import.meta.dirname} judges`);
  }
  const verdict = judge(gitDir, base, values.head, values.mode as Mode | 'auto');
  const { mode, files, refusals, notes } = verdict;
  if (values.json) console.log(JSON.stringify(verdict, null, 2));
  else for (const note of notes) console.log(`check-pr: ${note}`);
  for (const refusal of refusals) console.error(`check-pr: refused, ${refusal}`);
  if (refusals.length) console.error(`check-pr: REFUSED, mode ${mode}, ${refusals.length} reasons`);
  else if (!values.json) console.log(`check-pr: accepted, mode ${mode}, ${files} files`);
  return refusals.length ? 1 : 0;
}

if (import.meta.main) {
  // `stripTypeScriptTypes`, under gen-wire, is still experimental and warns on every run.
  process.removeAllListeners('warning');
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`check-pr: ${error instanceof Unusable ? error.message : (error as Error).stack}`);
    process.exitCode = 2;
  }
}
