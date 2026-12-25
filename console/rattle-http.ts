// What the HTTP boundary asks Rattle: rattle/rules/05-http. Each function copies the fields of a request into the record its
// rule reads and copies the answer back. Nothing here decides, and a call that throws has no other answer.
import {
  operations, type AfterAccess, type BodyKind, type Crossing, type Flaw, type LanRoute, type LocalAnswer, type Page, type PagePlan,
  type PublicAnswer, type RangeAnswer, type RedeemAnswer, type RunFact,
} from '../rattle/rules/05-http/http_wire/ts/codec.ts';
import { callOp } from './rattle-transport.ts';

export type { Flaw } from '../rattle/rules/05-http/http_wire/ts/codec.ts';

export const noCache = <T extends { readonly cacheable: boolean }>(op: T): T => ({ ...op, cacheable: false });

const OPS = {
  same_origin: noCache(operations.same_origin),
  guard: noCache(operations.guard),
  local_gate: noCache(operations.local_gate),
  lan_gate: noCache(operations.lan_gate),
  local_access: noCache(operations.local_access),
  byte_range: noCache(operations.byte_range),
  form_head: noCache(operations.form_head),
  is_report: noCache(operations.is_report),
  page_kind: noCache(operations.page_kind),
  page_plan: noCache(operations.page_plan),
  spec_name: noCache(operations.spec_name),
};

/** A text as UTF-8. Anything else throws. */
export const bytes = (text: string): Uint8Array => {
  if (typeof text !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof text}`);
  return Buffer.from(text, 'utf8');
};
export const maybe = (text: string | null | undefined) => (text === undefined || text === null ? null : bytes(text));
export const whole = (value: number): bigint => {
  if (!Number.isSafeInteger(value)) throw new TypeError('Rattle: expected a whole number');
  return BigInt(value);
};
const textOf = (value: Uint8Array) => Buffer.from(value).toString('utf8');

/** What the rules read of a request, from Node or from Effect. */
interface Sent {
  readonly url?: string;
  readonly method?: string;
  readonly headers: { readonly [name: string]: string | string[] | undefined };
}
const header = ({ headers }: Sent, name: string) => {
  const value = headers[name];
  if (Array.isArray(value)) throw new TypeError(`Rattle: ${name} was sent more than once`);
  return maybe(value);
};
const target = (request: Sent) => ({ url: bytes(request.url ?? ''), method: bytes(request.method ?? '') });

export const refusalStatus = (flaw: Flaw): number => callOp(operations.refusal_status, flaw);

// ---- Who sends the request

export const isSameOrigin = (request: Sent, expected: string, isRequired: boolean): boolean =>
  callOp(OPS.same_origin, { origin: header(request, 'origin'), expected: bytes(expected), is_required: isRequired });
export const askGuard = (request: Sent, host: string): Flaw | null => callOp(OPS.guard, {
  host: header(request, 'host'), expected: bytes(host), origin: header(request, 'origin'), method: target(request).method,
});

// ---- The gateway

export const askLocalGate = (request: Sent): Flaw | null =>
  callOp(OPS.local_gate, { host: header(request, 'host'), origin: header(request, 'origin'), ...target(request) });
export const askLanGate = (request: Sent, consoleHost: string, reportHost: string): LanRoute => callOp(OPS.lan_gate, {
  proto: header(request, 'x-forwarded-proto'), host: header(request, 'host'), origin: header(request, 'origin'), ...target(request),
  console_host: bytes(consoleHost), report_host: bytes(reportHost),
});
export const askAfterAccess = (isAllowed: boolean, isAnswered: boolean): AfterAccess =>
  callOp(operations.after_access, { is_allowed: isAllowed, is_answered: isAnswered });
export const askCrossing = (request: Sent, isReport: boolean): Crossing => callOp(operations.crossing, {
  is_report: isReport, ...target(request), range: header(request, 'range'), content_length: header(request, 'content-length'),
});
export const isPassedBack = (name: string): boolean => callOp(operations.is_passed_back, bytes(name));
/** The redirect as the browser gets it, or undefined for one that is refused. */
export const askLocation = (location: string, reportOrigin: string, reportHost: string): string | undefined => {
  const answer = callOp(operations.public_location, {
    location: bytes(location), report_origin: bytes(reportOrigin), report_host: bytes(reportHost),
  });
  return answer === null ? undefined : textOf(answer);
};

// ---- Links and sessions. A moment of expiry is undefined for a credential that is not stored.

const KINDS = { session: 'Session', code: 'Code' } as const;
export type Kind = keyof typeof KINDS;
const moment = (value: number | undefined) => (value === undefined ? null : whole(value));

export const askLocalAccess = (request: Sent): LocalAnswer =>
  callOp(OPS.local_access, { origin: header(request, 'origin'), ...target(request) });
export const sessionToken = (request: Sent): string | undefined => {
  const token = callOp(operations.session_token, header(request, 'cookie') ?? bytes(''));
  return token === null ? undefined : textOf(token);
};
export const askAuthorize = (request: Sent, session: number | undefined, now: number): PublicAnswer =>
  callOp(operations.authorize, { ...target(request), session: moment(session), now: whole(now) });
export const askRedeem = (it: { code?: string; session?: number; liveUntil?: number; now: number }): RedeemAnswer =>
  callOp(operations.redeem, { code: maybe(it.code), session: moment(it.session), live_until: moment(it.liveUntil), now: whole(it.now) });
/** When a new credential expires and which of the held ones stay, oldest first. undefined: none may be made. */
export const askIssue = (kind: Kind, now: number, held: readonly { kind: Kind; expires: number }[]) => {
  const answer = callOp(operations.issue, {
    kind: KINDS[kind], now: whole(now), held: held.map((it) => ({ kind: KINDS[it.kind], expires: whole(it.expires) })),
  });
  return answer === null ? undefined : { expires: Number(answer.expires), kept: answer.kept };
};

// ---- Forms, reports, files and pages of the console

export const bodyLimit = (kind: BodyKind): number => callOp(operations.body_limit, kind);
export const linkExpiry = (now: number): number => {
  const answer = callOp(operations.link_expiry, whole(now));
  if (answer === null) throw new Error('Rattle: a report link cannot be made at this moment');
  return Number(answer);
};
/** expires is NaN, or any other number, as the address wrote it. */
export const isValidLink = (expires: number, now: number, isSigned: boolean): boolean => callOp(operations.valid_link, {
  expires: Number.isSafeInteger(expires) ? BigInt(expires) : null, now: whole(now), is_signed: isSigned,
});
export const askRange = (request: Sent, size: number): RangeAnswer =>
  callOp(OPS.byte_range, { header: header(request, 'range'), size: whole(size) });
export const askFormHead = (request: Sent): Flaw | null =>
  callOp(OPS.form_head, { content_type: header(request, 'content-type'), content_length: header(request, 'content-length') });
export const askFormBody = (isRead: boolean, tokens: number, isTokenRight: boolean): Flaw | null =>
  callOp(operations.form_body, { is_read: isRead, tokens, is_token_right: isTokenRight });
export const takesAdapterToken = (request: Sent, isRerun: boolean): boolean =>
  callOp(operations.takes_adapter_token, { client: header(request, 'x-midscene-client'), is_rerun: isRerun });
/** rest is the path from the root, as relative() writes it. */
export const isReport = (path: string | undefined, rootName: string, rest: string): boolean =>
  callOp(OPS.is_report, { path: maybe(path), root_name: bytes(rootName), rest: bytes(rest) });
export const pageKind = (path: string): Page => callOp(OPS.page_kind, bytes(path));
export const askPage = (it: { page: Page; isCaseNamed: boolean; hasRuns: boolean; isInCatalog: boolean; run: RunFact; archive?: string }): PagePlan =>
  callOp(OPS.page_plan, {
    page: it.page, is_case_named: it.isCaseNamed, has_runs: it.hasRuns, is_in_catalog: it.isInCatalog, run: it.run, archive: maybe(it.archive),
  });
export const specName = (path: string): string => textOf(callOp(OPS.spec_name, bytes(path)));
