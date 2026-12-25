// Regulile lui lint.ts, fiecare pe textul primit. Ce înseamnă L01-L12 scrie în lint.ts.
export type Finding = { id: string; file: string; line: number; msg: string };
type Kind = 'rt' | 'antt' | 'ts' | 'bzl';

export const CLIENT = '../console/rattle.ts';
export const REGISTRY = 'core/mutations.tsv';

const COMMENT: Record<Kind, RegExp> = { rt: /\/\/.*$/, ts: /\/\/.*$/, antt: /--.*$/, bzl: /#.*$/ };
export const code = (line: string, kind: Kind) => line.replace(COMMENT[kind], '');
const kindOf = (path: string): Kind => (path.endsWith('.rt') ? 'rt' : path.endsWith('.antt') ? 'antt' : path.endsWith('.ts') ? 'ts' : 'bzl');
export const linesOf = (text: string) => text.split(/\r?\n/);
const withoutBlocks = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (it) => it.replace(/[^\n]/g, ' '));

const ESCAPES: [RegExp, string][] = [
  [/proved\s*=\s*False/, 'proved = False'],
  [/--unproved/, '--unproved'],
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

/** Fără spații în plus și fără parantezele care cuprind tot textul: `(result)` e tot `result`. */
function bare(text: string): string {
  const chars = [...text.trim().replace(/\s+/g, ' ')];
  let depth = 0;
  const close = chars[0] === '(' ? chars.findIndex((char) => (depth += char === '(' ? 1 : char === ')' ? -1 : 0) === 0) : -1;
  return close > 0 && close === chars.length - 1 ? bare(chars.slice(1, -1).join('')) : chars.join('');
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
      const equation = bare(/\bensures\s*\{(.*)\}/.exec(header)?.[1] ?? '').split('≡').map(bare);
      if (equation.length < 2) add('L07', at + 1, '`pub fn` fără ecuație în `ensures`');
      else if (equation.some((side) => !side) || equation[0] === equation[1]) add('L07', at + 1, '`ensures` nu spune nimic');
    }
  });
}

function lintTypeScript(rel: string, lines: string[], add: (id: string, line: number, msg: string) => void) {
  if (/(-check|\.test|\.spec)\.ts$/.test(rel)) add('L08', 1, 'testele TypeScript stau în console/, iar aici doar vectorii și mutațiile');
  if (/^tools\/lint(-rules|-self)?\.ts$/.test(rel)) return;
  lines.forEach((line, at) => {
    if (/assert\.ok\(\s*true\s*\)|assert\.(equal|deepEqual)\(\s*([^,]+?)\s*,\s*\2\s*[,)]/.test(line)) add('L09', at + 1, 'verificare mereu adevărată');
    if (/node:child_process/.test(line)) add('L11', at + 1, 'doar console/rattle.ts pornește procese');
    if (/tp2_core|console\/rattle|\.rt\b|\.antt\b/.test(line)) add('L11', at + 1, 'generatorul vectorilor nu depinde de codul nou');
    if (/--unproved|\.unproved/.test(line)) add('L11', at + 1, 'referință la un build nedovedit');
  });
}

/** Adaptorul din consolă: izolat, cu digest obligatoriu și fără conversii care schimbă tipul. */
export function lintClient(text: string, found: Finding[]) {
  const add = (line: number, msg: string) => found.push({ id: 'L11', file: CLIENT, line, msg });
  for (const needed of ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session', '--ro-bind', 'core/manifest.sha256', 'createHash']) {
    if (!linesOf(text).some((raw) => code(raw, 'ts').includes(needed))) add(1, `lipsește ${needed}`);
  }
  linesOf(text).forEach((raw, at) => {
    if (/\bString\(/.test(code(raw, 'ts'))) add(at + 1, 'o conversie ascunde un câmp cu alt tip');
  });
}

export function lintConsumer(rel: string, text: string, found: Finding[]) {
  if (rel === CLIENT || rel.endsWith('.test.ts')) return;
  linesOf(text).forEach((raw, at) => {
    if (/tp2_core|TP2_RATTLE_/.test(code(raw, 'ts'))) found.push({ id: 'L11', file: rel, line: at + 1, msg: 'doar console/rattle.ts pornește binarul' });
  });
}

/** Fișierele pe care le atinge o mutație. */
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
    // `has goals` sau `expected type` singure s-ar potrivi cu orice dovadă picată, respectiv cu orice eroare de tip.
    const isNamed = (it: string) => /\w.*has goals|its_claim|may_panic|Guarantee|expected type.*◌≡◌|CleanEof|BadFrame/.test(it);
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
export function lintContracts(rel: string, before: string, after: string | undefined, found: Finding[]) {
  const now = headersOf(after ?? '');
  for (const [name, header] of headersOf(before)) {
    if (now.get(name) !== header) found.push({ id: 'L06', file: rel, line: 1, msg: `semnătura sau contractul lui ${name} s-a schimbat` });
  }
}

export const importsLemma = (proofs: string, name: string) =>
  linesOf(proofs).some((raw) => new RegExp(`^\\s*from\\s+Rattle\\.\\S+\\.Lemmas\\.${name}\\s+use\\b`).test(code(raw, 'antt')));

export function lintGuarantee(lib: string, guarantee: string, found: Finding[]) {
  const add = (file: string, msg: string) => found.push({ id: 'L05', file, line: 1, msg });
  if (!linesOf(lib).some((raw) => code(raw, 'antt').trim() === 'pub mod Guarantee')) add('core/proofs/Lib.antt', 'lipsește `pub mod Guarantee`');
  const clean = linesOf(guarantee).map((raw) => code(raw, 'antt').trim());
  for (const needed of ['its_claim = refl', 'may_panic = false;', 'always = AlwaysOfCalls specs.Serving;']) {
    if (!clean.includes(needed)) add('core/proofs/Guarantee.antt', `lipsește \`${needed}\``);
  }
}
