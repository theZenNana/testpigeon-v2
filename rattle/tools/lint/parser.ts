// The closed subset of Rattle, AnTT and BUILD.bazel that the judge reads. Anything else is refused, not skipped: a form that is
// missing here is added by a change of the kit, with a test, and never by a PR of a consumer.
// It reads attributes, signatures and contracts, as in compiler/syntax/src/parser/{items,signatures}.rt. Bodies are only tokens.
import { Refusal, blankSpans, lexAntt, lexBuild, lineAt, rattleToken, refuseHidden, squash, type Span, type Token } from './lexer.ts';

/** `text` has no comments. `kind` is `ensures`, and `name` the word after it, as `io` or a label. */
export type Clause = { kind: string; name: string; text: string };
export type Fn = {
  name: string; owner: string; line: number; attributes: string[]; isPub: boolean;
  /** From the visibility to the last clause, one spelling for each meaning. */
  header: string;
  clauses: Clause[]; body: Token[];
};
export type RattleFile = {
  attributes: string[]; ghosts: string[]; functions: Fn[];
  /** Attributes of what is not a function. */
  others: { text: string; line: number }[];
  /** Each item under #[test] or #[cfg(test)], whole and without its comments, after the modules it is in, and where it is. */
  tests: { name: string; text: string; span: Span }[];
  /** The source with comments and strings blanked, every offset in place. */
  clean: string;
};

const ITEM_ATTRIBUTES = new Set(['total', 'partial', 'never_panics', 'test', 'inline', 'cold', 'must_use', 'derive', 'cfg', 'unconfined', 'dialect']);
const FILE_ATTRIBUTES = new Set(['total', 'partial', 'never_panics', 'targets', 'unconfined', 'dialect']);
const CONTEXTUAL = new Set(['always', 'canceled', 'panics_only_if', 'spec', 'total_if']);
const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

class Reader {
  readonly text: string;
  readonly hidden: Span[] = [];
  readonly file: RattleFile = { attributes: [], ghosts: [], functions: [], others: [], tests: [], clean: '' };
  token!: Token;
  /** The words the parser is past, so that a signature is what it read. */
  private readonly passed: string[] = [];

  constructor(text: string) {
    refuseHidden(text);
    this.text = text;
    this.token = rattleToken(text, 0, this.hidden);
  }

  refuse(message: string, at = this.token.at): never { throw new Refusal(at, message); }
  is(...texts: string[]) { return texts.includes(this.token.text) && !['string', 'char'].includes(this.token.kind); }
  /** The token after this one. */
  second() { return rattleToken(this.text, this.token.end, []); }
  take(): Token {
    const { token } = this;
    if (token.kind === 'end') this.refuse('the file ends too early');
    this.passed.push(token.text);
    this.token = rattleToken(this.text, token.end, this.hidden);
    return token;
  }
  expect(text: string) { return this.is(text) ? this.take() : this.refuse(`expected ${text}, found ${this.token.text || 'the end'}`); }
  word() { return this.token.kind === 'word' ? this.take().text : this.refuse(`expected a name, found ${this.token.text || 'the end'}`); }
  since(mark: number) { return this.passed.slice(mark).join(' '); }
  get mark() { return this.passed.length; }

  /** `{ .. }` with AnTT inside. Its lines stay, since AnTT reads their columns. */
  antt(): string {
    if (!this.is('{')) this.refuse(`expected {, found ${this.token.text}`);
    const { at } = this.token;
    const { end, hidden, comments } = lexAntt(this.text, at, true);
    this.hidden.push(...hidden);
    const inside = blankSpans(this.text.slice(at + 1, end - 1), comments.map(([from, to]) => [from - at - 1, to - at - 1] as const));
    const text = inside.split('\n').map((line) => line.trimEnd()).filter(Boolean).join('\n').trim();
    this.passed.push(`{ ${text} }`);
    this.token = rattleToken(this.text, end, this.hidden);
    return text;
  }

  /** From a bracket to its pair. In a body the forms that could hide a contract or an item are refused. */
  group(isBody = false): Token[] {
    const out: Token[] = [];
    const open: Token[] = [];
    do {
      if (this.is('ghost') && !isBody) { this.ghostField(); continue; }
      const { token } = this;
      if (isBody) this.inBody();
      if (token.kind === 'mark' && PAIRS[token.text]) open.push(token);
      if (token.kind === 'mark' && ')]}'.includes(token.text) && PAIRS[open.pop()?.text ?? ''] !== token.text) this.refuse(`${token.text} without its pair`);
      out.push(this.take());
      if (this.token.kind === 'end' && open.length) this.refuse(`${open.at(-1)!.text} never closes`, open.at(-1)!.at);
    } while (open.length);
    return out;
  }

  private inBody() {
    const { token } = this;
    if (token.kind === 'mark' && token.text === '#') this.refuse('attribute in the body of a function');
    if (token.kind !== 'word') return;
    if (['requires', 'ensures', 'ghost', 'impl', 'trait', 'mod', 'struct', 'enum', 'macro_rules', 'extern', 'asm'].includes(token.text)) this.refuse(`${token.text} in the body of a function`);
    if (token.text === 'fn' && this.second().kind === 'word') this.refuse('function in the body of another');
    if ((token.text === 'prove' && this.second().text === '!') || (CONTEXTUAL.has(token.text) && this.second().text === '{')) this.refuse(`${token.text} in the body of a function`);
  }

  /** A type, or anything else that ends at one of these marks outside its own brackets. */
  until(...stops: string[]) {
    let angles = 0;
    while (this.token.kind !== 'end') {
      if (angles <= 0 && (this.is(...stops) || this.atClause())) return;
      if (this.is('<')) angles++;
      else if (this.is('>')) angles--;
      else if (this.is('>>')) angles -= 2;
      if (this.is('{')) this.refuse('brace in a type');
      if (this.is(')', ']', '}')) this.refuse(`${this.token.text} without its pair`);
      if (this.is('(', '[')) this.group();
      else this.take();
    }
    this.refuse(`expected ${stops.join(' or ')}`);
  }

  atClause() {
    if (this.token.kind !== 'word') return false;
    if (this.is('requires', 'ensures', 'ghost')) return true;
    if (this.is('for')) return this.second().kind === 'string';
    return CONTEXTUAL.has(this.token.text) && (this.second().text === '{' || this.second().kind === 'word');
  }

  generics() { if (this.is('<')) this.until('(', '{', ';', '=', 'where', ':', 'for'); }

  attribute(isFile: boolean): string {
    const { at } = this.token;
    const { mark } = this;
    this.expect('#');
    if (isFile) this.expect('!');
    this.expect('[');
    const name = this.word();
    if (!(isFile ? FILE_ATTRIBUTES : ITEM_ATTRIBUTES).has(name)) this.refuse(`unknown attribute ${name}`, at);
    if (this.is('(')) this.group();
    this.expect(']');
    const text = this.since(mark).replace(/ /g, '');
    if (['total', 'partial', 'never_panics', 'test', 'cold'].includes(name) && !text.endsWith(`[${name}]`)) this.refuse(`${name} takes no arguments here`, at);
    if (name === 'cfg' && text !== '#[cfg(test)]') this.refuse('the only condition allowed is #[cfg(test)]', at);
    return text;
  }

  items(owner: string, closer?: string) {
    let isFirst = !owner;
    while (closer ? !this.is(closer) : this.token.kind !== 'end') {
      if (this.is('#') && this.second().text === '!') {
        if (!isFirst) this.refuse('an attribute of the file belongs above its first item');
        this.file.attributes.push(this.attribute(true));
        continue;
      }
      isFirst = false;
      const { mark, token: { at } } = this;
      const attributes: string[] = [];
      while (this.is('#')) attributes.push(this.attribute(false));
      const start = this.mark;
      this.item(owner, attributes, at);
      if (!attributes.some((it) => it === '#[test]' || it === '#[cfg(test)]')) continue;
      // An import may start with a brace or with `::`. The name is only for messages, and an item without one is kept too.
      const name = /\b(?:fn|mod|use)\b\W*(\w+)/.exec(this.since(start))?.[1] ?? 'without a name';
      this.file.tests.push({ name, text: owner + this.since(mark), span: [at, this.token.at] });
    }
  }

  private item(owner: string, attributes: string[], at: number) {
    const { mark } = this;
    const isPub = this.is('pub');
    if (isPub) {
      this.take();
      if (this.is('(') && ['crate', 'super', 'self', 'in'].includes(this.second().text)) this.group();
    }
    if (this.is('const') && this.second().text === 'fn') this.take();
    if (this.is('fn')) return this.function(owner, attributes, isPub, mark);
    if (attributes.includes('#[cfg(test)]') && !this.is('mod', 'use')) this.refuse('#[cfg(test)] belongs only on fn, mod or use', at);
    this.file.others.push(...attributes.map((text) => ({ text, line: lineAt(this.text, at) })));
    if (this.is('ghost')) return this.ghostItem(owner);
    const kind = this.word();
    switch (kind) {
      case 'use':
        while (!this.is(';')) if (this.is('{')) this.group(); else this.take();
        break;
      case 'mod': {
        const name = this.word();
        if (this.is(';')) break;
        return this.list(`${owner}${name}::`);
      }
      case 'const':
      case 'static':
        if (this.is('mut')) this.refuse('static mut');
        this.word();
        this.expect(':');
        this.until('=');
        this.expect('=');
        while (!this.is(';')) if (this.is('(', '[', '{')) this.group(true); else { if (this.is(')', ']', '}')) this.refuse(`${this.token.text} without its pair`); this.take(); }
        break;
      case 'type':
        this.until(';');
        break;
      case 'struct':
        this.word();
        this.generics();
        if (this.is('(')) this.group();
        if (this.is('where')) this.until('{', ';');
        if (this.is('{')) { this.group(); return; }
        break;
      case 'enum':
        this.word();
        this.generics();
        if (this.is('where')) this.until('{');
        if (!this.is('{')) this.refuse('expected the variants of an enum');
        this.group();
        return;
      case 'impl':
      case 'trait': {
        const start = this.mark;
        this.until('{');
        return this.list(`${owner}${kind} ${this.since(start)}::`);
      }
      default:
        this.refuse(`unknown item: ${kind}`, at);
    }
    this.expect(';');
  }

  private list(owner: string) {
    this.expect('{');
    this.items(owner, '}');
    this.expect('}');
  }

  private function(owner: string, attributes: string[], isPub: boolean, mark: number) {
    const line = lineAt(this.text, this.expect('fn').at);
    const name = this.word();
    if (this.is('<')) this.until('(');
    if (!this.is('(')) this.refuse(`expected the parameters of ${name}`);
    this.group();
    if (this.is('->')) this.until('where', '{', ';');
    if (this.is('where')) this.until('{', ';');
    const clauses: Clause[] = [];
    while (this.atClause()) clauses.push(this.clause());
    const header = this.since(mark);
    if (this.is(';') && !owner) this.refuse(`${name} has no body`);
    if (!this.is('{', ';')) this.refuse(`unknown clause: ${this.token.text}`);
    const body = this.is('{') ? this.group(true) : [this.take()];
    this.file.functions.push({ name, owner, line, attributes, isPub, header, clauses, body });
  }

  private clause(): Clause {
    if (this.is('for')) this.refuse('a for clause');
    const kind = this.word();
    if (kind === 'ghost') {
      const name = this.word();
      this.expect(':');
      return { kind, name, text: this.antt() };
    }
    const star = this.is('*') ? this.take().text : '';
    const name = this.is('{') ? '' : this.word();
    return { kind: kind + star, name, text: this.antt() };
  }

  private ghostField() {
    const { mark } = this;
    this.expect('ghost');
    this.word();
    this.expect(':');
    this.antt();
    this.file.ghosts.push(this.since(mark));
  }

  private ghostItem(owner: string) {
    const { mark } = this;
    this.expect('ghost');
    if (this.is('{')) this.antt();
    else {
      this.word();
      if (this.is(':')) { this.take(); this.antt(); }
      if (this.is('=')) { this.take(); this.antt(); }
    }
    this.expect(';');
    this.file.ghosts.push(`${owner}${this.since(mark)}`);
  }
}

export function parseRattle(text: string): RattleFile {
  const reader = new Reader(text);
  reader.items('');
  const { file } = reader;
  // Which of two contracts a reader sees must not depend on the reader.
  const seen = new Set<string>();
  for (const { name, owner, line } of file.functions) {
    // Each impl of a trait has the same methods. Its owner is part of what a contract is about.
    const key = /(?:^|::)(?:impl|trait) /.test(owner) ? owner + name : name;
    if (seen.has(key)) throw new Refusal(text.split('\n').slice(0, line - 1).join('\n').length + 1, `${name} is defined twice in this file`, 'L06');
    seen.add(key);
  }
  file.clean = blankSpans(text, reader.hidden.toSorted(([a], [b]) => a - b));
  return file;
}

export const isTest = ({ attributes }: Fn) => attributes.includes('#[test]');

/** What an implementation may not change: the file's attributes, its ghost code, each function up to its body, and all of a test. */
export type Frame = { file: string; functions: Map<string, string>; tests: RattleFile['tests'] };
export function frameOf(text: string): Frame {
  const { attributes, ghosts, others, functions, tests } = parseRattle(text);
  const marks = others.filter(({ text: it }) => !it.startsWith('#[derive(')).map(({ text: it }) => it);
  return {
    tests,
    file: [...attributes, ...marks, ...ghosts].join('\n'),
    functions: new Map(functions.map((it) => [it.owner + it.name, [...it.attributes, it.header].join('\n')])),
  };
}

// ---- AnTT

export type Import = { line: number; path: string; names: { name: string; as: string }[]; as: string; isAll: boolean; isModule: boolean };
export type AnttFile = { clean: string; tokens: Token[]; statements: Token[][]; imports: Import[] };

const ANTT_MODIFIERS = new Set(['pub', 'abbrev', 'unfoldable', 'instance', 'private']);
const ANTT_HEADS = new Set(['from', 'use', 'mod', 'record', 'data', 'ruleset', 'unfolding', 'mutual', 'infix', 'infixl', 'infixr']);
/** Reserved words that start nothing in this subset. */
const ANTT_REFUSED = new Set(['axiom', 'postulate', 'package', 'module', 'open', 'elim', 'unfold', 'Type', 'coe', 'fcoe', 'tcoe', 'com', 'hcom', 'where', 'let', 'in']);

export function parseAntt(text: string): AnttFile {
  refuseHidden(text);
  const { tokens, hidden } = lexAntt(text);
  // A statement starts in the first column, unless a bracket is still open there.
  const statements: Token[][] = [];
  let depth = 0;
  for (const token of tokens) {
    const isAtStart = token.at === 0 || text[token.at - 1] === '\n';
    if (isAtStart && depth === 0 && !token.text.startsWith(']')) statements.push([]);
    if (!statements.length) throw new Refusal(token.at, 'text before the first declaration');
    statements.at(-1)!.push(token);
    if (token.kind === 'mark') depth += '({⦃'.includes(token.text) ? 1 : ')}⦄'.includes(token.text) ? -1 : 0;
  }
  const imports: Import[] = [];
  for (const statement of statements) {
    const [first] = statement;
    let at = 0;
    while (ANTT_MODIFIERS.has(statement[at]?.text)) at++;
    const head = statement[at];
    if (!head || head.kind !== 'word' || ANTT_REFUSED.has(head.text)) throw new Refusal(first.at, `unknown declaration: ${(head ?? first).text}`);
    if (head.text === 'from' || head.text === 'use') imports.push(importOf(text, statement.slice(at)));
    else if (!ANTT_HEADS.has(head.text) && !statement.some(({ text: it }) => it === '=' || it === ':')) throw new Refusal(first.at, `unknown declaration: ${head.text}`);
  }
  return { clean: blankSpans(text, hidden), tokens, statements, imports };
}

/** `from A.B use x, y as z`, `from A.B use *` or `use A.B as c`, with level arguments after the path. */
function importOf(text: string, [head, ...rest]: Token[]): Import {
  const line = lineAt(text, head.at);
  const words = rest.map(({ text: it }) => it);
  const refuse = (): never => { throw new Refusal(head.at, `unknown import: ${squash(words.join(' ')).slice(0, 80)}`); };
  let at = 0;
  let path = '';
  while (at < words.length && !['use', 'as', '{', '⦃', '('].includes(words[at])) path += words[at++];
  let depth = 0;
  while (at < words.length && (depth > 0 || '{⦃('.includes(words[at]))) { depth += '{⦃('.includes(words[at]) ? 1 : ')}⦄'.includes(words[at]) ? -1 : 0; at++; }
  if (!/^[^.\s][^\s]*[^.\s]$/.test(path)) refuse();
  if (head.text === 'use') {
    const as = words[at] === 'as' && words.length === at + 2 ? words[at + 1] : words.length === at ? path.split('.').at(-1)! : refuse();
    return { line, path, names: [], as, isAll: false, isModule: true };
  }
  if (words[at] !== 'use') refuse();
  const list = words.slice(at + 1);
  if (list.length === 1 && list[0] === '*') return { line, path, names: [], as: '', isAll: true, isModule: false };
  const names: Import['names'] = [];
  for (const it of list.join(' ').split(' , ')) {
    const [name, as, alias, ...more] = it.split(' ');
    if (!name || /^(?:[(){}.;]|\*$)/.test(name) || more.length || (as !== undefined && (as !== 'as' || !alias))) refuse();
    names.push({ name, as: alias ?? name });
  }
  return { line, path, names, as: '', isAll: false, isModule: false };
}

// ---- BUILD.bazel

export type Value = string | boolean | string[];
export type Target = { rule: string; line: number; values: Map<string, Value> };

/** `load` of the three rules and calls of them with literal values. No alias, no `**`, no other statement. */
export function parseBuild(text: string): Target[] {
  refuseHidden(text);
  const tokens = lexBuild(text);
  const targets: Target[] = [];
  const loaded = new Set<string>();
  let at = 0;
  const refuse = (message: string): never => { throw new Refusal(tokens[Math.min(at, tokens.length - 1)]?.at ?? 0, message); };
  const next = () => tokens[at++] ?? refuse('the file ends too early');
  const expect = (it: string) => { if (next().text !== it) { at--; refuse(`expected ${it}, found ${tokens[at].text}`); } };
  const string = () => { const it = next(); if (it.kind !== 'string') { at--; refuse(`expected a string, found ${it.text}`); } return it.text.slice(1, -1); };
  const comma = (closer: string) => { if (tokens[at]?.text === ',') at++; else if (tokens[at]?.text !== closer) refuse(`expected , or ${closer}`); };
  const value = (): Value => {
    const { kind, text: it } = tokens[at] ?? refuse('a value is missing');
    if (kind === 'string') return string();
    if (it === 'True' || it === 'False') { at++; return it === 'True'; }
    expect('[');
    const list: string[] = [];
    while (tokens[at]?.text !== ']') { list.push(string()); comma(']'); }
    at++;
    return list;
  };
  while (at < tokens.length) {
    const start = next();
    expect('(');
    if (start.text === 'load') {
      if (string() !== '@rattle//bazel:rules.bzl') refuse('load only from @rattle//bazel:rules.bzl');
      comma(')');
      while (tokens[at]?.text !== ')') {
        const name = string();
        if (!/^rattle_(library|binary|test)$/.test(name)) refuse(`load not allowed: ${name}`);
        loaded.add(name);
        comma(')');
      }
      at++;
      continue;
    }
    if (!loaded.has(start.text)) { at -= 2; refuse(`${start.text} is not a Rattle rule loaded here`); }
    const values = new Map<string, Value>();
    while (tokens[at]?.text !== ')') {
      const key = next();
      if (key.kind !== 'word' || values.has(key.text)) { at--; refuse(`wrong attribute: ${key.text}`); }
      expect('=');
      values.set(key.text, value());
      comma(')');
    }
    at++;
    targets.push({ rule: start.text, line: lineAt(text, start.at), values });
  }
  return targets;
}
