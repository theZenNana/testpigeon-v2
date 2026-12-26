#!/usr/bin/env node
// Generates mutations of the executable code of Rattle functions, and finds those that the proofs do not notice.
//   gen-mutants [--root <rattle/>] [--file <rel.rt> | --domain <NN-slug> | --diff <git-base-ref>] [--json]
//               [--verify [--runner <cmd>] [--fail-on-survivor] [--write [--force]] [--max-per-fn <N>]]
//
// Only the bodies of functions change, never a contract, ghost code, a test or a generated file. lib.rt and tests.rt are left
// out, and so is a file deeper than src/, which the linter accepts no mutation for. --diff takes the functions that changed
// since the branch left <base>, with the changes of tracked files that are not committed yet.
//
// --verify copies the sources that git knows to a temporary directory under the cache, and proves each mutant there with
// `<crate>.dev --only <function>`. The working tree is only read. A mutant is:
//   killed     the proof fails and names the function, as `# expect:` says
//   survived   the proof still passes: a weak contract, dead code, or a mutant that means the same as the code
//   invalid    it fails in another way, as when it does not compile. It is dropped
// --write puts the best --max-per-fn (1) killed mutants of each function in <domain>/tests/mutations/, as
// <module>-<function>-<kind>.diff. A file that exists is only replaced with --force.
// --runner replaces the proof with a shell command, which runs in the copy and gets the crate directory and the function.
//
// Exits with 1 on a survivor with --fail-on-survivor or on a file it may not replace, and with 2 when it cannot judge.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { regular } from './kit-sync.ts';
import { Refusal, lineAt, squash, type Token } from './lint/lexer.ts';
import { isTest, parseRattle, type Fn } from './lint/parser.ts';
import { projectOf, walk } from './lint/repo.ts';
import { lintMutation } from './lint/rules.ts';

/** The best first: a wrong boundary is what a weak contract misses most often. */
const KINDS = ['comparison', 'guard', 'early-return', 'boolean', 'negation', 'arithmetic', 'arm-swap', 'constant', 'literal'] as const;
type Kind = (typeof KINDS)[number];
type Edit = { kind: Kind; at: number; end: number; text: string };
export type Mutant = { file: string; line: number; fn: string; proof: string; kind: Kind; what: string; diff: string };
export type Status = 'killed' | 'survived' | 'invalid';

function refuse(message: string): never {
  throw new Error(message);
}

// ---- The mutations of one body

const SWAPS: Readonly<Record<string, readonly [Kind, string]>> = {
  '<': ['comparison', '<='], '<=': ['comparison', '<'], '>': ['comparison', '>='], '>=': ['comparison', '>'],
  '==': ['comparison', '!='], '!=': ['comparison', '=='], '&&': ['boolean', '||'], '||': ['boolean', '&&'],
  '+': ['arithmetic', '-'], '-': ['arithmetic', '+'], '+=': ['arithmetic', '-='], '-=': ['arithmetic', '+='],
};
const WORDS: Readonly<Record<string, readonly [Kind, string]>> = {
  true: ['boolean', 'false'], false: ['boolean', 'true'],
  saturating_add: ['arithmetic', 'saturating_sub'], saturating_sub: ['arithmetic', 'saturating_add'],
};
/** Words that a value may follow, so an operator after one is not between two values. */
const BEFORE_VALUE = new Set(['return', 'if', 'while', 'match', 'in', 'else', 'break', 'let', 'mut', 'ref', 'move', 'as', 'loop', 'for']);
const INTEGER = /^(0x[0-9a-fA-F_]+|[0-9][0-9_]*)((?:[iu](?:8|16|32|64|128|size))?)$/;

/** The edits of a body, the best first. `text` is the whole file, which the offsets of the tokens are in. */
export function editsOf(text: string, body: readonly Token[]): Edit[] {
  const edits: Edit[] = [];
  const word = (i: number) => (body[i] && !['string', 'char'].includes(body[i].kind) ? body[i].text : '');
  const source = (from: number, to: number) => text.slice(body[from].at, body[to].end);
  const change = (kind: Kind, from: number, to: number, by: string) => void edits.push({ kind, at: body[from].at, end: body[to].end, text: by });

  const close: number[] = [];
  const open: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (['(', '[', '{'].includes(word(i))) open.push(i);
    else if ([')', ']', '}'].includes(word(i))) close[open.pop()!] = i;
  }
  /** The first of these at or after `i`, outside the brackets that open on the way. */
  const find = (i: number, ...texts: string[]) => {
    while (i < body.length && !texts.includes(word(i))) i = (close[i] ?? i) + 1;
    return i;
  };
  const isValue = (i: number) => {
    const it = body[i];
    if (!it) return false;
    return it.kind === 'word' ? !BEFORE_VALUE.has(it.text) : ['number', 'string', 'char'].includes(it.kind) || [')', ']', '?'].includes(it.text);
  };

  // Types have `<`, `&&` and numbers that are not operators or values, and what a pattern names is only matched.
  const types = new Set<number>();
  const patterns = new Set<number>();
  const mark = (set: Set<number>, from: number, to: number) => { for (let i = from; i < to; i++) set.add(i); };
  const angles = (i: number) => {
    let depth = 0;
    do depth += { '<': 1, '>': -1, '>>': -2 }[word(i++)] ?? 0; while (depth > 0 && i < body.length);
    return i;
  };
  const typeEnd = (i: number): number => {
    while (['&', '&&', '*', 'mut', 'const', 'dyn', 'impl'].includes(word(i)) || body[i]?.kind === 'lifetime') i++;
    if (word(i) === '(' || word(i) === '[') return close[i] + 1;
    if (word(i) !== '<') i++;
    for (;;) {
      if (word(i) === '<') i = angles(i);
      else if (word(i) === '::') i += word(i + 1) === '<' ? 1 : 2;
      else if (word(i) === '(' && /^(?:Fn|FnMut|FnOnce|fn)$/.test(word(i - 1))) i = close[i] + 1;
      else return word(i) === '->' ? typeEnd(i + 1) : i;
    }
  };
  type Arm = { pattern: number; arrow: number; end: number };
  const matches: Arm[][] = [];
  for (let i = 0; i < body.length; i++) {
    if (types.has(i)) continue;
    const it = word(i);
    if (it === 'as') mark(types, i + 1, typeEnd(i + 1));
    else if (it === '<' && !isValue(i - 1)) mark(types, i, angles(i));
    else if (it === 'let') {
      const end = find(i + 1, ':', '=', ';');
      mark(patterns, i + 1, end);
      if (word(end) === ':') mark(types, end, typeEnd(end + 1));
    } else if (it === '|' && !isValue(i - 1) && !patterns.has(i)) {
      // The parameters of a closure.
      const end = find(i + 1, '|');
      mark(types, i, word(end + 1) === '->' ? typeEnd(end + 2) : end + 1);
    } else if (it === 'matches' && word(i + 1) === '!') mark(patterns, find(i + 3, ','), close[i + 2]);
    else if (it === 'match') {
      const start = find(i + 1, '{');
      const arms: Arm[] = [];
      for (let at = start + 1; at < close[start];) {
        const arrow = find(at, '=>');
        mark(patterns, at, find(at, 'if', '=>'));
        let end = arrow + 1;
        // An arm that is a block needs no comma after it.
        if (/^(?:\{|if|match|while|for|loop)$/.test(word(end))) do end = close[find(end, '{')] + 1; while (word(end) === 'else');
        else end = Math.min(find(end, ','), close[start]);
        arms.push({ pattern: at, arrow, end });
        at = word(end) === ',' ? end + 1 : end;
      }
      matches.push(arms);
    }
  }

  // The unit variants that this body answers with, by their type. Another one of the same type is a wrong answer that compiles.
  const variants = new Map<string, Map<string, number[]>>();
  for (const [i, { kind }] of body.entries()) {
    if (types.has(i)) continue;
    const it = word(i);
    const isBinary = isValue(i - 1);
    if (SWAPS[it] && isBinary) change(SWAPS[it][0], i, i, SWAPS[it][1]);
    else if (WORDS[it] && !patterns.has(i)) change(WORDS[it][0], i, i, WORDS[it][1]);
    else if (it === '!' && !isBinary) change('negation', i, i, '');
    else if (kind === 'number' && word(i - 1) !== '.') {
      const [, digits, suffix] = INTEGER.exec(it) ?? [];
      if (!digits) continue;
      const value = BigInt(digits.replaceAll('_', ''));
      change('literal', i, i, (digits.startsWith('0x') ? `0x${(value + 1n).toString(16)}` : `${value + 1n}`) + suffix);
      if (value > 0n) change('literal', i, i, `0${suffix}`);
    } else if (it === 'Some' && word(i + 1) === '(' && !patterns.has(i)) change('constant', i, close[i + 1], 'None');
    else if (/^[A-Z]/.test(it) && word(i + 1) === '::' && /^[A-Z]/.test(word(i + 2)) && word(i - 1) !== '::' && !['::', '(', '{'].includes(word(i + 3)) && !patterns.has(i)) {
      const same = variants.get(it) ?? variants.set(it, new Map()).get(it)!;
      same.set(word(i + 2), [...(same.get(word(i + 2)) ?? []), i + 2]);
    } else if (it === 'if') {
      const start = find(i + 1, '{', '=>');
      // A guard of a match has no block, and an `else` needs its `if`.
      if (word(start) !== '{' || word(start + 1) !== 'return' || word(close[start] + 1) === 'else') continue;
      // A lone `!x`, `==` or `!=` is turned around already.
      const isTurned = find(i + 1, '&&', '||') >= start && (word(i + 1) === '!' || find(i + 1, '==', '!=') < start);
      if (!isTurned && find(i + 1, 'let') >= start) change('guard', i + 1, start - 1, `!(${source(i + 1, start - 1)})`);
      if (['{', '}', ';'].includes(word(i - 1))) change('early-return', i, close[start], '');
    }
  }
  for (const same of variants.values()) {
    const names = [...same.keys()];
    if (names.length < 2) continue;
    for (const [at, name] of names.entries()) for (const i of same.get(name)!) change('constant', i, i, names[(at + 1) % names.length]);
  }
  for (const arms of matches) {
    // An answer that uses a name of its pattern means nothing in another arm.
    const isBound = ({ pattern, arrow, end }: Arm) => body.slice(pattern, arrow).some((it, i) =>
      patterns.has(pattern + i) && it.kind === 'word' && /^[a-z]/.test(it.text) && !WORDS[it.text] && body.slice(arrow + 1, end).some(({ text: used }) => used === it.text));
    for (const [at, second] of arms.entries()) {
      const first = arms[at - 1];
      if (!first || isBound(first) || isBound(second)) continue;
      const [one, two] = [source(first.arrow + 1, first.end - 1), source(second.arrow + 1, second.end - 1)];
      const between = text.slice(body[first.end - 1].end, body[second.arrow + 1].at);
      if (squash(one) !== squash(two)) change('arm-swap', first.arrow + 1, second.end - 1, two + between + one);
    }
  }
  return edits.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.at - b.at);
}

// ---- One file

/** The name of a function in the output of the prover. An impl is named by the words of its header, without its generics. */
export function proofName(file: string, { owner, name }: Pick<Fn, 'owner' | 'name'>): string {
  const module = basename(file, '.rt');
  // The parser writes `::` with a space before it inside a header, and without one after each owner.
  const inside = owner.split(/(?<! )::/).filter(Boolean).map((it) => {
    const [, kind, header] = /^(impl|trait) ([\s\S]*)$/.exec(it) ?? [];
    if (!kind) return it;
    let [depth, at] = [0, 0];
    if (header.startsWith('<')) do depth += { '<': 1, '>': -1 }[header[at++]] ?? 0; while (depth > 0);
    const words = header.slice(at).split(/ where\b/)[0].match(/[A-Za-z0-9]\w*/g) ?? [];
    return kind === 'trait' ? words[0] : ['impl', ...words].join('-');
  });
  return [...(module === 'main' ? [] : [module]), ...inside, name].join('-');
}

/** A unified diff of one edit, with three lines of context. */
export function diffOf(file: string, text: string, { at, end, text: by }: Pick<Edit, 'at' | 'end' | 'text'>): string {
  const lines = text.split('\n');
  // The end of a file is in no edit, since the last brace of a body is not. It may be in the context.
  const isWhole = lines.at(-1) === '';
  if (isWhole) lines.pop();
  const [first, last] = [lineAt(text, at) - 1, lineAt(text, end) - 1];
  const changed = text.slice(text.lastIndexOf('\n', at - 1) + 1, at) + by + text.slice(end).split('\n', 1)[0];
  const added = changed.trim() ? changed.split('\n') : [];
  const from = Math.max(0, first - 3);
  const [before, after] = [lines.slice(from, first), lines.slice(last + 1, last + 4)];
  const isOpen = (at: number) => !isWhole && at === lines.length - 1;
  const show = (sign: string, some: readonly string[], endsAt: number) =>
    some.map((line) => `${sign}${line}\n`).join('') + (some.length > 0 && isOpen(endsAt) ? '\\ No newline at end of file\n' : '');
  const around = before.length + after.length;
  return `--- a/${file}\n+++ b/${file}\n@@ -${from + 1},${around + last - first + 1} +${from + 1},${around + added.length} @@\n` +
    show(' ', before, first - 1) + show('-', lines.slice(first, last + 1), last) + show('+', added, last) + show(' ', after, last + after.length);
}

/** Where the mutations of a file belong: core, the primitives of the wire, or rules/NN-<slug>. */
const domainOf = (file: string, wirePath: string) =>
  file.startsWith(`${wirePath}/`) ? wirePath : file.split('/').slice(0, file.startsWith('rules/') ? 2 : 1).join('/');

/** Why a file has no mutations here, if so. */
function skipped(file: string, text: string): string | undefined {
  if (!/^(?:[^/]+\/)+src\/[^/]+\.rt$/.test(file)) return 'is not a .rt file directly in the src/ of a crate';
  if (/\/(?:lib|tests)\.rt$/.test(file)) return 'is lib.rt or tests.rt';
  // The codec of gen-wire and the router of gen-dispatch.
  return /^\/\/ GENERATED BY\b/.test(text) ? 'is generated' : undefined;
}

type Lines = readonly [from: number, to: number];
/** The mutants of one file, the best of each function first. With `touched`, only of the functions with one of these lines. */
export function mutantsOf(file: string, text: string, touched?: readonly Lines[]): Mutant[] {
  const { functions, tests } = parseRattle(text);
  return functions.flatMap((it) => {
    const [head, tail] = [it.body[0], it.body.at(-1)!];
    // A method of a trait may have no body.
    if (isTest(it) || head.text !== '{' || tests.some(({ span: [from, to] }) => from <= head.at && head.at < to)) return [];
    if (touched && !touched.some(([from, to]) => from <= lineAt(text, tail.at) && it.line <= to)) return [];
    const proof = proofName(file, it);
    return editsOf(text, it.body).map((edit) => {
      const short = (code: string) => { const flat = squash(code); return `\`${flat.length > 60 ? `${flat.slice(0, 57)}...` : flat}\``; };
      const was = short(text.slice(edit.at, edit.end));
      const what = edit.text ? `${was} becomes ${short(edit.text)}` : `${was} is gone`;
      const diff = `# expect: \`${proof}\` has goals\n# In ${it.name}, ${what}.\n${diffOf(file, text, edit)}`;
      return { file, line: lineAt(text, edit.at), fn: it.name, proof, kind: edit.kind, what, diff };
    });
  });
}

// ---- The sources

/** Git without the environment of a hook, which could point it at another repository. */
function git(root: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const { status, stdout, stderr, error } = spawnSync('git', ['-c', 'core.quotePath=off', ...args], { cwd: root, env, encoding: 'utf8', maxBuffer: 2 ** 30 });
  return status === 0 ? stdout : refuse(`git ${args[0]} failed: ${error?.message ?? stderr.trim()}`);
}

/** The lines of each file that changed since the branch left `base`. Lines that are only gone are a place between two lines. */
function touchedLines(root: string, base: string): Map<string, Lines[]> {
  if (!base || base.startsWith('-')) refuse(`--diff: not a git ref: ${base}`);
  const found = new Map<string, Lines[]>();
  let lines: Lines[] = [];
  const diff = git(root, 'diff', '--merge-base', '--relative', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', base, '--', '*.rt');
  for (const line of diff.split('\n')) {
    const path = /^\+\+\+ b\/([^\t]+)/.exec(line)?.[1];
    if (path) found.set(path, (lines = []));
    const [, at, count = '1'] = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line) ?? [];
    if (at) lines.push(count === '0' ? [Number(at) + 0.5, Number(at) + 0.5] : [Number(at), Number(at) + Number(count) - 1]);
  }
  return found;
}

function read(root: string, file: string): string {
  const bytes = regular(root, file);
  return typeof bytes === 'string' ? refuse(`${file}: ${bytes}`) : bytes.toString('utf8');
}

type Scope = { file?: string; domain?: string; diff?: string };
export function generate(root: string, { file, domain, diff }: Scope = {}): Mutant[] {
  const { wirePath } = projectOf(root);
  if (domain !== undefined && !/^\d{2}-[\w-]+$/.test(domain)) refuse(`--domain ${domain}: not NN-<slug>`);
  if (file !== undefined) {
    if (file.split('/').some((part) => ['', '.', '..'].includes(part))) refuse(`--file ${file}: not a path from --root`);
    const why = skipped(file, read(root, file));
    if (why) refuse(`${file} ${why}, so it has no mutations here`);
  }
  const touched = diff === undefined ? undefined : touchedLines(root, diff);
  const all = new Set(['core', 'rules', wirePath].flatMap((dir) => walk(root, dir)).map(({ path }) => path).filter((path) => path.endsWith('.rt')));
  const files = file !== undefined ? [file] : [...all].filter((path) => (domain === undefined || path.startsWith(`rules/${domain}/`)) && (!touched || touched.has(path)));
  if (files.length === 0 && !touched) refuse(`no .rt files in ${domain === undefined ? root : `rules/${domain}`}`);
  return files.sort().flatMap((path) => {
    const text = read(root, path);
    if (skipped(path, text)) return [];
    try {
      return mutantsOf(path, text, touched?.get(path));
    } catch (error) {
      throw error instanceof Refusal ? new Error(`${path}:${lineAt(text, error.at)}: ${error.message}`) : error;
    }
  });
}

// ---- The proofs, in a copy

/** Runs from the project, whose tools/env.sh knows its names and caches. The Bazel server and its output stay next to the copy. */
const SETUP = `set -euo pipefail
source "$1/tools/env.sh"
export UNICORN_BAZEL_ROOT=$2/bazel UNICORN_NO_METRICS=1 UNICORN_KIND=mutate`;
const PROVE = `${SETUP}
target=$(unicorn_crate_target "$3")
cd "$2/tree"
exec tools/b --max_idle_secs=60 run "$target.dev" -- --only "$4"`;
const SHUTDOWN = `${SETUP}
cd "$2/tree"
tools/b shutdown || true
chmod -R u+w "$2/bazel"`;

function patch(dir: string, diff: string, ...options: string[]): void {
  const { status, stdout, stderr, error } = spawnSync('patch', [...options, '-f', '-s', '-F0', '-p1', '-d', dir], { input: diff, encoding: 'utf8' });
  if (status !== 0) refuse(`a generated diff does not apply: ${error?.message ?? (stdout + stderr).trim()}\n${diff}`);
}

/** Judges each mutant in a copy of the sources, which is gone at the end. */
export function verify(root: string, mutants: readonly Mutant[], runner: string | undefined, tell: (mutant: Mutant, status: Status) => void): Status[] {
  if (mutants.length === 0) return [];
  // Not the system's temporary directory: that may be in memory, and the output of Bazel takes gigabytes.
  const cache = process.env.UNICORN_CACHE_BASE ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'unicorn-cache');
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, 'gen-mutants-'));
  const tree = join(work, 'tree');
  // An interrupt stops the runner, and then this process, once the copy is gone.
  const wait = () => {};
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, wait);
  const prove = ({ file, proof }: Mutant) => {
    const crate = dirname(dirname(file));
    const [command, ...args] = runner === undefined ? ['bash', '-c', PROVE, 'gen-mutants', root, work, crate, proof] : ['sh', '-c', `${runner} "$@"`, 'gen-mutants', crate, proof];
    const { status, signal, error, stdout, stderr } = spawnSync(command, args, { cwd: tree, encoding: 'utf8', maxBuffer: 2 ** 30 });
    // Over 128 a shell reports a signal.
    if (error || status === null || status > 128) refuse(`the runner did not finish on ${proof}: ${error?.message ?? signal ?? `exit code ${status}`}`);
    return { isProved: status === 0, output: stdout + stderr };
  };
  try {
    for (const path of git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)) {
      const bytes = regular(root, path);
      // Deleted here, but not committed yet.
      if (bytes === 'missing') continue;
      if (typeof bytes === 'string') refuse(`${path}: ${bytes}`);
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      copyFileSync(join(root, path), join(tree, path));
    }
    const clean = new Set<string>();
    return mutants.map((mutant) => {
      const { file, proof, diff } = mutant;
      // Without this, a function that is not proved yet would seem to kill all its mutants.
      if (!clean.has(`${file} ${proof}`)) {
        const { isProved, output } = prove(mutant);
        if (!isProved) refuse(`${proof} is not proved before any mutation:\n${output.trim().split('\n').slice(-30).join('\n')}`);
        clean.add(`${file} ${proof}`);
      }
      const text = read(tree, file);
      patch(tree, diff, '--no-backup-if-mismatch');
      const { isProved, output } = prove(mutant);
      writeFileSync(join(tree, file), text);
      const status = isProved ? 'survived' : output.includes(`\`${proof}\` has goals`) ? 'killed' : 'invalid';
      tell(mutant, status);
      return status;
    });
  } finally {
    if (runner === undefined) spawnSync('bash', ['-c', SHUTDOWN, 'gen-mutants', root, work], { stdio: 'ignore' });
    rmSync(work, { recursive: true, force: true });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, wait);
  }
}

// ---- What stays

/** The best killed mutants of each function, at most `max`. They come sorted. */
export function select(mutants: readonly Mutant[], statuses: readonly Status[], max: number): Mutant[] {
  const kept = new Map<string, number>();
  return mutants.filter(({ file, proof }, i) => {
    const count = kept.get(`${file} ${proof}`) ?? 0;
    if (statuses[i] !== 'killed' || count >= max) return false;
    kept.set(`${file} ${proof}`, count + 1);
    return true;
  });
}

/** What a diff changes, whatever its header and context. */
const changeOf = (diff: string) => diff.split('\n').filter((line) => /^[+-]/.test(line)).join('\n');

/** Where each of these goes. A second one of the same name gets a number. */
function destinations(root: string, mutants: readonly Mutant[]): [path: string, mutant: Mutant][] {
  const { wirePath } = projectOf(root);
  const taken = new Set<string>();
  return mutants.map((mutant) => {
    const stem = `${domainOf(mutant.file, wirePath)}/tests/mutations/${mutant.proof}-${mutant.kind}`;
    let path = `${stem}.diff`;
    for (let n = 2; taken.has(path); n++) path = `${stem}-${n}.diff`;
    taken.add(path);
    const at = regular(root, path);
    if (typeof at === 'string' && at !== 'missing') refuse(`${path}: ${at}`);
    return [path, mutant];
  });
}

/** Writes these mutants. Returns the files written, and those that are there with another mutation. */
export function write(root: string, mutants: readonly Mutant[], isForced: boolean): { written: string[]; refused: string[] } {
  const [written, refused]: [string[], string[]] = [[], []];
  for (const [path, { diff }] of destinations(root, mutants)) {
    // The same change under another name, as one written by hand, would only run twice.
    if (walk(root, dirname(path)).some((it) => it.path.endsWith('.diff') && changeOf(read(root, it.path)) === changeOf(diff))) continue;
    const isThere = regular(root, path) !== 'missing';
    if (isThere && !isForced) {
      refused.push(path);
      continue;
    }
    const [flaw] = lintMutation(path, diff);
    if (flaw) refuse(`the linter refuses ${path}: ${flaw.msg}`);
    patch(root, diff, '--dry-run');
    mkdirSync(dirname(join(root, path)), { recursive: true });
    if (isThere) rmSync(join(root, path));
    writeFileSync(join(root, path), diff, { flag: 'wx' });
    written.push(path);
  }
  return { written, refused };
}

// ---- Command line

function main(): number {
  const flag = { type: 'boolean', default: false } as const;
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: '.' }, file: { type: 'string' }, domain: { type: 'string' }, diff: { type: 'string' }, runner: { type: 'string' },
      'max-per-fn': { type: 'string', default: '1' }, verify: flag, write: flag, force: flag, json: flag, 'fail-on-survivor': flag,
    },
  });
  if ([values.file, values.domain, values.diff].filter((it) => it !== undefined).length > 1) refuse('give only one of --file, --domain and --diff');
  if (!values.verify && (values.write || values['fail-on-survivor'] || values.runner !== undefined)) {
    refuse('--write, --fail-on-survivor and --runner need --verify: only a proof says which mutants are killed');
  }
  if (values.force && !values.write) refuse('--force needs --write');
  if (!/^[1-9]\d{0,2}$/.test(values['max-per-fn'])) refuse(`--max-per-fn ${values['max-per-fn']}: not a number from 1 to 999`);
  const root = resolve(values.root);
  const mutants = generate(root, values);
  const say = values.json ? console.error : console.log;
  const nameOf = ({ file, line, proof, kind, what }: Mutant) => `${file}:${line}: ${proof}, ${kind}: ${what}`;

  // A link in the place of a mutation is refused before the proofs, not after.
  if (values.write) destinations(root, mutants);
  const statuses = values.verify ? verify(root, mutants, values.runner, (mutant, status) => say(`gen-mutants: ${status} ${nameOf(mutant)}`)) : [];
  const survivors = mutants.filter((_, i) => statuses[i] === 'survived');
  const selected = select(mutants, statuses, Number(values['max-per-fn']));
  const { written, refused } = values.write ? write(root, selected, values.force) : { written: [], refused: [] };

  if (values.json) {
    const all = mutants.map((it, i) => ({ ...it, status: statuses[i] ?? 'candidate', isSelected: selected.includes(it) }));
    console.log(JSON.stringify({ mutants: all, written, refused }, null, 2));
  } else if (!values.verify) for (const it of mutants) console.log(nameOf(it));
  for (const it of survivors) {
    console.error(`gen-mutants: WARNING, SURVIVED ${nameOf(it)}\n  ${it.fn} is still proved: its contract is too weak, the code is dead, or the mutant means the same`);
  }
  for (const path of written) say(`gen-mutants: wrote ${path}`);
  for (const path of refused) console.error(`gen-mutants: ${path} exists with another mutation; --force replaces it`);
  const count = (status: Status) => statuses.filter((it) => it === status).length;
  say(`gen-mutants: ${mutants.length} mutants${values.verify ? `, ${count('killed')} killed, ${survivors.length} survived, ${count('invalid')} invalid` : ', not verified'}`);
  return refused.length > 0 || (values['fail-on-survivor'] && survivors.length > 0) ? 1 : 0;
}

if (import.meta.main) {
  // `stripTypeScriptTypes`, under gen-wire, is still experimental and warns on every run.
  process.removeAllListeners('warning');
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`gen-mutants: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
