// How the linter reads a source: comments, strings, and the functions of an .rt file with their contracts.
export type Kind = 'rt' | 'antt' | 'ts' | 'bzl';

const COMMENT: Record<Kind, RegExp> = { rt: /\/\/.*$/, ts: /\/\/.*$/, antt: /--.*$/, bzl: /#.*$/ };
export const code = (line: string, kind: Kind) => line.replace(COMMENT[kind], '');
export const kindOf = (path: string): Kind => (path.endsWith('.rt') ? 'rt' : path.endsWith('.antt') ? 'antt' : path.endsWith('.ts') ? 'ts' : 'bzl');
export const linesOf = (text: string) => text.split(/\r?\n/);

/** Where the block comment that starts here ends. As in Rattle's lexer they nest, and one that never closes is no comment, so
 * the code after its mark stays in sight. */
function blockEnd(text: string, start: number): number {
  let depth = 0;
  for (const { 0: mark, index } of text.slice(start).matchAll(/\/\*|\*\//g)) if (!(depth += mark === '/*' ? 1 : -1)) return start + index + 2;
  return start + 2;
}
/** Rattle source with its comments blanked, and what its strings say too, unless they are kept. Every offset stays. */
export function blank(text: string, keepStrings = false): string {
  const TOKEN = /\/\/[^\n]*|\/\*|\b[bc]?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^\n][^'\n]*|[^'\\\n])'/g;
  let out = '';
  let at = 0;
  for (let it = TOKEN.exec(text); it; it = TOKEN.exec(text)) {
    if (it[0] === '/*') TOKEN.lastIndex = blockEnd(text, it.index);
    const token = text.slice(it.index, TOKEN.lastIndex);
    out += text.slice(at, it.index) + (token.startsWith('/') ? token.replace(/[^\n]/g, ' ') : keepStrings ? token : token.replace(/[^\n"]/g, ' '));
    at = TOKEN.lastIndex;
  }
  return out + text.slice(at);
}

/** Without extra spaces and without the brackets around the whole text: `(result)` is still `result`. */
export function bare(text: string): string {
  const chars = [...text.trim().replace(/\s+/g, ' ')];
  let depth = 0;
  const close = chars[0] === '(' ? chars.findIndex((char) => (depth += char === '(' ? 1 : char === ')' ? -1 : 0) === 0) : -1;
  return close > 0 && close === chars.length - 1 ? bare(chars.slice(1, -1).join('')) : chars.join('');
}

export type Fn = { name: string; line: number; start: number; index: number; before: string; signature: string; ensures: string[]; body: string };
/** After a clause's `}` comes the body or one of the words that Rattle's parser starts a clause with. */
const GOES_ON = /^\s*(?:\{|(?:always|canceled|ensures|for|ghost|panics_only_if|requires|spec|total_if)\b)/;

/** Every function of a file. `before` is its attributes and visibility; `signature` goes on through all its clauses, to the body. */
export function functionsOf(text: string): Fn[] {
  const source = blank(text);
  const shown = blank(text, true);
  /** The first `{ ... }` from here that is in no other bracket, unless the item ends before it. */
  const block = (from: number): [number, number] | undefined => {
    let depth = 0;
    let open = -1;
    for (let at = from; at < source.length; at++) {
      const char = source[at];
      if (!depth && (char === ';' || char === '}')) return undefined;
      if (!depth && char === '{') open = at;
      if ('([{'.includes(char)) depth++;
      else if (')]}'.includes(char) && --depth === 0 && open >= 0) return [open, at + 1];
    }
    return undefined;
  };
  return [...source.matchAll(/\bfn\s+(\w+)/g)].map(({ 1: name, index }) => {
    const start = Math.max(...[';', '{', '}'].map((char) => source.lastIndexOf(char, index))) + 1;
    const ensures: string[] = [];
    let from = index;
    let body = block(from);
    while (body && GOES_ON.test(source.slice(body[1]))) {
      if (/\bensures\b[^{}()]*$/.test(source.slice(from, body[0]))) ensures.push(shown.slice(body[0] + 1, body[1] - 1));
      from = body[1];
      body = block(from);
    }
    const end = body?.[0] ?? (source.indexOf(';', from) + 1 || source.length);
    return {
      name, start, index, ensures, line: source.slice(0, index).split('\n').length,
      before: bare(shown.slice(start, index)),
      // As written, comments too: what is a comment to Rust may not be one inside a clause.
      signature: linesOf(text.slice(index, end)).map((it) => it.trim()).join('\n').trim(),
      body: body ? shown.slice(...body) : '',
    };
  });
}
export const isTest = (it: Fn) => /#\[\s*test\s*\]/.test(it.before);
export const countTests = (text: string) => functionsOf(text).filter(isTest).length;
