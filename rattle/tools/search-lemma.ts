#!/usr/bin/env node
// Finds an AnTT declaration by name, type or module, and prints the import line to copy.
//
//   search-lemma.ts <query>... [--type <pattern>] [--name <pattern>] [--module <prefix>] [--regex]
//                   [--local-only | --upstream-only] [--limit <N>] [--json] [--rebuild] [--rattle <dir>] [--root <dir>]
//
// A query matches the name, the signature or the module; several must all match. Patterns are substrings in any case, or
// regular expressions with --regex. In --type a lone `_` stands for any text: --type 'length (_ ++ _) ≡'.
//
// The Rattle checkout (--rattle, then $UNICORN_RATTLE_DIR, then ~/.cache/rattle/rattle) is indexed once per revision, in
// ~/.cache/unicorn-cache/lemma-index/<revision>.tsv. The project at --root is read again on every run. One line each:
//   <import module> TAB <name> TAB <kind> TAB <signature> TAB <file>:<line>
// Kinds: def, abbrev, unfoldable, instance, data (with its constructors), record, field, ruleset, reexport.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, loadConfig } from './config.ts';
import { blankSpans, lexAntt, squash } from './lint/lexer.ts';

type Row = { module: string; name: string; kind: string; signature: string; at: string };

// ---- One file

/** A line that opens a declaration or a block of them. A keyword right before a type is a name, as in the field `pub from : A`. */
const OPENS = /^( *)((?:(?:abbrev|unfoldable|instance) )*)(?:(pub) (?:(mod|mutual|record|data|from|use|open|ruleset) (?=[^ :{(⦃]))?|(mod|mutual|record|data)\b ?)/gm;
const WHERE = /(?:^| )where(?: |$)/;

/** The lexer decides what a comment is. Text that is half written has no tokens, and only its line comments go. */
function uncomment(text: string): string {
  if (!text.includes('--') && !text.includes('{-')) return text;
  try {
    return blankSpans(text, lexAntt(text).comments);
  } catch {
    return text.replace(/(?<![^\s(){}])--[^\n]*/g, '');
  }
}

/** The rest of a declaration on one line: up to `where`, or as long as its lines are indented deeper than its first. */
function headerAt(text: string, start: number, indent: number, hasWhere: boolean): string {
  let end = start;
  for (let at = start; at <= text.length;) {
    const newline = text.indexOf('\n', at);
    const stop = newline < 0 ? text.length : newline;
    const line = text.slice(at, stop);
    const code = line.trimStart();
    if (code && !code.startsWith('--')) {
      if (at > start && line.length - code.length <= indent) break;
      end = stop;
      if (hasWhere && WHERE.test(line)) break;
    }
    at = stop + 1;
  }
  const header = squash(uncomment(text.slice(start, end)));
  return hasWhere ? header.split(WHERE)[0] : header;
}

const splitName = (header: string): [name: string, rest: string] => {
  const space = header.indexOf(' ');
  return space < 0 ? [header, ''] : [header.slice(0, space), header.slice(space + 1)];
};
const joined = (...parts: string[]) => parts.filter(Boolean).join(' ');
const hasExplicit = (parameters: string) => parameters.replace(/\{[^{}]*\}|⦃[^⦃⦄]*⦄/g, '').includes('(');

/** What `pub from M use a, b as c` and `pub use M as c` add to the names of a module. */
function reexports(keyword: string, header: string): { name: string; signature: string }[] {
  const [from, rest] = splitName(header);
  if (keyword === 'use') return [{ name: /(?:^| )as (\S+)$/.exec(rest)?.[1] ?? from, signature: `= ${from}` }];
  const names = / use (.*)$/.exec(` ${rest}`)?.[1] ?? '';
  return names.split(',').map((it) => it.trim()).filter(Boolean).map((it) => {
    const [name, , as] = it.split(' ');
    return { name: as ?? name, signature: `= ${from}.${name}` };
  });
}

/** Every `pub` declaration of one file. The parameters of an enclosing `mod _` are arguments of what it declares, so they come
 * first in the signature. */
function declarationsOf(source: string, fileModule: string, path: string): Row[] {
  if (!source.includes('pub ')) return [];
  const text = source.includes('{-') ? uncomment(source) : source;
  const rows: Row[] = [];
  let around: { indent: number; module: string; parameters: string; record?: string; isHidden: boolean }[] =
    [{ indent: -1, module: fileModule, parameters: '', isHidden: false }];
  let line = 1;
  let counted = 0;
  for (const found of text.matchAll(OPENS)) {
    for (let at = text.indexOf('\n', counted); at >= 0 && at < found.index; at = text.indexOf('\n', counted)) { line++; counted = at + 1; }
    const indent = found[1].length;
    const isPub = found[3] !== undefined;
    const keyword = found[4] ?? found[5];
    // The header of a file, `mod Name .. where`, is as indented as what it holds.
    around = around.filter((it) => it.indent < indent);
    const outer = around.at(-1)!;
    if (keyword === 'mutual' || keyword === 'open') continue;
    // The constructors of a `data` have no `pub` of their own, so its signature keeps them.
    const header = headerAt(text, found.index + found[0].length, indent, keyword === 'mod' || keyword === 'record');
    const [name, rest] = splitName(header);
    if (!name) continue;
    if (keyword === 'mod') {
      const parameters = joined(outer.parameters, name === '_' || hasExplicit(rest) ? rest : '');
      // The first line of code of a file names the file itself.
      if (indent === 0 && name !== '_' && !isPub && !around[1] && !rows.length && outer.indent < 0) outer.parameters = parameters;
      else around.push({ indent, module: name === '_' ? outer.module : `${outer.module}.${name}`, parameters, isHidden: outer.isHidden });
      continue;
    }
    if (keyword === 'record') around.push({ ...outer, indent, record: name, isHidden: outer.isHidden || !isPub });
    if (!isPub || outer.isHidden) continue;
    const add = (row: Pick<Row, 'name' | 'kind' | 'signature'>) => rows.push({ module: outer.module, ...row, at: `${path}:${line}` });
    if (keyword === 'from' || keyword === 'use') {
      for (const it of reexports(keyword, header)) add({ ...it, kind: 'reexport' });
      continue;
    }
    const modifier = /instance|abbrev|unfoldable/.exec(found[2])?.[0];
    if (outer.record) add({ name: `${outer.record}.${name}`, kind: modifier ?? 'field', signature: rest });
    else add({ name, kind: keyword ?? modifier ?? 'def', signature: joined(outer.parameters, rest) });
  }
  return rows;
}

// ---- A tree

/** Every .antt file below a directory. A link is refused, but Rattle links some of its own files: there `within` is the
 * repository that the target must be in. */
function anttFiles(dir: string, within?: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    const isAntt = entry.name.endsWith('.antt');
    if (!entry.isSymbolicLink()) return isAntt && entry.isFile() ? [path] : [];
    const target = statSync(path, { throwIfNoEntry: false });
    if (!isAntt && !target?.isDirectory()) return [];
    if (!within || !target?.isFile() || !realpathSync(path).startsWith(`${within}/`)) throw new Error(`${path} is a symlink${within ? ` to no file of ${within}` : ''}`);
    return [path];
  }).sort();
}

const readOr = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** The crate that a directory holds: its Bazel target, or the directory itself where the crate has no target of its own. */
const crateOf = (dir: string) => /\brattle_(?:library|binary)\(\s*name = "([^"]+)"/.exec(readOr(join(dir, 'BUILD.bazel')))?.[1] ?? basename(dir);
const packageOf = (dir: string) => (JSON.parse(readOr(join(dir, 'antt-project.json')) || '{}') as { name?: string }).name ?? basename(dir);

/** Bazel mounts lemmas/ below specs/Lemmas.antt. A Lib.antt is the root of its directory. */
const MOUNTS: Record<string, string> = { specs: 'specs', lemmas: 'specs.Lemmas', proofs: 'crate.proofs' };

/** The rows of some directories of `root`, with paths from `root` and the module that an import names. */
function indexOf(root: string, dirs: string[], within?: string): Row[] {
  const roots = new Map<string, string>();
  const cached = (dir: string, find: (dir: string) => string) => roots.get(dir) ?? roots.set(dir, find(dir)).get(dir)!;
  // library/third_party holds files that a crate links, and the crate comes first.
  const seen = new Set<string>();
  return dirs.flatMap((dir) => {
    const real = realpathSync(join(root, dir));
    return anttFiles(real, within).flatMap((file) => {
      const target = within ? realpathSync(file) : file;
      if (seen.has(target)) return [];
      seen.add(target);
      const path = join(dir, relative(real, file));
      const [, holder, mount, inner] = /^(.*?)\/(specs|lemmas|proofs|src)\/(.*)\.antt$/.exec(path) ?? [];
      if (!holder) return [];
      const base = mount === 'src' ? cached(join(root, holder), packageOf) : `Rattle.${cached(join(root, holder), crateOf)}.${MOUNTS[mount]}`;
      const module = inner === 'Lib' ? base : `${base}.${inner.replaceAll('/', '.')}`;
      return declarationsOf(readFileSync(file, 'utf8'), module, path);
    });
  });
}

function localRows(root: string): Row[] {
  const wirePath = existsSync(join(root, CONFIG_FILE)) ? loadConfig(root).wirePath : 'wire';
  const dirs = [...new Set(['core', 'rules', ...(wirePath.startsWith('rules/') ? [] : [wirePath])])].filter((dir) => {
    const stat = lstatSync(join(root, dir), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`${join(root, dir)} is a symlink`);
    return stat?.isDirectory();
  });
  // A wrong directory has nothing to find, which would read as an answer.
  if (!dirs.includes('core')) throw new Error(`${root} has no core/`);
  return indexOf(root, dirs);
}

// ---- The cache of the Rattle checkout

const toLine = ({ module, name, kind, signature, at }: Row) => `${module}\t${name}\t${kind}\t${signature}\t${at}\n`;
function fromLines(text: string): Row[] {
  return text.split('\n').filter(Boolean).map((line) => {
    const [module, name, kind, signature, at] = line.split('\t');
    return { module, name, kind, signature, at };
  });
}

function revisionOf(rattle: string): { repository: string; revision: string } {
  for (const dir of ['library', 'antt/lib']) {
    if (!existsSync(join(rattle, dir))) throw new Error(`no Rattle checkout in ${rattle}: ${dir}/ is missing. Set UNICORN_RATTLE_DIR, pass --rattle, or use --local-only`);
  }
  const { status, stdout, stderr } = spawnSync('git', ['-C', rattle, 'rev-parse', '--show-toplevel', 'HEAD'], { encoding: 'utf8' });
  if (status !== 0) throw new Error(`no revision for ${rattle}: ${stderr?.trim() || 'git did not run'}`);
  const [repository, revision] = stdout.trim().split('\n');
  return { repository: realpathSync(repository), revision };
}

/** shortcut: a revision stands for its files, so edits in the checkout need --rebuild. The gate refuses such a checkout anyway. */
function upstreamRows(rattle: string, rebuild: boolean): Row[] {
  const { repository, revision } = revisionOf(rattle);
  const caches = process.env.UNICORN_CACHE_BASE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'unicorn-cache');
  const path = join(caches, 'lemma-index', `${revision}.tsv`);
  const cache = lstatSync(path, { throwIfNoEntry: false });
  if (cache && !cache.isFile()) throw new Error(`${path} is not a regular file`);
  // An index older than this tool may come from other rules.
  if (cache && !rebuild && cache.mtimeMs >= statSync(import.meta.filename).mtimeMs) return fromLines(readFileSync(path, 'utf8'));
  const start = performance.now();
  const rows = indexOf(rattle, ['antt/lib', 'library'], repository);
  mkdirSync(dirname(path), { recursive: true });
  const next = `${path}.${process.pid}`;
  try {
    writeFileSync(next, rows.map(toLine).join(''), { flag: 'wx' });
    renameSync(next, path);
  } finally {
    rmSync(next, { force: true });
  }
  console.error(`search-lemma: indexed ${rows.length} declarations of Rattle ${revision.slice(0, 12)} in ${Math.round(performance.now() - start)} ms, ${path}`);
  return rows;
}

// ---- The search

const WILDCARD = /(?<![^\s(){},])_(?![^\s(){},])/;
function pattern(text: string, isRegex: boolean, hasWildcards = false): RegExp {
  if (isRegex) return new RegExp(text, 'iu');
  const parts = hasWildcards ? squash(text).split(WILDCARD) : [text];
  return new RegExp(parts.map((it) => RegExp.escape(it)).join('.*?'), 'iu');
}

/** Lower comes first: what any crate can import, then declarations before re-exports, then the closest name or conclusion. */
function rank({ module, name, kind, signature, at }: Row, names: RegExp[], type?: RegExp): number {
  const isPrivate = module.includes('.crate.') || at.includes('/tests/');
  const short = name.slice(name.lastIndexOf('.') + 1);
  const closest = names.some((it) => it.exec(short)?.[0] === short) ? 0 : names.some((it) => it.test(name)) ? 1 : 2;
  const inConclusion = !type || type.test(signature.slice(signature.lastIndexOf('→') + 1));
  return (isPrivate ? 12 : 0) + (kind === 'reexport' ? 6 : 0) + closest * 2 + (inConclusion ? 0 : 1);
}

/** A field comes with its record. */
const importLine = ({ module, name, kind }: Row) => `from ${module} use ${kind === 'field' ? name.slice(0, name.lastIndexOf('.')) : name}`;

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      type: { type: 'string' }, name: { type: 'string' }, module: { type: 'string' }, regex: { type: 'boolean', default: false },
      'local-only': { type: 'boolean' }, 'upstream-only': { type: 'boolean' }, limit: { type: 'string', default: '30' },
      json: { type: 'boolean' }, rebuild: { type: 'boolean', default: false }, rattle: { type: 'string' }, root: { type: 'string', default: '.' },
    },
  });
  const { regex, rebuild, module: prefix } = values;
  if (values['local-only'] && (values['upstream-only'] || rebuild)) throw new Error('--local-only leaves out what --upstream-only and --rebuild are about');
  if (!/^[1-9]\d{0,8}$/.test(values.limit)) throw new Error(`--limit is not a positive integer: ${values.limit}`);
  const hasFilter = [...positionals, values.type, values.name, prefix].some(Boolean);
  if (!hasFilter && !rebuild) throw new Error('nothing to search for: give a query, --type, --name or --module');

  const root = resolve(values.root);
  const rattle = resolve(values.rattle ?? (process.env.UNICORN_RATTLE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'rattle/rattle')));
  const queries = positionals.map((it) => pattern(it, regex));
  const type = values.type ? pattern(values.type, regex, true) : undefined;
  const name = values.name ? pattern(values.name, regex) : undefined;
  const matches = (row: Row) =>
    (!prefix || row.module.startsWith(prefix) || row.module.startsWith(`Rattle.${prefix}`)) &&
    (!name || name.test(row.name)) &&
    (!type || (row.kind !== 'reexport' && type.test(row.signature))) &&
    queries.every((it) => it.test(row.name) || it.test(row.signature) || it.test(`${row.module}.${row.name}`));

  const local = values['upstream-only'] || !hasFilter ? [] : localRows(root).filter(matches).map((row) => ({ ...row, origin: 'local' }));
  const upstream = values['local-only'] ? [] : upstreamRows(rattle, rebuild);
  if (!hasFilter) return;
  const names = name ? [name, ...queries] : queries;
  const found = [...local, ...upstream.filter(matches).map((row) => ({ ...row, origin: 'upstream' }))]
    .map((row) => ({ row, order: rank(row, names, type) }))
    .sort((a, b) => a.order - b.order || a.row.name.length - b.row.name.length)
    .map(({ row }) => row);
  const shown = found.slice(0, Number(values.limit));
  if (values.json) {
    const results = shown.map(({ at, ...row }) => {
      const colon = at.lastIndexOf(':');
      return { ...row, file: at.slice(0, colon), line: Number(at.slice(colon + 1)), import: importLine(row as Row) };
    });
    console.log(JSON.stringify({ root, rattle, total: found.length, results }, null, 2));
    return;
  }
  for (const row of shown) console.log(`${importLine(row)}\n    ${joined(row.name, row.signature)}\n    ${row.kind}, ${row.origin} ${row.at}`);
  console.error(`search-lemma: ${shown.length} of ${found.length} matches${found.length > shown.length ? ', --limit shows more' : ''}`);
}

try {
  main();
} catch (error) {
  console.error(`search-lemma: ${(error as Error).message}`);
  process.exitCode = 2;
}
