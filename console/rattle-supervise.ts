// What runner.ts and the nodes put in a request of the generated operations, and read back from a reply: texts as bytes or as
// UTF-16 units, host variables by name, the agent-run route of a model. It decides nothing. A value that does not fit throws,
// and no error here quotes it.
import { operations, type HostVar, type Limits, type Route } from '../rattle/rules/08-supervise/supervise_wire/ts/codec.ts';
import { reviewerRunner } from './models.ts';
import { noCache } from './rattle-http.ts';
import { callOp } from './rattle-transport.ts';

export { noCache };

/** A name, an id or a path. Half a surrogate pair has no UTF-8 form, and replacing it could make two names equal. */
export function text(value: string): Uint8Array {
  if (typeof value !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof value}`);
  if (/\p{Surrogate}/u.test(value)) throw new TypeError('Rattle: a text has half of a surrogate pair');
  return Buffer.from(value, 'utf8');
}
export const maybeText = (value: unknown): Uint8Array | null => (typeof value === 'string' ? text(value) : null);
/** Free text that a rule only searches, such as stderr cut in the middle of a character. */
export const prose = (value: string): Uint8Array => {
  if (typeof value !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof value}`);
  return Buffer.from(value, 'utf8');
};

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const textOf = (bytes: Uint8Array): string => utf8.decode(bytes);

export const units = (value: string): number[] => {
  if (typeof value !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof value}`);
  return Array.from({ length: value.length }, (_, at) => value.charCodeAt(at));
};
export function unitsOf(reply: readonly number[]): string {
  if (reply.some((unit) => !Number.isSafeInteger(unit) || unit < 0 || unit > 65535)) throw new TypeError('Rattle: a unit of the reply is over 65535');
  return Buffer.from(Uint16Array.from(reply).buffer).toString('utf16le');
}

const ROUTES = { claude: 'Claude', codex: 'Codex' } as const;
export function routeOf(model: string): Route {
  const runner = reviewerRunner(model);
  return runner === undefined ? 'Unrouted' : ROUTES[runner];
}

/** The times of a run and of its questions; only an evaluation of the catalogue has a longer run. */
export const limits = (isCatalogue = false): Limits => callOp(operations.limits, isCatalogue);

const setVars = (host: NodeJS.ProcessEnv) => Object.entries(host).filter((entry): entry is [string, string] => entry[1] !== undefined);
/** The host variables as the rules read them: never a value, only whether it is empty. */
export const hostVars = (host: NodeJS.ProcessEnv): HostVar[] => setVars(host).map(([name, value]) => ({ name: text(name), is_empty: value === '' }));
/** The variables of `host` that the rule kept, by their place in hostVars(host). */
export const keptVars = (host: NodeJS.ProcessEnv, kept: readonly boolean[]): Record<string, string> =>
  Object.fromEntries(setVars(host).filter((_, at) => kept[at]));
