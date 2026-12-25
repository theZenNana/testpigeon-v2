// The rules of lint.ts, each on the text it is given. lint.ts says what L01-L12 mean.
import { bare, blank, code, functionsOf, isTest, kindOf, linesOf, type Fn } from './lint-source.ts';
export { code, countTests, functionsOf, linesOf } from './lint-source.ts';

export type Finding = { id: string; file: string; line: number; msg: string };
type Add = (id: string, line: number, msg: string) => void;

/** The encoders: they may not convert types, and they do not start the binary. */
export const ENCODER = '../console/rattle.ts';
/** The transport, and with the worker the only code that starts the binary. check-pr.sh keeps both out of `impl`. */
export const CLIENT = '../console/rattle-transport.ts';
export const WORKER = '../console/rattle-worker.ts';
export const REGISTRY = 'core/mutations.tsv';

const ESCAPES: [RegExp, string][] = [
  [/proved\s*=\s*False/, 'proved = False'],
  [/--unproved/, '--unproved'],
  [/--norun_validations\b|--run_validations\s*=\s*(?:0|false|no|n|f)\b/i, 'validations turned off'],
  [/\brattle_join\b/, 'rattle_join pierde verdictul x86-64'],
  [/\bchoice_options\b/, 'choice_options'],
  [/\baxioms\s*=/, 'atributul axioms'],
  [/#!?\[unconfined\]/, '#[unconfined]'],
  [/#!?\[dialect\(/, 'dialectul Rust'],
  [/\bpanics_only_if\b/, 'panics_only_if, o panică permisă'],
  [/\btotal_if\b/, 'total_if, totalitate condiționată'],
  [/\bunsafe\b/, 'unsafe'],
  [/\bextern\s+"/, 'extern'],
  [/\bspec\s*\{/, 'spec { } brut, care ocolește totalitatea'],
  [/\bmacro_rules!/, 'macro_rules!'],
  [/name\s*=\s*"[^"]*_dev"/, 'țintă *_dev; folosește NUME.dev'],
];

export function lintText(rel: string, text: string, found: Finding[]) {
  const kind = kindOf(rel);
  const add: Add = (id, line, msg) => found.push({ id, file: rel, line, msg });
  const lines = kind === 'rt' ? linesOf(blank(text)) : linesOf(text).map((raw) => code(raw, kind));

  if (/^(core|rules)\//.test(rel) || rel === 'MODULE.bazel' || rel === '.bazelrc') {
    lines.forEach((line, at) => {
      for (const [bad, msg] of ESCAPES) if (bad.test(line)) add('L01', at + 1, `interzis: ${msg}`);
    });
  }
  if (kind === 'antt' && rel.includes('/specs/')) {
    const clean = lines.join('\n');
    // An import may go on over the indented lines below it.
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
    lines.forEach((line, at) => {
      if (/\baxiom\b/.test(line)) add('L03', at + 1, 'axiomă');
      if (/(^|[\s(])\?([\s)]|$)/.test(line)) add('L03', at + 1, 'gaură `?` într-o demonstrație');
      if (line.includes('{-')) add('L03', at + 1, 'a block comment would hide lines from these rules; use --');
    });
  }
  if (kind === 'rt') lintRattle(rel, text, add);
  if (kind === 'ts') lintTypeScript(rel, lines, add);
}

function lintRattle(rel: string, text: string, add: Add) {
  const functions = functionsOf(text);
  const source = blank(text);
  for (const { 0: mark, index } of source.matchAll(/#!?\s*\[[^\]]*\bpartial\b/g)) {
    const owner = functions.find((it) => it.start <= index && index < it.index);
    if (mark.startsWith('#!') || !owner || !isTest(owner)) add('L04', source.slice(0, index).split('\n').length, '#[partial] e permis doar pe #[test]');
  }
  functions.forEach((it, at) => {
    if (functions.findIndex(({ name }) => name === it.name) !== at) add('L06', it.line, `${it.name} is defined twice in this file, so its contract is ambiguous`);
    if (isTest(it) && !/\bassert(_eq|_ne)?!/.test(it.body)) add('L09', it.line, 'test fără nicio verificare');
    const flaw = rel.startsWith('rules/') && /\bpub\b/.test(it.before) ? emptyPromise(it) : undefined;
    if (flaw) add('L07', it.line, flaw);
  });
  linesOf(blank(text, true)).forEach((line, at) => {
    if (/assert!\(\s*true\s*\)/.test(line) || /assert_eq!\(\s*([^,]+?)\s*,\s*\1\s*\)/.test(line)) add('L09', at + 1, 'verificare mereu adevărată');
  });
}

/** `result`, alone or read through one function of specs/. `wire` is the name that other crates give to the specs of tp2_wire. */
const RESULT = /^(?:(?:specs|wire)\.\w+ )?result(?:\.now)?$/;
/** Why the `ensures` of a function says nothing about what it does, if so. */
function emptyPromise({ ensures, signature }: Fn): string | undefined {
  const all = ensures.join(' × ');
  if (/--|\{-/.test(all)) return 'a comment inside `ensures`; write it above the function';
  // The parts of a product or of a match, without the brackets that a split leaves open.
  const loose = (side: string) => side.replace(/^[\s([]+|[\s)\]]+$/g, '');
  const equations = all.split(/[×∧|↦]/).filter((it) => it.includes('≡')).map((it) => bare(it).split('≡').map((side) => loose(bare(side))));
  if (!equations.length) return '`pub fn` fără ecuație în `ensures`';
  if (/[⊎∨→¬]/.test(all)) return '`ensures` may hold without its equation';
  // What a function writes is promised only if it returns nothing, or for each case of what it returns.
  const writes = !/->/.test(signature.split(/\bensures\b/)[0]) || /^\s*elim result \[/.test(all);
  const says = (left: string, right: string) => !/\bresult\b/.test(right) &&
    (RESULT.test(left) ? /\b(?:specs|wire)\.\w/.test(right) : writes && /^\w+\.new$/.test(left) && !!right && !/\.new\b/.test(right));
  const isEmpty = ([left, right, ...more]: string[]) => more.length > 0 || !(says(left, right) || says(right, left));
  return equations.some(isEmpty) ? 'an equation in `ensures` needs `result` alone on one side and only a call of specs on the other' : undefined;
}

function lintTypeScript(rel: string, lines: string[], add: Add) {
  if (/(-check|\.test|\.spec)\.ts$/.test(rel)) add('L08', 1, 'testele TypeScript stau în console/, iar aici doar vectorii și mutațiile');
  if (/^tools\/lint(-rules|-self|-source)?\.ts$/.test(rel)) return;
  lines.forEach((line, at) => {
    if (/assert\.ok\(\s*true\s*\)|assert\.(equal|deepEqual)\(\s*([^,]+?)\s*,\s*\2\s*[,)]/.test(line)) add('L09', at + 1, 'verificare mereu adevărată');
    if (/node:child_process/.test(line)) add('L11', at + 1, 'only console/rattle-transport.ts and rattle-worker.ts start processes');
    if (/tp2_core|console\/rattle|\.rt\b|\.antt\b/.test(line)) add('L11', at + 1, 'generatorul vectorilor nu depinde de codul nou');
    if (/--unproved|\.unproved/.test(line)) add('L11', at + 1, 'referință la un build nedovedit');
  });
}

/** The transport of the console: isolated, and with a digest it cannot go without. */
export function lintClient(text: string, found: Finding[]) {
  for (const needed of ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session', '--ro-bind', 'core/manifest.sha256', 'createHash']) {
    if (!linesOf(text).some((raw) => code(raw, 'ts').includes(needed))) found.push({ id: 'L11', file: CLIENT, line: 1, msg: `lipsește ${needed}` });
  }
}

/** The console code that writes requests: no conversion that changes a type. */
export function lintEncoder(rel: string, text: string, found: Finding[]) {
  linesOf(text).forEach((raw, at) => {
    if (/\bString\(/.test(code(raw, 'ts'))) found.push({ id: 'L11', file: rel, line: at + 1, msg: 'o conversie ascunde un câmp cu alt tip' });
  });
}

export function lintConsumer(rel: string, text: string, found: Finding[]) {
  if (rel === CLIENT || rel === WORKER || rel.endsWith('.test.ts')) return;
  linesOf(text).forEach((raw, at) => {
    if (/tp2_core|TP2_RATTLE_/.test(code(raw, 'ts'))) found.push({ id: 'L11', file: rel, line: at + 1, msg: 'only console/rattle-transport.ts and rattle-worker.ts start the binary' });
  });
}

/** The files that a mutation touches. */
export const touchedBy = (diff: string) => [...diff.matchAll(/^\+\+\+\s+(\S+)/gm)].map((it) => it[1]);

export function lintMutation(rel: string, text: string, found: Finding[]) {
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
    // Alone, `has goals` would match any failed proof and `expected type` any type error. `Guarantee` is a file name, which any
    // error in that file prints.
    const isNamed = (it: string) => /\w.*has goals|its_claim|may_panic|expected type.*◌≡◌|CleanEof|BadFrame/.test(it);
    if (branches('expect').some((it) => !isNamed(it))) add('fiecare ramură din `# expect:` numește dovada care pică');
    if (touched.length !== 1 || inside('src') !== 1) add('mutația simplă atinge exact un fișier din src/');
  }
  const changed = linesOf(text).filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line) && code(line.slice(1), 'rt').trim());
  if (!changed.length) add('mutația schimbă doar comentarii');
}

export type Mutant = { sha: string; pair: boolean };
export function lintRegistry(mutants: Map<string, Mutant>, registry: string | undefined, found: Finding[]) {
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

/** The file's own `#![total]` and `#![never_panics]`, which only count above its first item. */
const promisesOf = (text: string) => /^(?:\s*#!\[[^\]]*\])*/.exec(blank(text, true))?.[0].match(/#!\[\s*(?:total|never_panics)\b[^\]]*\]/g) ?? [];

export function lintContracts(rel: string, before: string, after: string | undefined, found: Finding[]) {
  const add = (msg: string) => found.push({ id: 'L06', file: rel, line: 1, msg });
  const now = functionsOf(after ?? '');
  for (const { name, before: marks, signature } of functionsOf(before)) {
    if (!now.some((it) => it.name === name && it.before === marks && it.signature === signature)) add(`semnătura sau contractul lui ${name} s-a schimbat`);
  }
  for (const promise of promisesOf(before)) if (!promisesOf(after ?? '').includes(promise)) add(`${promise} was removed or changed`);
}

export const importsLemma = (proofs: string, name: string) =>
  linesOf(proofs).some((raw) => new RegExp(`^\\s*from\\s+Rattle\\.\\S+\\.Lemmas\\.${name}\\s+use\\b`).test(code(raw, 'antt')));

/** All of Guarantee.antt but its comments. Nothing may be added either: another import or alias could give `specs`, `Both` or
 * `AlwaysOfCalls` another meaning. Whoever changes the guarantee changes this too. */
const GUARANTEE = `from RattleGenerated.Prelude use ThisTarget
mod Guarantee ⦃this_target : ThisTarget⦄ where
from Rattle.tp2_core.contracts use main-guarantee
use Rattle.tp2_core.specs as specs
from Rattle.std.specs.Lemmas.Claims use AlwaysOfCalls, EndsOfCalls
from RattleGenerated.Logic.Special use Both
from std.Bool use false, true
from std.Option use none
from std.Path use refl, ◌≡◌
its_claim {𝓁} : main-guarantee {𝓁} ≡ λ _. record {
always = AlwaysOfCalls specs.Serving;
ensures = EndsOfCalls specs.Serving λ status calls. Both {𝓁, _, _} (Unit {0}) (specs.Exits status calls);
may_panic = false;
total = none;
detaches = true;
limit = none;
}
its_claim = refl`.split('\n');
export function lintGuarantee(lib: string, guarantee: string, found: Finding[]) {
  const add = (file: string, msg: string) => found.push({ id: 'L05', file, line: 1, msg });
  if (!linesOf(lib).some((raw) => code(raw, 'antt').trim() === 'pub mod Guarantee')) add('core/proofs/Lib.antt', 'lipsește `pub mod Guarantee`');
  const clean = linesOf(guarantee).map((raw) => code(raw, 'antt').trim()).filter(Boolean);
  const file = 'core/proofs/Guarantee.antt';
  for (const needed of GUARANTEE) if (!clean.includes(needed)) add(file, `lipsește \`${needed}\``);
  for (const line of clean) if (!GUARANTEE.includes(line)) add(file, `\`${line}\` is not part of the guarantee that lint-rules.ts pins`);
  if (clean.length !== GUARANTEE.length) add(file, `${clean.length} lines of code instead of ${GUARANTEE.length}`);
}
