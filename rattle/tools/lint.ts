#!/usr/bin/env node
// Regulile L01-L12 ale nucleului Rattle, fără dependențe. Se rulează din rattle/ (vezi `rattle/run lint`).
//   L01 nimic nu ocolește dovada; specs/ scriu valorile, nu le iau din cod   L07 fiecare `pub fn` din rules/ are o ecuație
//   L02 atributele țintelor Bazel sunt explicite                             L08 un singur #[test] pe crate, fără teste TS aici
//   L03 fără axiome și găuri în .antt                                        L09 fără teste care nu verifică nimic
//   L04 #[partial] doar pe teste                                             L10 mutații cinstite, pe fiecare fișier de regulă
//   L05 fiecare crate e legat în core, cu Guarantee și Laws importate        L11 un singur loc pornește binarul, izolat
//   L06 un PR de implementare nu schimbă semnături și contracte              L12 core/mutations.tsv e la zi
// `--self` verifică întâi că fiecare regulă chiar refuză ce trebuie.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

type Finding = { id: string; file: string; line: number; msg: string };
type Kind = 'rt' | 'antt' | 'ts' | 'bzl';

const ROOT = process.cwd();
const CLIENT = '../console/rattle.ts';
const REGISTRY = 'core/mutations.tsv';

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['.bazel', '.git', 'node_modules', 'bin'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

const COMMENT: Record<Kind, RegExp> = { rt: /\/\/.*$/, ts: /\/\/.*$/, antt: /--.*$/, bzl: /#.*$/ };
const code = (line: string, kind: Kind) => line.replace(COMMENT[kind], '');
const kindOf = (path: string): Kind => (path.endsWith('.rt') ? 'rt' : path.endsWith('.antt') ? 'antt' : path.endsWith('.ts') ? 'ts' : 'bzl');
const linesOf = (text: string) => text.split(/\r?\n/);
const withoutBlocks = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (it) => it.replace(/[^\n]/g, ' '));

const ESCAPES: [RegExp, string][] = [
  [/proved\s*=\s*False/, 'proved = False'],
  [/--unproved/, '--unproved'],
  [/\brattle_join\b/, 'rattle_join pierde verdictul x86-64'],
  [/\bchoice_options\b/, 'choice_options'],
  [/\baxioms\s*=/, 'atributul axioms'],
  [/#!?\[unconfined\]/, '#[unconfined]'],
  [/#!\[dialect\(/, 'dialectul Rust'],
  [/\bunsafe\b/, 'unsafe'],
  [/\bextern\s+"/, 'extern'],
  [/\bspec\s*\{/, 'spec { } brut, care ocolește totalitatea'],
  [/\bmacro_rules!/, 'macro_rules!'],
  [/name\s*=\s*"[^"]*_dev"/, 'țintă *_dev; folosește NUME.dev'],
];

function lintText(rel: string, text: string, found: Finding[]) {
  const kind = kindOf(rel);
  const add = (id: string, line: number, msg: string) => found.push({ id, file: rel, line, msg });
  const lines = linesOf(text);

  if (/^(core|rules)\//.test(rel) || rel === 'MODULE.bazel' || rel === '.bazelrc') {
    lines.forEach((raw, at) => {
      for (const [bad, msg] of ESCAPES) if (bad.test(code(raw, kind))) add('L01', at + 1, `interzis: ${msg}`);
    });
  }
  if (kind === 'antt' && rel.includes('/specs/')) {
    const clean = lines.map((raw) => code(raw, 'antt')).join('\n');
    // Un import poate continua pe rândurile indentate de sub el.
    const imports = [...clean.matchAll(/^from\s+Rattle\.\S+\.types\s+use\b[^\n]*(?:\n[ \t]+[^\n]*)*/gm)];
    let rest = clean;
    for (const { 0: block, index } of imports) {
      if (/\b[A-Z][A-Z0-9_]+\b/.test(block)) add('L01', clean.slice(0, index).split('\n').length, 'specs/ iau o constantă din cod; scrie valoarea');
      rest = rest.replace(block, block.replace(/[^\n]/g, ' '));
    }
    linesOf(rest).forEach((raw, at) => {
      if (/\btypes\./.test(raw)) add('L01', at + 1, 'specs/ scriu valori, nu types.*');
    });
  }

  if (rel.endsWith('BUILD.bazel')) {
    for (const { 1: rule, 2: body, index } of text.matchAll(/rattle_(library|binary|test)\s*\(([\s\S]*?)\n\)/g)) {
      const needed = ['proved = True', ...(rule === 'binary' ? ['fallback = False', 'o3 = True', 'whole_program = True'] : [])];
      for (const it of needed) {
        if (!linesOf(body).some((line) => code(line, 'bzl').trim() === it + ',')) add('L02', text.slice(0, index).split('\n').length, `rattle_${rule} fără ${it}`);
      }
    }
  }

  if (kind === 'antt') {
    lines.forEach((raw, at) => {
      const line = code(raw, 'antt');
      if (/\baxiom\b/.test(line)) add('L03', at + 1, 'axiomă');
      if (/(^|[\s(])\?([\s)]|$)/.test(line)) add('L03', at + 1, 'gaură `?` într-o demonstrație');
    });
  }
  if (kind === 'rt') lintRattle(rel, linesOf(withoutBlocks(text)).map((raw) => code(raw, 'rt')), add);
  if (kind === 'ts') lintTypeScript(rel, lines.map((raw) => code(raw, 'ts')), add);
}

function lintRattle(rel: string, lines: string[], add: (id: string, line: number, msg: string) => void) {
  lines.forEach((raw, at) => {
    const line = raw.trim();
    const isTest = (index: number) => lines[index]?.trim() === '#[test]';
    if (line === '#[partial]' && !isTest(at - 1) && !isTest(at + 1)) add('L04', at + 1, '#[partial] e permis doar pe #[test]');
    if (line === '#[test]') {
      let depth = 0;
      let body = '';
      for (const next of lines.slice(at)) {
        body += next + '\n';
        depth += (next.match(/\{/g)?.length ?? 0) - (next.match(/\}/g)?.length ?? 0);
        if (depth <= 0 && body.includes('{')) break;
      }
      if (!/\bassert(_eq|_ne)?!/.test(body)) add('L09', at + 1, 'test fără nicio verificare');
    }
    if (/assert!\(\s*true\s*\)/.test(line) || /assert_eq!\(\s*([^,]+?)\s*,\s*\1\s*\)/.test(line)) add('L09', at + 1, 'verificare mereu adevărată');
    if (rel.startsWith('rules/') && /^pub\s+fn\s/.test(line)) {
      const end = lines.findIndex((next, index) => index >= at && next.trim() === '{');
      const header = lines.slice(at, end < 0 ? undefined : end).join(' ');
      const equation = /\bensures\s*\{(.*)\}/.exec(header)?.[1].split('≡').map((side) => side.trim().replace(/\s+/g, ' ')) ?? [];
      if (equation.length < 2) add('L07', at + 1, '`pub fn` fără ecuație în `ensures`');
      else if (equation.some((side) => !side) || equation[0] === equation[1]) add('L07', at + 1, '`ensures` nu spune nimic');
    }
  });
}

function lintTypeScript(rel: string, lines: string[], add: (id: string, line: number, msg: string) => void) {
  if (/(-check|\.test|\.spec)\.ts$/.test(rel)) add('L08', 1, 'testele TypeScript stau în console/, iar aici doar vectorii și mutațiile');
  if (rel === 'tools/lint.ts') return;
  lines.forEach((line, at) => {
    if (/assert\.ok\(\s*true\s*\)|assert\.(equal|deepEqual)\(\s*([^,]+?)\s*,\s*\2\s*[,)]/.test(line)) add('L09', at + 1, 'verificare mereu adevărată');
    if (/node:child_process/.test(line)) add('L11', at + 1, 'doar console/rattle.ts pornește procese');
    if (/tp2_core|console\/rattle|\.rt\b|\.antt\b/.test(line)) add('L11', at + 1, 'generatorul vectorilor nu depinde de codul nou');
    if (/--unproved|\.unproved/.test(line)) add('L11', at + 1, 'referință la un build nedovedit');
  });
}

/** Adaptorul din consolă: izolat, cu digest obligatoriu și fără conversii care schimbă tipul. */
function lintClient(text: string, found: Finding[]) {
  const add = (line: number, msg: string) => found.push({ id: 'L11', file: CLIENT, line, msg });
  for (const needed of ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session', '--ro-bind', 'core/manifest.sha256', 'createHash']) {
    if (!linesOf(text).some((raw) => code(raw, 'ts').includes(needed))) add(1, `lipsește ${needed}`);
  }
  linesOf(text).forEach((raw, at) => {
    if (/\bString\(/.test(code(raw, 'ts'))) add(at + 1, 'o conversie ascunde un câmp cu alt tip');
  });
}

function lintConsumer(rel: string, text: string, found: Finding[]) {
  if (rel === CLIENT || rel.endsWith('.test.ts')) return;
  linesOf(text).forEach((raw, at) => {
    if (/tp2_core|TP2_RATTLE_/.test(code(raw, 'ts'))) found.push({ id: 'L11', file: rel, line: at + 1, msg: 'doar console/rattle.ts pornește binarul' });
  });
}

/** Fișierele pe care le atinge o mutație. */
const touchedBy = (diff: string) => [...diff.matchAll(/^\+\+\+\s+(\S+)/gm)].map((it) => it[1]);

function lintMutation(rel: string, text: string, found: Finding[]) {
  const add = (msg: string) => found.push({ id: 'L10', file: rel, line: 1, msg });
  const domain = rel.split('/tests/mutations/')[0];
  const touched = touchedBy(text);
  if (touched.some((path) => !path.startsWith(`b/${domain}/`))) add(`calea trebuie să înceapă cu b/${domain}/`);
  const inside = (dir: string) => touched.filter((path) => new RegExp(`/${dir}/[^/]+$`).test(path)).length;
  const branches = (header: string) => (new RegExp(`^#\\s*${header}:\\s*(.+)$`, 'm').exec(text)?.[1] ?? '').split('|').map((it) => it.trim());
  if (rel.endsWith('.pair.diff')) {
    if (!/^#\s*expect-killer:\s*oracle\s*$/m.test(text)) add('perechea nu are `# expect-killer: oracle`');
    if (branches('expect-oracle').some((it) => !/AssertionError|[Mm]ismatch/.test(it))) add('fiecare ramură din `# expect-oracle:` cere AssertionError sau mismatch');
    if (touched.length !== 2 || inside('specs') !== 1 || inside('src') !== 1) add('perechea atinge exact un fișier din specs/ și unul din src/');
  } else {
    // Un `has goals` singur s-ar potrivi cu orice dovadă picată.
    const isNamed = (it: string) => /\S.*has goals|its_claim|may_panic|Guarantee|expected type|CleanEof|BadFrame/.test(it) && !/^\.[*+]?\s*has goals/.test(it);
    if (branches('expect').some((it) => !isNamed(it))) add('fiecare ramură din `# expect:` numește dovada care pică');
    if (touched.length !== 1 || inside('src') !== 1) add('mutația simplă atinge exact un fișier din src/');
  }
  const changed = linesOf(text).filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line) && code(line.slice(1), 'rt').trim());
  if (!changed.length) add('mutația schimbă doar comentarii');
}

type Mutant = { sha: string; pair: boolean };
function lintRegistry(mutants: Map<string, Mutant>, registry: string | undefined, found: Finding[]) {
  const add = (file: string, msg: string) => found.push({ id: 'L12', file, line: 1, msg });
  if (registry === undefined) return add(REGISTRY, 'lipsește; rulează rattle/run mutate');
  const rows = linesOf(registry).filter((line) => line && !line.startsWith('#')).map((line) => line.split('\t'));
  const known = new Map(rows.map(([path, sha, killer]) => [path, { sha, killer }]));
  for (const [path, { sha, pair }] of mutants) {
    const row = known.get(path);
    if (!row) add(path, `lipsește din ${REGISTRY}`);
    else if (row.sha !== sha) add(path, `alt conținut decât în ${REGISTRY}; rulează rattle/run mutate`);
    else if (row.killer !== (pair ? 'oracle' : 'proof')) add(path, `omorâtă de ${row.killer}`);
  }
  for (const path of known.keys()) if (!mutants.has(path)) add(path, `e în ${REGISTRY}, dar nu mai există`);
  if (![...mutants.values()].some(({ pair }) => pair)) add(REGISTRY, 'nicio pereche omorâtă de oracol');
}

/** Semnătura, atributele și contractul fiecărei funcții. */
function headersOf(text: string): Map<string, string> {
  const lines = linesOf(withoutBlocks(text)).map((raw) => code(raw, 'rt').trim());
  const headers = new Map<string, string>();
  lines.forEach((line, at) => {
    const name = /^(?:pub\s+)?fn\s+(\w+)/.exec(line)?.[1];
    if (!name) return;
    let first = at;
    while (lines[first - 1]?.startsWith('#[')) first--;
    const end = lines.findIndex((next, index) => index >= at && next.endsWith('{'));
    headers.set(name, lines.slice(first, end < 0 ? undefined : end + 1).join(' ').replace(/\s+/g, ' '));
  });
  return headers;
}
function lintContracts(rel: string, before: string, after: string | undefined, found: Finding[]) {
  const now = headersOf(after ?? '');
  for (const [name, header] of headersOf(before)) {
    if (now.get(name) !== header) found.push({ id: 'L06', file: rel, line: 1, msg: `semnătura sau contractul lui ${name} s-a schimbat` });
  }
}

const importsLemma = (proofs: string, name: string) =>
  linesOf(proofs).some((raw) => new RegExp(`^\\s*from\\s+Rattle\\.\\S+\\.Lemmas\\.${name}\\s+use\\b`).test(code(raw, 'antt')));

function lintGuarantee(lib: string, guarantee: string, found: Finding[]) {
  const add = (file: string, msg: string) => found.push({ id: 'L05', file, line: 1, msg });
  if (!linesOf(lib).some((raw) => code(raw, 'antt').trim() === 'pub mod Guarantee')) add('core/proofs/Lib.antt', 'lipsește `pub mod Guarantee`');
  const clean = linesOf(guarantee).map((raw) => code(raw, 'antt').trim());
  for (const needed of ['its_claim = refl', 'may_panic = false;', 'always = AlwaysOfCalls specs.Serving;']) {
    if (!clean.includes(needed)) add('core/proofs/Guarantee.antt', `lipsește \`${needed}\``);
  }
}

function lintRepo(base: string | undefined, head: string, skipRegistry: boolean): Finding[] {
  const found: Finding[] = [];
  const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
  const readOr = (rel: string) => (existsSync(join(ROOT, rel)) ? read(rel) : '');
  const files = walk(ROOT).map((path) => relative(ROOT, path)).sort();
  for (const rel of files) if (/\.(rt|antt|bazel|ts)$/.test(rel) || rel === '.bazelrc') lintText(rel, read(rel), found);
  for (const dir of ['console', 'nodes', 'scripts', 'packs']) {
    for (const path of walk(join(ROOT, '..', dir))) if (path.endsWith('.ts')) lintConsumer(relative(ROOT, path), readFileSync(path, 'utf8'), found);
  }
  lintClient(readOr(CLIENT), found);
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
    const tests = sources.flatMap((rel) => linesOf(read(rel))).filter((raw) => code(raw, 'rt').trim() === '#[test]').length;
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

function selfTest() {
  const run = (work: (found: Finding[]) => void) => { const found: Finding[] = []; work(found); return found.map(({ id }) => id); };
  const inText = (rel: string, text: string) => run((found) => lintText(rel, text, found));
  const RT = 'rules/01-x/a/src/x.rt', SPEC = 'rules/01-x/a/specs/X.antt', DIFF = 'rules/01-x/tests/mutations/m.diff';
  const simple = (expect: string, path = 'b/rules/01-x/a/src/x.rt', change = '-a\n+b') => run((found) => lintMutation(DIFF, `# expect: ${expect}\n+++ ${path}\n${change}\n`, found));
  const pair = (oracle: string, second = 'b/rules/01-x/a/src/x.rt') => run((found) =>
    lintMutation(DIFF.replace('.diff', '.pair.diff'), `# expect-killer: oracle\n# expect-oracle: ${oracle}\n+++ b/rules/01-x/a/specs/X.antt\n+++ ${second}\n-a\n+b\n`, found));
  const registry = (rows: string | undefined, pairs = true) => run((found) => lintRegistry(new Map([['m.diff', { sha: 'a', pair: false }], ['p.pair.diff', { sha: 'b', pair: pairs }]]), rows, found));
  const FN = 'pub fn f(x: u8) -> u8\n    ensures { result ≡ specs.f x }\n{\n    x\n}\n';
  const contract = (after: string | undefined) => run((found) => lintContracts(RT, FN, after, found));
  const guarantee = (lib: string, text: string) => run((found) => lintGuarantee(lib, text, found));
  const PINNED = '  always = AlwaysOfCalls specs.Serving;\n  may_panic = false;\nits_claim = refl';
  const client = (text: string) => run((found) => lintClient(text, found));
  const CLIENT_OK = "'--unshare-all' '--clearenv' '--die-with-parent' '--new-session' '--ro-bind' 'core/manifest.sha256' createHash";

  const refused: [string, string, string[]][] = [
    ...['#[unconfined]', 'unsafe { }', 'extern "C" fn f();', '#![dialect(Rust)]', 'spec { x }', 'choice_options'].map((it): [string, string, string[]] => ['L01', it, inText(RT, it)]),
    ['L01', 'proved = False', inText('rules/01-x/a/BUILD.bazel', '    proved = False,')],
    ['L01', '*_dev', inText('core/BUILD.bazel', '    name = "tp2_core_dev",')],
    ['L01', '--unproved în .bazelrc', inText('.bazelrc', 'build --unproved')],
    ['L01', 'types.X în specs/', inText(SPEC, 'x = types.HALF')],
    ['L01', 'constantă importată din types', inText(SPEC, 'from Rattle.a.types use\n    HALF, a-Case')],
    ['L02', 'fără proved', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    name = "x",\n)')],
    ['L02', 'proved comentat', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    # proved = True,\n)')],
    ['L02', 'binar fără o3', inText('core/BUILD.bazel', 'rattle_binary(\n    proved = True,\n    fallback = False,\n    whole_program = True,\n)')],
    ['L03', 'gaură', inText('rules/01-x/a/proofs/X.antt', 'f = ?')],
    ['L03', 'axiomă', inText('rules/01-x/a/proofs/X.antt', 'axiom f : ℕ')],
    ['L04', 'partial pe cod', inText(RT, `#[partial]\n${FN}`)],
    ['L05', 'Laws comentat', importsLemma('-- from Rattle.a.specs.Lemmas.Laws use x', 'Laws') ? [] : ['L05']],
    ['L05', 'Guarantee neimportat', guarantee('-- pub mod Guarantee', PINNED)],
    ['L05', 'its_claim comentat', guarantee('pub mod Guarantee', PINNED.replace('its_claim', '-- its_claim'))],
    ['L06', 'contract slăbit', contract(FN.replace('specs.f x', 'result'))],
    ['L06', 'atribut adăugat', contract(`#[partial]\n${FN}`)],
    ['L06', 'funcție ștearsă', contract(undefined)],
    ['L07', 'fără ensures', inText(RT, 'pub fn f(x: u8) -> u8\n{\n    x\n}')],
    ['L07', 'tautologie', inText(RT, FN.replace('specs.f x', 'result'))],
    ['L08', 'test TS în rattle/', inText('tools/foo-check.ts', 'export const x = 1;')],
    ['L09', 'verificare comentată', inText(RT, '#[test]\nfn t() { /* assert!(x); */ }\nfn other() { assert!(y); }')],
    ['L09', 'assert!(true)', inText(RT, '#[test]\nfn t() { assert!(true); }')],
    ['L10', 'ramură `.*`', simple('x-f.*has goals|.*')],
    ['L10', '`has goals` singur', simple('has goals')],
    ['L10', 'mutație în specs/', simple('x-f.*has goals', 'b/rules/01-x/a/specs/X.antt')],
    ['L10', 'doar comentariu', simple('x-f.*has goals', undefined, '-// a\n+// b')],
    ['L10', 'pereche cu timeout', pair('timeout')],
    ['L10', 'pereche în alt loc', pair('AssertionError', 'c/tools/x.ts')],
    ['L11', 'proces în rattle/', inText('tools/bad.ts', "import { spawnSync } from 'node:child_process';")],
    ['L11', 'binar pornit din altă parte', run((found) => lintConsumer('../console/x.ts', "run('rattle/bin/tp2_core')", found))],
    ['L11', 'client fără --clearenv', client(CLIENT_OK.replace('--clearenv', ''))],
    ['L11', 'client cu String()', client(`${CLIENT_OK}\nconst t = String(value);`)],
    ['L12', 'registru lipsă', registry(undefined)],
    ['L12', 'mutație neînregistrată', registry('p.pair.diff\tb\toracle\tx')],
    ['L12', 'mutație schimbată', registry('m.diff\tz\tproof\tx\np.pair.diff\tb\toracle\tx')],
    ['L12', 'mutație dispărută', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\toracle\tx\nold.diff\tc\tproof\tx')],
    ['L12', 'nicio pereche', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\tproof\tx', false)],
  ];
  const accepted: [string, string[]][] = [
    ['get_elem? și comentarii', inText('rules/01-x/a/proofs/X.antt', 'x = get_elem? xs 0 -- ? axiom')],
    ['tipuri importate în specs/', inText(SPEC, 'from Rattle.a.types use Large, a-Case\nx = Large')],
    ['funcție cu contract', inText(RT, FN)],
    ['test cinstit', inText(RT, '#[test]\n#[partial]\nfn t() {\n    assert!(f(1) == 2);\n}')],
    ['contract neschimbat, corp nou', contract(FN.replace('    x\n}', '    x + 0\n}'))],
    ['mutație simplă', simple('x-f.*has goals')],
    ['pereche', pair('AssertionError')],
    ['Guarantee', guarantee('pub mod Guarantee', PINNED)],
    ['client izolat', client(CLIENT_OK)],
    ['registru la zi', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\toracle\tx')],
  ];
  const wrong = [...refused.filter(([id, , ids]) => !ids.includes(id)).map(([id, name]) => `${id} nu a refuzat: ${name}`),
    ...accepted.filter(([, ids]) => ids.length).map(([name, ids]) => `${ids.join(' ')} a refuzat pe nedrept: ${name}`)];
  const missing = Array.from({ length: 12 }, (_, at) => `L${`${at + 1}`.padStart(2, '0')}`).filter((id) => !refused.some(([it]) => it === id));
  if (missing.length) wrong.push(`fără caz negativ: ${missing.join(' ')}`);
  if (wrong.length) {
    console.error(`lint --self: PICAT\n${wrong.join('\n')}`);
    process.exit(1);
  }
  console.log(`lint --self: PASS (${refused.length} cazuri refuzate pe L01-L12, ${accepted.length} acceptate)`);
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
