#!/usr/bin/env node
// Regulile L01-L12 ale nucleului Rattle, fără dependențe. Se rulează din rattle/ (vezi `rattle/run lint`).
//   L01 nimic nu ocolește dovada; specs/ scriu valorile, nu le iau din cod   L07 fiecare `pub fn` din rules/ are o ecuație
//   L02 atributele țintelor Bazel sunt explicite                             L08 un singur #[test] pe crate, fără teste TS aici
//   L03 fără axiome și găuri în .antt                                        L09 fără teste care nu verifică nimic
//   L04 #[partial] doar pe teste                                             L10 mutații cinstite, pe fiecare fișier de regulă
//   L05 fiecare crate e legat în core, cu Guarantee și Laws importate        L11 un singur loc pornește binarul, izolat
//   L06 un PR de implementare nu schimbă semnături și contracte              L12 core/mutations.tsv e la zi
// Regulile sunt în lint-rules.ts. `--self` verifică, prin lint-self.ts, că fiecare chiar refuză ce trebuie.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  CLIENT, ENCODER, REGISTRY, code, countTests, importsLemma, lintClient, lintConsumer, lintContracts, lintEncoder, lintGuarantee,
  lintMutation, lintRegistry, lintText, linesOf, touchedBy, type Finding, type Mutant,
} from './lint-rules.ts';
import { selfTest } from './lint-self.ts';

const ROOT = process.cwd();

/** Every file under a directory. In rattle/ only its own bin/ and .bazel/ are skipped, which are built and not in Git: a name
 * skipped at any depth would hide a crate. A link is refused, since it may show a file these rules never read. */
function walk(dir: string, found: Finding[], out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(ROOT, path);
    if (rel === 'bin' || rel === '.bazel' || (rel.startsWith('..') && entry.name === 'node_modules')) continue;
    if (entry.isSymbolicLink()) found.push({ id: 'L01', file: rel, line: 1, msg: 'symbolic link' });
    else if (entry.isDirectory()) walk(path, found, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function lintRepo(base: string | undefined, head: string, skipRegistry: boolean): Finding[] {
  const found: Finding[] = [];
  const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
  const readOr = (rel: string) => (existsSync(join(ROOT, rel)) ? read(rel) : '');
  const files = walk(ROOT, found).map((path) => relative(ROOT, path)).sort();
  for (const rel of files) if (/\.(rt|antt|bazel|ts)$/.test(rel) || rel === '.bazelrc') lintText(rel, read(rel), found);
  for (const dir of ['console', 'nodes', 'scripts', 'packs']) {
    for (const path of walk(join(ROOT, '..', dir), found)) if (path.endsWith('.ts')) lintConsumer(relative(ROOT, path), readFileSync(path, 'utf8'), found);
  }
  lintClient(readOr(CLIENT), found);
  for (const rel of [ENCODER, CLIENT]) lintEncoder(rel, readOr(rel), found);
  lintGuarantee(readOr('core/proofs/Lib.antt'), readOr('core/proofs/Guarantee.antt'), found);

  const crates = files.filter((rel) => rel.startsWith('rules/') && rel.endsWith('/BUILD.bazel')).map(dirname);
  // Un crate ajunge în binar dacă îl cere core, direct sau printr-un alt crate.
  const linked = new Set<string>();
  const follow = (dir: string) => {
    for (const { 1: next } of linesOf(readOr(`${dir}/BUILD.bazel`)).map((raw) => code(raw, 'bzl')).join('\n').matchAll(/"\/\/(rules\/[^:"]+)/g)) {
      if (!linked.has(next)) { linked.add(next); follow(next); }
    }
  };
  follow('core');
  const mutations = files.filter((rel) => /\/tests\/mutations\/[^/]+\.diff$/.test(rel));
  const mutated = new Set(mutations.filter((rel) => !rel.endsWith('.pair.diff')).flatMap((rel) => touchedBy(read(rel))).map((path) => path.slice(2)));
  for (const crate of [...crates, 'core']) {
    const add = (id: string, msg: string) => found.push({ id, file: crate, line: 1, msg });
    if (crate !== 'core' && !linked.has(crate)) add('L05', 'nu ajunge în core');
    if (!files.includes(`${crate}/specs/Lib.antt`)) add('L05', 'lipsește specs/Lib.antt');
    for (const lemma of files.filter((rel) => rel.startsWith(`${crate}/lemmas/`))) {
      const name = /([^/]+)\.antt$/.exec(lemma)?.[1] ?? lemma;
      if (!importsLemma(readOr(`${crate}/proofs/Lib.antt`), name)) add('L05', `proofs/Lib.antt nu importă lemmas/${name}`);
    }
    const sources = files.filter((rel) => rel.startsWith(`${crate}/src/`) && rel.endsWith('.rt'));
    const tests = sources.reduce((sum, rel) => sum + countTests(read(rel)), 0);
    if (tests > 1) add('L08', `${tests} funcții #[test]; una singură verifică legătura cu codul mașină`);
    if (!sources.some((rel) => mutated.has(rel))) add('L10', 'crate fără mutație');
    for (const rel of sources) {
      if (!/\/(lib|tests)\.rt$/.test(rel) && !mutated.has(rel)) found.push({ id: 'L10', file: rel, line: 1, msg: 'fișier de regulă fără mutație simplă' });
    }
  }

  const mutants = new Map<string, Mutant>();
  const seen = new Map<string, string>();
  for (const rel of mutations) {
    const text = read(rel);
    const sha = createHash('sha256').update(text).digest('hex');
    const twin = seen.get(sha);
    if (twin) found.push({ id: 'L10', file: rel, line: 1, msg: `aceeași mutație ca ${twin}` });
    seen.set(sha, rel);
    mutants.set(rel, { sha, pair: rel.endsWith('.pair.diff') });
    lintMutation(rel, text, found);
  }
  if (!skipRegistry) lintRegistry(mutants, existsSync(join(ROOT, REGISTRY)) ? read(REGISTRY) : undefined, found);

  if (base) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: join(ROOT, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    const at = (ref: string, path: string) => {
      try { return git('show', `${ref}:${path}`); } catch { return undefined; }
    };
    for (const path of git('diff', '--no-renames', '--name-only', base, head, '--', 'rattle').split('\n').filter((it) => it.endsWith('.rt'))) {
      const before = at(base, path);
      if (before !== undefined) lintContracts(relative('rattle', path), before, at(head, path), found);
    }
  }
  return found;
}

const args = process.argv.slice(2);
const option = (name: string) => args.find((it) => it.startsWith(`--${name}=`))?.slice(name.length + 3);
const unknown = args.find((it) => !/^(--self|--skip-registry|--base=.+|--head=.+)$/.test(it));
if (unknown) {
  console.error(`lint: argument necunoscut: ${unknown}`);
  process.exit(2);
}
if (args.includes('--self')) selfTest();
else {
  const found = lintRepo(option('base'), option('head') ?? 'HEAD', args.includes('--skip-registry'));
  for (const { id, file, line, msg } of found) console.log(`${id} ${file}:${line} ${msg}`);
  if (found.length) {
    console.error(`lint: PICAT, ${found.length} probleme`);
    process.exit(1);
  }
  console.log('lint: PASS');
}
