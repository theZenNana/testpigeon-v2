// What the console asks rattle/rules/06-redact: which parts of a text may be shown, and what a reviewer answered. A text goes
// as its UTF-16 units, so nothing is lost on the way. No answer is kept here, and none by the transport: the text is not masked yet.
import { operations } from '../rattle/rules/06-redact/redact_wire/ts/codec.ts';
import { callOp } from './rattle-transport.ts';

type Units = readonly number[];
const LAST_UNIT = 0xffff;
/** How many units String.fromCharCode takes at once; far more arguments would overflow the stack. */
const CHUNK = 8192;

const unitsOf = (text: string): Units => {
  if (typeof text !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof text}`);
  return Array.from({ length: text.length }, (_, at) => text.charCodeAt(at));
};
function textOf(units: Units): string {
  let text = '';
  for (let at = 0; at < units.length; at += CHUNK) {
    const chunk = units.slice(at, at + CHUNK);
    if (chunk.some((unit) => unit > LAST_UNIT)) throw new RangeError('Rattle: a unit in the reply is over 65535');
    text += String.fromCharCode(...chunk);
  }
  return text;
}

/** Safe to show and store, and short. */
export const askRedact = (text: string): string => textOf(callOp(operations.redact, unitsOf(text)));
/** Safe to show, whole. */
export const askRedactFull = (text: string): string => textOf(callOp(operations.redact_full, unitsOf(text)));
/** Without the paths under a home directory. */
export const askShortPaths = (text: string): string => textOf(callOp(operations.short_paths, unitsOf(text)));
/** Safe to give to a reviewer: also without links and e-mail addresses. */
export const askCleanEvidence = (text: string): string => textOf(callOp(operations.clean_evidence, unitsOf(text)));
/** Whether the labels of a screen hold a secret, so that its image is never saved. */
export const askShowsSecret = (text: string): boolean => callOp(operations.shows_secret, unitsOf(text));
/** The JSON in a reviewer's answer. */
export const askOpinionText = (text: string): string => textOf(callOp(operations.opinion_text, unitsOf(text)));

const OPINIONS = { Confirmed: 'confirmed', Disputed: 'disputed', Unclear: 'unclear' } as const;
export type Opinion = { status: (typeof OPINIONS)[keyof typeof OPINIONS]; body: string };
/** The opinion, or which of its fields is refused. A field that is no text is undefined. */
export function askOpinion(status: string | undefined, body: string | undefined): Opinion | 'BadStatus' | 'BadBody' {
  const reading = callOp(operations.read_opinion, {
    status: status === undefined ? null : unitsOf(status), body: body === undefined ? null : unitsOf(body),
  });
  if (reading.tag !== 'Accepted') return reading.tag;
  return { status: OPINIONS[reading.value.status], body: textOf(reading.value.body) };
}
