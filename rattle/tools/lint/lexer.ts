// The lexers of the judge. They follow compiler/syntax/src/scan.rt and antt_text.rt of Rattle: comments nest, strings are read
// before comments, and the braces of a clause hold AnTT, where `//` is no comment and `'` is a letter.
// They refuse what they cannot read. A lexer that guesses is one that a decoy can lead astray.

export type Kind = 'word' | 'number' | 'string' | 'char' | 'lifetime' | 'mark' | 'end';
export type Token = { kind: Kind; text: string; at: number; end: number };
export type Span = readonly [at: number, end: number];

export const lineAt = (text: string, at: number) => text.slice(0, at).split('\n').length;
export const linesOf = (text: string) => text.split(/\r?\n/);
export const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Source outside the closed subset. The judge reports it, it never skips it. */
export class Refusal extends Error {
  readonly at: number;
  readonly rule: string;
  constructor(at: number, message: string, rule = 'L00') {
    super(message);
    this.at = at;
    this.rule = rule;
  }
}

/** The text with these spans as spaces. Every offset and line stays. */
export function blankSpans(text: string, spans: readonly Span[]): string {
  let out = '';
  let done = 0;
  for (const [at, end] of spans) {
    out += text.slice(done, at) + text.slice(at, end).replace(/[^\n]/g, ' ');
    done = end;
  }
  return out + text.slice(done);
}

const match = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
};

/** Characters that an editor or a review page does not show, or shows in another order. */
const HIDDEN = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u00a0\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
export function refuseHidden(text: string) {
  const at = text.search(HIDDEN);
  if (at >= 0) throw new Refusal(at, `invisible character U+${text.charCodeAt(at).toString(16).padStart(4, '0')}`);
}

/** Where the block comment that starts here ends. */
function blockEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let at = start; at < text.length;) {
    if (text.startsWith(open, at)) { depth++; at += 2; }
    else if (text.startsWith(close, at)) { at += 2; if (--depth === 0) return at; }
    else at++;
  }
  throw new Refusal(start, `comment ${open} never closes`);
}

// ---- Rattle

const RT_SPACE = /[ \t\n\f\r]+/y;
const RT_LINE = /\/\/[^\n]*/y;
const RT_RAW = /[bc]?r#*"/y;
const RT_STRING = /[bc]?"(?:\\[\s\S]|[^"\\])*"/y;
const RT_CHAR = /b?'(?:\\[\s\S](?:\\[\s\S]|[^'\\])*|[^'\\\n])'/uy;
const RT_LIFETIME = /'[A-Za-z_][A-Za-z0-9_]*/y;
const RT_NUMBER = /[0-9][0-9_]*(?:\.(?![.\w])|(?:\.[0-9][0-9_]*)?(?:[eE][+-])?\w*)/y;
const RT_WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
const RT_MARK = /<<=|>>=|\.\.=|<<|>>|<=|>=|==|!=|&&|\|\||::|->|=>|\.\.|[-+*/%&|^]=|[-+*/%&|^<>=!()[\]{},:;.?#@]/y;

/** The first token at or after `at`. The comments and strings it passes or reads are added to `hidden`. */
export function rattleToken(text: string, at: number, hidden: Span[]): Token {
  for (;;) {
    const space = match(RT_SPACE, text, at) ?? match(RT_LINE, text, at);
    const end = space ? at + space.length : text.startsWith('/*', at) ? blockEnd(text, at, '/*', '*/') : at;
    if (end === at) break;
    if (text[at] === '/') hidden.push([at, end]);
    at = end;
  }
  if (at >= text.length) return { kind: 'end', text: '', at, end: at };
  const token = (kind: Kind, found: string): Token => ({ kind, text: found, at, end: at + found.length });
  const raw = match(RT_RAW, text, at);
  if (raw) {
    const close = `"${'#'.repeat(raw.split('#').length - 1)}`;
    const end = text.indexOf(close, at + raw.length);
    if (end < 0) throw new Refusal(at, 'raw string never closes');
    hidden.push([at, end + close.length]);
    return token('string', text.slice(at, end + close.length));
  }
  for (const [kind, pattern] of [['string', RT_STRING], ['char', RT_CHAR]] as const) {
    const found = match(pattern, text, at);
    if (found) {
      hidden.push([at, at + found.length]);
      return token(kind, found);
    }
  }
  if (/[bc]?"/y.test(text.slice(at, at + 2))) throw new Refusal(at, 'string never closes');
  if (text.startsWith('r#', at)) throw new Refusal(at, 'raw name r#');
  for (const [kind, pattern] of [['lifetime', RT_LIFETIME], ['number', RT_NUMBER], ['word', RT_WORD], ['mark', RT_MARK]] as const) {
    const found = match(pattern, text, at);
    if (found) return token(kind, found);
  }
  throw new Refusal(at, `unknown character ${JSON.stringify(String.fromCodePoint(text.codePointAt(at)!))}`);
}

// ---- AnTT

const ANTT_SPACE = /[ \n]+/y;
const ANTT_LINE = /--[^\n]*/y;
const ANTT_STRING = /"(?:\\[^\n]|[^"\\\n])*"/y;
const ANTT_BYTE = /b'(?:[ -&(-[\]-~]|\\[\\"'nrt0])'(?=[ \n(){}.;,@"«»⦃⦄]|$)/y;
const ANTT_ESCAPED = /«[^»\n]*»/y;
const ANTT_MARK = /[(){}.;,@⦃⦄]/y;
const ANTT_WORD = /[^ \n\t\r\f(){}.;,@"«»⦃⦄]+/y;
const CLOSES: Record<string, string> = { '(': ')', '{': '}', '⦃': '⦄' };

export type Antt = { tokens: Token[]; end: number; hidden: Span[]; comments: Span[] };

/** All of an AnTT text, or, from an opening brace, up to the one that closes it. */
export function lexAntt(text: string, start = 0, isGroup = false): Antt {
  const tokens: Token[] = [];
  const hidden: Span[] = [];
  const comments: Span[] = [];
  const open: Token[] = [];
  let at = start;
  while (at < text.length) {
    const line = match(ANTT_LINE, text, at);
    const comment = line ? at + line.length : text.startsWith('{-', at) ? blockEnd(text, at, '{-', '-}') : 0;
    if (comment) {
      hidden.push([at, comment]);
      comments.push([at, comment]);
      at = comment;
      continue;
    }
    const space = match(ANTT_SPACE, text, at);
    if (space) { at += space.length; continue; }
    const quoted = match(ANTT_STRING, text, at) ?? match(ANTT_BYTE, text, at);
    const found = quoted ?? match(ANTT_ESCAPED, text, at) ?? match(ANTT_MARK, text, at) ?? match(ANTT_WORD, text, at);
    if (!found) throw new Refusal(at, text[at] === '"' ? 'string never closes' : `unknown character ${JSON.stringify(text[at])}`);
    const token: Token = { kind: quoted ? 'string' : /^[(){}.;,@⦃⦄]$/.test(found) ? 'mark' : 'word', text: found, at, end: at + found.length };
    if (quoted) hidden.push([at, token.end]);
    tokens.push(token);
    at = token.end;
    if (token.kind !== 'mark') continue;
    if (CLOSES[found]) open.push(token);
    else if (')}⦄'.includes(found)) {
      const opener = open.pop();
      if (!opener || CLOSES[opener.text] !== found) throw new Refusal(token.at, `${found} without its pair`);
      if (isGroup && !open.length) return { tokens, end: at, hidden, comments };
    }
  }
  if (open.length) throw new Refusal(open.at(-1)!.at, `${open.at(-1)!.text} never closes`);
  return { tokens, end: at, hidden, comments };
}

// ---- Starlark, only what a BUILD.bazel of a crate needs

const BZL = /[ \n]+|#[^\n]*|"(?:\\.|[^"\\\n])*"(?!")|\*\*|[A-Za-z_]\w*|[0-9]+|[()[\],=:.+*{}]/y;
export function lexBuild(text: string): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < text.length;) {
    const found = match(BZL, text, at);
    if (!found) throw new Refusal(at, `unknown character ${JSON.stringify(text[at])}`);
    if (!/^[ \n#]/.test(found)) {
      const kind = found[0] === '"' ? 'string' : /^\w/.test(found) ? 'word' : 'mark';
      tokens.push({ kind, text: found, at, end: at + found.length });
    }
    at += found.length;
  }
  return tokens;
}

// ---- TypeScript and shell: only their comments. These files are not parsed, so nothing here refuses.

const TS = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//g;
/** What may come before a regular expression and not before a division. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%~^<>]|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield))\s*$/;
export function withoutTsComments(text: string): string {
  const spans: Span[] = [];
  TS.lastIndex = 0;
  for (let it = TS.exec(text); it; it = TS.exec(text)) {
    if (/^\/[/*]/.test(it[0])) spans.push([it.index, TS.lastIndex]);
    else if (it[0][0] === '/' && !BEFORE_REGEX.test(blankSpans(text.slice(Math.max(0, it.index - 80), it.index), []))) TS.lastIndex = it.index + 1;
  }
  return blankSpans(text, spans);
}

export function withoutShellComments(text: string): string {
  return text.split('\n').map((line) => {
    for (const { index } of line.matchAll(/(?<![^\s;(])#/g)) {
      const before = line.slice(0, index).replace(/\\./g, '');
      if ((before.match(/"/g)?.length ?? 0) % 2 === 0 && (before.match(/'/g)?.length ?? 0) % 2 === 0) return line.slice(0, index);
    }
    return line;
  }).join('\n');
}
