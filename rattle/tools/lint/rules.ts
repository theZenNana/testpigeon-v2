// The rules on .rt, .antt, mutations, registers and the TypeScript around the binary, each on the text it is given.
// index.ts says what L00-L13 mean, and build-lint.ts has the rules on Bazel files and on the shape of the tree.
import { Refusal, blankSpans, lexAntt, lineAt, linesOf, squash, withoutTsComments } from './lexer.ts';
import { frameOf, isTest, parseAntt, parseRattle, type AnttFile, type Fn, type RattleFile } from './parser.ts';

export type Finding = { id: string; file: string; line: number; msg: string };
/** What differs between projects. `index.ts` reads it from unicorn.config.json, or from the tree of a project without one. */
export type Settings = { binary: string; wirePath: string };

export const REGISTRY = 'core/mutations.tsv';
export const MANIFEST = 'core/manifest.sha256';

export const finder = (file: string) => {
  const found: Finding[] = [];
  return { found, add: (id: string, msg: string, line = 1) => void found.push({ id, file, line, msg }) };
};
/** What `read` gives, or the finding that says why the file cannot be read. */
export function reading<T>(text: string, read: () => T, add: (id: string, msg: string, line?: number) => void): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    add(error.rule, `not in the closed subset: ${error.message}`, lineAt(text, error.at));
    return undefined;
  }
}

/** Forbidden only in Bazel files: elsewhere a variable may have such a name. */
const BAZEL_ESCAPES: [RegExp, string][] = [
  [/\bproved\s*=(?!\s*True\b)/g, 'proved is not True'],
  [/\baxioms\s*=/g, 'the axioms attribute'],
  [/\bname\s*=\s*"[^"]*_dev"/g, 'a *_dev target; use NAME.dev'],
];
const ESCAPES: [RegExp, string][] = [
  [/--unproved|\bunproved(?:_tests)?\s*=/g, 'unproved'],
  [/--norun_validations\b|--run_validations(?:\s*=\s*|\s+)(?:0|false|no|n|f)\b/gi, 'validations turned off'],
  [/--define[=\s]+checked=/g, 'proofs taken as given'],
  [/\bproves_on_build\b/g, 'proves_on_build'],
  [/\brattle_(?:join|exports|image)\b/g, 'a rule that loses the x86-64 verdict'],
  [/\bchoice_options\b/g, 'choice_options'],
  [/#\s*!?\s*\[\s*unconfined\b/g, '#[unconfined]'],
  [/#\s*!?\s*\[\s*dialect\b/g, 'the Rust dialect'],
  [/\bpanics_only_if\b/g, 'panics_only_if, a panic that is allowed'],
  [/\btotal_if\b/g, 'total_if, conditional totality'],
  [/\bunsafe\b/g, 'unsafe'],
  [/\bextern\b/g, 'extern'],
  [/\basm\b/g, 'asm'],
  [/\bspec\s*\{/g, 'a bare spec { }, which skips totality'],
  [/\b(?:requires|ensures)\s*\*/g, 'a contract on raw memory'],
  [/\bmacro_rules\s*!/g, 'macro_rules!'],
];

/** L01 on code: comments are out, and strings too where they are only text. */
export function lintEscapes(rel: string, clean: string, isBazel = false): Finding[] {
  const { found, add } = finder(rel);
  for (const [bad, msg] of isBazel ? [...BAZEL_ESCAPES, ...ESCAPES] : ESCAPES) for (const { index } of clean.matchAll(bad)) add('L01', `forbidden: ${msg}`, lineAt(clean, index));
  return found;
}

// ---- Rattle

export function lintRattle(rel: string, text: string): Finding[] {
  const { found, add } = finder(rel);
  const file = reading(text, () => parseRattle(text), add);
  // A file that cannot be read is refused already. What it seems to hold is only more to say about it.
  found.push(...lintEscapes(rel, file?.clean ?? text));
  if (!file) {
    for (const { index } of text.matchAll(/#\s*!?\s*\[[^\]]*\bpartial\b/g)) add('L04', '#[partial] is allowed only on a #[test]', lineAt(text, index));
    return found;
  }
  if (file.attributes.includes('#![partial]')) add('L04', '#![partial] on a whole file');
  for (const { text: it, line } of file.others) if (it === '#[partial]') add('L04', '#[partial] is allowed only on a #[test]', line);
  const names = specNames(file, add);
  for (const it of file.functions) {
    if (isTest(it)) lintTest(it, add);
    else {
      if (it.attributes.includes('#[partial]')) add('L04', '#[partial] is allowed only on a #[test]', it.line);
      const flaw = it.isPub ? emptyPromise(it, names) : undefined;
      if (flaw) add('L07', `${it.name}: ${flaw}`, it.line);
    }
  }
  return found;
}

/** `specs`, and the names that ghost items give to the specs of other crates. Nothing else may be named there: a ghost import
 * could give `specs` another meaning. */
function specNames({ ghosts }: RattleFile, add: (id: string, msg: string) => void): string[] {
  const names = ['specs'];
  for (const ghost of ghosts) {
    // A trait declares the specification of its methods, and an impl gives it. Neither may be called as an alias is.
    const own = /^(?:.*::)?(trait|impl) .*::ghost (\w+) (?:: \{ [\s\S]* \} |(= \{ [\s\S]* \} ))?;$/.exec(ghost);
    if (own && !names.includes(own[2]) && (own[1] === 'trait' || /\bspecs\.\w/.test(own[3] ?? ''))) continue;
    const lines = /^ghost \{ ([\s\S]*) \} ;$/.exec(ghost)?.[1].split('\n') ?? [ghost];
    for (const line of lines) {
      const name = /^use Rattle\.\w+\.specs as ([a-z]\w*);?$/.exec(squash(line))?.[1];
      if (!name || names.includes(name)) add('L07', `ghost code may only name the specs of another crate, not \`${squash(line).slice(0, 80)}\``);
      else names.push(name);
    }
  }
  return names;
}

function lintTest({ body, line, name }: Fn, add: (id: string, msg: string, line: number) => void) {
  const text = body.map((it) => it.text).join(' ');
  if (!/\bassert(?:_eq|_ne)? !/.test(text)) add('L09', `test ${name} checks nothing`, line);
  if (/\bassert ! \( true [,)]/.test(text) || /\bassert_eq ! \( ([^,]+?) , \1 [,)]/.test(text)) add('L09', `test ${name} has a check that always holds`, line);
}

/** Without the brackets around the whole text: `(result)` is still `result`. */
function bare(text: string): string {
  const chars = [...squash(text)];
  let depth = 0;
  const close = chars[0] === '(' ? chars.findIndex((char) => (depth += char === '(' ? 1 : char === ')' ? -1 : 0) === 0) : -1;
  return close > 0 && close === chars.length - 1 ? bare(chars.slice(1, -1).join('')) : chars.join('');
}

/** Why the `ensures` of a function says nothing about what it does, if so. */
export function emptyPromise({ clauses, header }: Fn, names: string[] = ['specs']): string | undefined {
  const spec = `(?:${names.join('|')})`;
  /** `result`, alone or read through one function of a specs/. */
  const isResult = new RegExp(`^(?:${spec}\\.\\w+ )?result(?:\\.now)?$`);
  const all = clauses.filter(({ kind, name }) => kind === 'ensures' && name !== 'io').map(({ text }) => text).join(' × ');
  // The parts of a product or of a match, without the brackets that a split leaves open.
  const loose = (side: string) => side.replace(/^[\s([]+|[\s)\]]+$/g, '');
  const equations = all.split(/[×∧|↦]/).filter((it) => it.includes('≡')).map((it) => bare(it).split('≡').map((side) => loose(bare(side))));
  if (!equations.length) return 'a `pub fn` needs an equation in `ensures`';
  if (/[⊎∨→¬]/.test(all)) return '`ensures` may hold without its equation';
  // What a function writes is promised only if it returns nothing, or for each case of what it returns.
  const writes = !/->/.test(header.split(/\bensures\b/)[0]) || /^\s*elim result \[/.test(all);
  const says = (left: string, right: string) => !/\bresult\b/.test(right) &&
    (isResult.test(left) ? new RegExp(`\\b${spec}\\.\\w`).test(right) : writes && /^\w+\.new$/.test(left) && !!right && !/\.new\b/.test(right));
  const isEmpty = ([left, right, ...more]: string[]) => more.length > 0 || !(says(left, right) || says(right, left));
  return equations.some(isEmpty) ? 'an equation in `ensures` needs `result` alone on one side and only a call of specs on the other' : undefined;
}

/** L06: an implementation keeps attributes, ghost code, signatures, contracts and native tests. */
export function lintFrame(rel: string, before: string, after: string | undefined): Finding[] {
  const { found, add } = finder(rel);
  if (after === undefined) return add('L06', 'the file is gone, with its contracts'), found;
  const was = reading(before, () => frameOf(before), add);
  const is = reading(after, () => frameOf(after), add);
  if (!was || !is) return add('L06', 'the contracts cannot be compared'), found;
  if (was.file !== is.file) add('L06', 'the attributes of the file or its ghost code changed');
  for (const [name, header] of was.functions) {
    if (is.functions.get(name) !== header) add('L06', `the signature, attributes or contract of ${name} changed`);
  }
  for (const { name, text } of was.tests) if (!is.tests.some((it) => it.text === text)) add('L06', `the reference test ${name} changed`);
  return found;
}

// ---- AnTT

export function lintProof(rel: string, text: string): Finding[] {
  const { found, add } = finder(rel);
  const file = reading(text, () => parseAntt(text), add);
  // One declaration outside the subset does not hide the holes and axioms of the others.
  const tokens = file?.tokens ?? reading(text, () => lexAntt(text).tokens, () => {}) ?? [];
  found.push(...lintEscapes(rel, file?.clean ?? text));
  for (const { text: it, at, kind } of tokens) {
    if (kind !== 'word') continue;
    if (/^(?:axioms?|Axioms?|postulate)$/.test(it)) add('L03', 'an axiom', lineAt(text, at));
    if (/^\[*\?/.test(it)) add('L03', 'a hole `?` in a proof', lineAt(text, at));
  }
  if (file && /(?:^|\/)specs\//.test(rel)) lintSpecs(file, text, add);
  return found;
}

/** Specs write the values. One that takes them from the code would agree with any change of it. */
function lintSpecs({ imports, statements }: AnttFile, text: string, add: (id: string, msg: string, line: number) => void) {
  for (const { line, path, names, isAll, isModule } of imports) {
    const isTypes = path.split('.').includes('types');
    if (names.some(({ name }) => name === 'types') || (isTypes && (isAll || isModule))) add('L01', 'specs/ import only types from `types`, each by its name', line);
    if (isTypes && names.some(({ name }) => /^[A-Z][A-Z0-9_]*$/.test(name.split('-').at(-1)!))) add('L01', 'specs/ take a constant from the code; write its value', line);
  }
  for (const tokens of statements) {
    if (tokens.some(({ text: it }) => it === 'from' || it === 'use') && /^(?:pub|from|use)$/.test(tokens[0].text)) continue;
    tokens.forEach(({ text: it, at }, index) => {
      if (it === 'types' && tokens[index + 1]?.text === '.') add('L01', 'specs/ write values, not types.*', lineAt(text, at));
    });
  }
}

export const importsLemma = (proofs: string, name: string) =>
  parseAntt(proofs).imports.some(({ path }) => /^Rattle\./.test(path) && path.endsWith(`.Lemmas.${name}`));

/** All of Guarantee.antt but its comments. Another import, alias or definition could give `specs`, `Both` or `AlwaysOfCalls`
 * another meaning, so nothing may be added either. */
export const guaranteeOf = (binary: string) => `from RattleGenerated.Prelude use ThisTarget
mod Guarantee ⦃this_target : ThisTarget⦄ where
from Rattle.${binary}.contracts use main-guarantee
use Rattle.${binary}.specs as specs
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
its_claim = refl
`;

/** The code of a proof: its lines without comments and extra spaces, and whether each starts in the first column. */
const codeOf = (text: string) => {
  const { comments } = lexAntt(text);
  return linesOf(blankSpans(text, comments)).filter((line) => line.trim()).map((line) => (/^\s/.test(line) ? ' ' : '') + squash(line)).join('\n');
};

export function lintGuarantee(lib: string, guarantee: string, main: string, binary: string): Finding[] {
  const inLib = finder('core/proofs/Lib.antt');
  const inGuarantee = finder('core/proofs/Guarantee.antt');
  const inMain = finder('core/src/main.rt');
  const statements = reading(lib, () => parseAntt(lib).statements, inLib.add) ?? [];
  if (!statements.some((it) => it.map(({ text }) => text).join(' ') === 'pub mod Guarantee')) inLib.add('L05', 'no `pub mod Guarantee`, so nothing checks the guarantee');
  if (reading(guarantee, () => codeOf(guarantee), inGuarantee.add) !== codeOf(guaranteeOf(binary))) {
    inGuarantee.add('L05', 'not the whole guarantee: always Serving, ensures Exits, may_panic = false, its_claim = refl, and nothing else');
  }
  const file = reading(main, () => parseRattle(main), inMain.add);
  if (!file?.attributes.includes('#![never_panics]')) inMain.add('L05', 'no `#![never_panics]`');
  const promises = file?.functions.find(({ name, owner }) => name === 'main' && !owner)?.clauses.map(({ kind, name, text }) => squash(`${kind} ${name} ${text}`)) ?? [];
  if (!promises.some((it) => /^always io .*\bspecs\.Serving\b/.test(it))) inMain.add('L05', 'main has no `always io` with specs.Serving');
  if (!promises.some((it) => /^ensures io .*\bspecs\.Exits\b/.test(it))) inMain.add('L05', 'main has no `ensures io` with specs.Exits');
  return [...inLib.found, ...inGuarantee.found, ...inMain.found];
}

// ---- Mutations and their register

/** The files that a mutation touches. */
export const touchedBy = (diff: string) => [...diff.matchAll(/^\+\+\+\s+(\S+)/gm)].map((it) => it[1]);

/** What names the proof that fails. `has goals` alone fits any failed proof, `expected type` any type error, and `Guarantee` is
 * the name of a file, which any error in it prints. */
const NAMED = /[\w-]{3,}.*has goals|\bits_claim\b|\bmay_panic\b|expected type.*◌≡◌|\bCleanEof\b|\bBadFrame\b/;
/** Output that no mutation may take for its own failure. */
const UNRELATED = {
  expect: [
    '', 'compile failure unrelated to the proof', 'error: could not compile', 'ERROR: /x/BUILD.bazel:1:1: syntax error', 'ERROR: build failed',
    'AssertionError', 'AssertionError: unrelated_check',
  ],
  'expect-oracle': [
    '', 'AssertionError', 'AssertionError: unrelated_check', 'AssertionError [ERR_ASSERTION]: unrelated_check', 'test timed out after 20ms', 'bwrap: failed',
  ],
};
/** Why this pattern does not tell one failure from another, if so.
 * Only `|`-separated sequences of literal tokens, `\.` and `.*` / `.+` / `+` are allowed: no grouping, optional quantifiers,
 * character classes or other escapes (`() ? {} [] \`) and no `*` outside `.*`. Because nothing can make a literal optional,
 * every accepted branch mathematically requires its proof or check identifier to appear in any matched line. */
function vague(pattern: string, header: keyof typeof UNRELATED): string | undefined {
  if (!pattern || /(?:^|\|)\s*(?:\||$)/.test(pattern)) return 'has an empty alternative';
  // An escaped dot is one literal character, so a `*` after it is as wrong as after a letter.
  const plain = pattern.replaceAll('\\.', '_');
  if (/[()?{}\[\]\\]/.test(plain)) return 'uses grouping, optionality, character classes or escapes other than `\\.`, which can make the proof or check name optional';
  if (/(^|[^.])\*/.test(plain)) return 'uses `*` outside `.*`, which can make a token optional';
  try {
    const regex = new RegExp(pattern);
    return UNRELATED[header].some((it) => regex.test(it)) ? 'also fits an empty output or an unrelated error' : undefined;
  } catch {
    return 'is not a regular expression';
  }
}

export function lintMutation(rel: string, text: string): Finding[] {
  const { found, add } = finder(rel);
  const domain = rel.split('/tests/mutations/')[0];
  const touched = touchedBy(text);
  if (touched.some((path) => !path.startsWith(`b/${domain}/`) || path.split('/').includes('..'))) add('L10', `a path has to start with b/${domain}/`);
  const inside = (dir: string) => touched.filter((path) => new RegExp(`/${dir}/[^/]+$`).test(path)).length;
  const isPair = rel.endsWith('.pair.diff');
  const header = isPair ? 'expect-oracle' : 'expect';
  const pattern = new RegExp(`^#\\s*${header}:\\s*(.+)$`, 'm').exec(text)?.[1].trim() ?? '';
  const branches = pattern.split('|').map((it) => it.trim());
  const flaw = vague(pattern, header);
  if (flaw) add('L10', `the pattern of \`# ${header}:\` ${flaw}`);
  if (isPair) {
    if (!/^#\s*expect-killer:\s*oracle\s*$/m.test(text)) add('L10', 'a pair needs `# expect-killer: oracle`');
    if (branches.some((it) => !/AssertionError.*: \w{2,}/.test(it))) add('L10', 'each branch of `# expect-oracle:` needs AssertionError and the name of the check');
    if (touched.length !== 2 || inside('specs') !== 1 || inside('src') !== 1) add('L10', 'a pair touches exactly one file in specs/ and one in src/');
  } else {
    if (branches.some((it) => !NAMED.test(it))) add('L10', 'each branch of `# expect:` has to name the proof that fails');
    if (touched.length !== 1 || inside('src') !== 1) add('L10', 'a simple mutation touches exactly one file in src/');
  }
  const changed = linesOf(text).filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line) && !/^(?:\/\/.*|--.*)?$/.test(line.slice(1).trim()));
  if (!changed.length) add('L10', 'the mutation changes only comments');
  return found;
}

export type Mutant = { sha: string; pair: boolean };
/** The first line of mutations.tsv: the sources and the binary that the mutations ran on. */
export const registryHead = (sources: string, binary: string) => `# sources ${sources} binary ${binary}`;

/** What decides the binary and the verdict of the mutations. The two files that the gate writes are not in their own digest. */
export const isSource = (rel: string) => rel !== REGISTRY && rel !== MANIFEST;

export type Built = { registry: string | undefined; manifest: string | undefined; sources: string; binary: string };
export function lintRegistry(mutants: Map<string, Mutant>, { registry, manifest, sources, binary }: Built): Finding[] {
  const found: Finding[] = [];
  const add = (file: string, msg: string) => void found.push({ id: 'L12', file, line: 1, msg });
  const digest = /^([0-9a-f]{64}) {2}(\w+)\n$/.exec(manifest ?? '');
  if (digest?.[2] !== binary) add(MANIFEST, `is not the one line \`sha256  ${binary}\`; run the gate`);
  if (registry === undefined) return add(REGISTRY, 'is missing; run the mutations'), found;
  const [head] = linesOf(registry);
  if (!head.startsWith(registryHead(sources, ''))) add(REGISTRY, 'the sources in core, wire or rules changed since the last gate; run the gate');
  else if (head !== registryHead(sources, digest?.[1] ?? '')) add(REGISTRY, 'the mutations ran on another binary than the one in the manifest; run the gate');
  const known = new Map<string, { sha: string; killer: string }>();
  for (const row of linesOf(registry).filter((line) => line && !line.startsWith('#'))) {
    const [path, sha, killer] = row.split('\t');
    if (known.has(path)) add(path, `is twice in ${REGISTRY}`);
    known.set(path, { sha, killer });
  }
  for (const [path, { sha, pair }] of mutants) {
    const row = known.get(path);
    if (!row) add(path, `is not in ${REGISTRY}`);
    else if (row.sha !== sha) add(path, `is not the mutation that ran, says ${REGISTRY}`);
    else if (row.killer !== (pair ? 'oracle' : 'proof')) add(path, `was killed by ${row.killer}`);
  }
  for (const path of known.keys()) if (!mutants.has(path)) add(path, `is in ${REGISTRY}, but gone from the tree`);
  if (![...mutants.values()].some(({ pair }) => pair)) add(REGISTRY, 'no pair that the oracle kills');
  return found;
}

// ---- TypeScript: the generators under rattle/, the transport, the encoders and the consumers

export const isTestFile = (path: string) => /\.(?:test|spec)\.[cm]?tsx?$/.test(path);

/** A file that gen-wire or gen-dispatch writes, in its place and with its mark. The primitives under a codec have the mutations and
 * the round trips, and a dispatcher holds no rule. The mark alone proves nothing: L13 says whether the file is what the schema gives. */
export const isGenerated = (rel: string, text: string) =>
  (/^rules\/\d{2}-[\w-]+\/\w+_wire\/(?:src\/(?:lib|codec)\.rt|ts\/codec(?:\.boundary\.test)?\.ts)$/.test(rel) && /^\/\/ GENERATED BY unicorn gen-wire\b/.test(text)) ||
  (/^rules\/\d{2}-[\w-]+\/\w+_dispatch\/src\/lib\.rt$/.test(rel) && /^\/\/ GENERATED BY unicorn gen-dispatch\b/.test(text));

/** A domain oracle test file that `tools/oracle.sh` discovers and runs against the sandboxed binary via the transport. */
export const isDomainOracle = (rel: string) => /^rules\/\d{2}-[\w-]+\/tests\/oracle\.test\.ts$/.test(rel);

/** The one thing an oracle reads from the environment: which binary `tools/oracle.sh` asks it to judge. The templates have this line. */
export const ORACLE_ENV = 'const { UNICORN_ORACLE_ROOT: root, UNICORN_ORACLE_BIN: program } = process.env;';

/** Code that reads the environment. */
const ENVIRONMENT = /\bprocess\s*(?:\?\.|\.)\s*env\b|\bprocess\s*(?:\?\.\s*)?\[|\benv\b[^;\n]*\bfrom\s+['"](?:node:)?process['"]|=\s*process\b(?!\s*(?:\?\.|[.[]))/g;
/** What could name, in an oracle, a module or a program that the other rules look for by its text. */
const HIDING: [RegExp, string][] = [
  [/\\[ux][0-9a-fA-F{]/g, 'an oracle has no escape sequence that may hide a name'],
  [/\b(?:eval|Function|import)\s*\(|\bnew\s+Function\b/g, 'an oracle does not make code or choose its imports while it runs'],
  [ENVIRONMENT, 'an oracle reads only UNICORN_ORACLE_ROOT and UNICORN_ORACLE_BIN from the environment, as its template does'],
];

/** A string of TypeScript, or one character. */
const TS_PIECE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|[\s\S]/g;
/** The arguments of a call, from after its opening bracket, without the spaces outside strings. */
function argumentsAt(code: string, start: number): string[] {
  const found = [''];
  let depth = 0;
  TS_PIECE.lastIndex = start;
  for (let it = TS_PIECE.exec(code)?.[0]; it; it = TS_PIECE.exec(code)?.[0]) {
    if (/^[)\]}]$/.test(it) && depth-- === 0) break;
    if (/^[([{]$/.test(it)) depth++;
    if (it === ',' && depth === 0) found.push('');
    else if (it.trim()) found[found.length - 1] += it;
  }
  return found;
}

/** TypeScript of the project under rattle/: vector generators, generated codec boundary tests, and domain oracle tests. */
export function lintGenerator(rel: string, text: string, binary: string): Finding[] {
  const { found, add } = finder(rel);
  const code = withoutTsComments(text);
  // Over several lines too, where a check by line sees only one argument.
  for (const { 0: call, index } of code.matchAll(/\bassert\s*(?:\.\s*(?:ok|\w*[eE]qual)\s*)?\(/g)) {
    const [first, second] = argumentsAt(code, index + call.length);
    if (/[eE]qual\s*\($/.test(call) ? first && first === second : first === 'true') add('L09', 'a check that always holds', lineAt(code, index));
  }
  if (isDomainOracle(rel)) {
    const own = code.replace(ORACLE_ENV, (it) => ' '.repeat(it.length));
    for (const [bad, msg] of HIDING) for (const { index } of own.matchAll(bad)) add('L11', msg, lineAt(own, index));
  }
  if (/(?:-check|\.test|\.spec)\.[cm]?tsx?$/.test(rel) && !isGenerated(rel, text) && !isDomainOracle(rel)) {
    add('L08', 'tests in TypeScript belong next to the transport; here are only vectors, mutations and domain oracle.test.ts');
  }
  linesOf(code).forEach((line, at) => {
    if (/assert(?:\.ok)?\(\s*true\s*[,)]|assert\.\w*[eE]qual\(\s*([^,]+?)\s*,\s*\1\s*[,)]/.test(line)) add('L09', 'a check that always holds', at + 1);
    if (/child_process/.test(line)) add('L11', 'only the transport starts processes', at + 1);
    if (line.includes(binary) || /\.rt\b|\.antt\b/.test(line)) add('L11', 'a generator of vectors does not depend on the new code', at + 1);
    if (/unproved/.test(line)) add('L11', 'a build without proofs', at + 1);
  });
  return found;
}

/** Whether this code starts the sandbox, so it is part of the transport. */
export const startsSandbox = (code: string) => /\bbwrap\b|--unshare-all\b/.test(code);

const ISOLATION: [RegExp, string][] = [
  [/--unshare-all\b/, '--unshare-all'], [/--clearenv\b/, '--clearenv'], [/--die-with-parent\b/, '--die-with-parent'], [/--new-session\b/, '--new-session'],
  [/--ro-bind(?:-data|-fd)?\b/, '--ro-bind-data'], [/core\/manifest\.sha256/, 'core/manifest.sha256'], [/\bcreateHash\b|\bSHA-256\b/, 'the SHA-256 of the binary'],
  [/\bO_NOFOLLOW\b|\bnoFollow:\s*true\b/, 'O_NOFOLLOW'], [/\bSIGKILL\b/, 'SIGKILL'],
];
const STARTS = /(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(\s*([^,)]*)|\bChildProcess\s*\.\s*make\s*\(\s*([^,)]*)/g;

/** L11: the files that start the binary, together. Isolated, with a digest it cannot go without and that nothing outside picks. */
export function lintTransport(files: ReadonlyMap<string, string>): Finding[] {
  const found: Finding[] = [];
  const add = (file: string, msg: string, line = 1) => void found.push({ id: 'L11', file, line, msg });
  const code = new Map([...files].map(([path, text]) => [path, withoutTsComments(text)]));
  const all = [...code.values()].join('\n');
  const [first = 'transport'] = code.keys();
  for (const [needed, name] of ISOLATION) if (!needed.test(all)) add(first, `the transport has no ${name}`);
  if (/--ro-bind-data\b/.test(all) && !/--perms\b[\s'",]+0555\b/.test(all)) add(first, 'the transport has no --perms 0555 before --ro-bind-data');
  for (const [path, text] of code) {
    for (const match of text.matchAll(STARTS)) {
      if (!/^(['"`])\/usr\/bin\/bwrap\1$/.test((match[1] ?? match[2]).trim())) add(path, 'the transport starts something else than /usr/bin/bwrap', lineAt(text, match.index));
    }
    for (const { index } of text.matchAll(/\bprocess\s*\.\s*env\b|\bprocess\s*\[|\benv\b[^;\n]*\bfrom\s+['"](?:node:)?process['"]|\bConfig\s*\.\s*\w+\(/g)) {
      add(path, 'the environment may not choose the binary, its digest or the sandbox', lineAt(text, index));
    }
  }
  return found;
}

/** Whether this code writes numbers into bytes. */
export const packsNumbers = (code: string) => /\b(?:write(?:Big)?U?Int\d*(?:LE|BE)?|write(?:Double|Float)(?:LE|BE)|set(?:(?:Big)?(?:Ui|I)nt|Float)\d*)\s*\(/.test(code);

/** L11: the transport and the code next to it that writes the fields of a request. A conversion would hide a field with another
 * type, and a number over 2^53 is another number. */
export function lintEncoders(files: ReadonlyMap<string, string>): Finding[] {
  const code = new Map([...files].map(([path, text]) => [path, withoutTsComments(text)]));
  const found = [...code].flatMap(([path, text]) => lintConversions(path, text));
  const packs = [...code].find(([, text]) => packsNumbers(text));
  if (packs && ![...code.values()].some((text) => /\bNumber\.isSafeInteger\b/.test(text))) found.push({ id: 'L11', file: packs[0], line: 1, msg: 'packs numbers without Number.isSafeInteger' });
  return found;
}
function lintConversions(rel: string, code: string): Finding[] {
  const { found, add } = finder(rel);
  // Inside a template it only makes the text of an error.
  for (const { index } of code.replace(/\$\{[^{}]*\}/g, (it) => ' '.repeat(it.length)).matchAll(/(?<![.\w])String\(/g)) add('L11', 'String() hides a field with another type', lineAt(code, index));
  return found;
}

/** L11: the rest of the repository calls the transport, and never the binary. */
export function lintConsumer(rel: string, text: string, binary: string): Finding[] {
  const { found, add } = finder(rel);
  // Most files say nothing of it, and are not worth a second look.
  const direct = new RegExp(`\\b${binary}\\b|\\brattle/bin\\b|\\bbwrap\\b|--unshare-all\\b|_RATTLE_(?:BIN|SHA)\\b`);
  if (!direct.test(text)) return found;
  linesOf(withoutTsComments(text)).forEach((line, at) => {
    if (direct.test(line)) add('L11', 'only the transport starts the binary', at + 1);
  });
  return found;
}

/** L11: the path by which the application imports the transport leads to the files that check-pr freezes, not to a copy.
 * `files` are relative to the package. */
export function lintExports(rel: string, text: string, files: readonly string[]): Finding[] {
  const { found, add } = finder(rel);
  let entries: [string, unknown][] = [];
  try {
    const { exports } = JSON.parse(text) as { exports?: unknown };
    entries = exports && typeof exports === 'object' ? Object.entries(exports) : [['.', exports]];
  } catch {
    return add('L11', 'not JSON'), found;
  }
  for (const file of files) {
    const name = file.split('/').at(-1)!;
    const own = entries.filter(([key, value]) => key.split('/').at(-1) === name.replace(/\.\w+$/, '') || JSON.stringify(value ?? '').includes(`/${name}"`));
    if (own.length !== 1 || own[0][1] !== `./${file}`) add('L11', `has to export ${name} once, as ./${file}`);
  }
  return found;
}
