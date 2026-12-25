import { icon as lucide } from './icons.ts';

export class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
export type Part = Html | string | number | false | null | undefined | Part[];

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const flatten = (part: Part): string =>
  part instanceof Html ? part.text
  : Array.isArray(part) ? part.map(flatten).join('')
  : part === false || part == null ? ''
  : escape(String(part));
export const html = (strings: TemplateStringsArray, ...parts: Part[]) =>
  new Html(strings.reduce((out, text, index) => out + flatten(parts[index - 1]) + text));
export const glyph = (name: string) => new Html(lucide(name));
