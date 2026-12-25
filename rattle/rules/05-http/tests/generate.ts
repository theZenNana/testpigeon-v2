// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit 4da28f8. The vectors are the
// reference and never follow the new code. Each one plays a request on the old gateways, access gate or console, and reads
// the answer. To repeat it, extract that commit, link node_modules, copy the installed binary, then put `export` before
// `sameOrigin` and `publicLocation` in console/lan.ts, before `SESSION_COOKIE` in console/access.ts and before `validLink`
// and `page` in console/http.ts, and add to the last one the name that `exportPlaywright` gives a file:
//   export const specName = (path: string) => basename(path).replace(/\.ya?ml$/, '').replace(/[^\w.-]/g, '_') + '.spec.ts';
// Then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/05-http/tests/generate.ts <extracted dir> > vectors.jsonl
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';

type Text = string | null;
type Sent = { host: string; path: string; headers: Record<string, string> };

// The gateway reaches the console through this. It keeps what was sent and gives the answer that a vector asks for.
let sent: Sent | undefined;
let answers: Record<string, string> | 'none' | undefined;
http.request = ((options: Sent, answered: (answer: unknown) => void) => {
  sent = options;
  const upstream = new Writable({ write: (_chunk, _encoding, done) => done() });
  if (answers === 'none') setImmediate(() => upstream.emit('error', new Error('refused')));
  else if (answers) answered(Object.assign(Readable.from([]), { statusCode: 200, headers: answers }));
  return upstream;
}) as never;
syncBuiltinESMExports();

const old = process.argv[2];
const load = (file: string) => import(join(old, 'console', file + '.ts'));
const [access, lan, site, pages, store, automation] = await Promise.all(['access', 'lan', 'site', 'http', 'store', 'automation-api'].map(load));

const temp = mkdtempSync(join(tmpdir(), 'http-vectors-'));
const written = new Set<string>();
const write = (rule: string, input: unknown, expected: unknown) => {
  const line = JSON.stringify({ rule, input, expected });
  if (!written.has(line)) console.log(line);
  written.add(line);
};

// ---- The refusal behind each answer. Its status is collected here and becomes the vectors of `refusal_status`.
const statuses = new Map<string, number>();
const refused = (flaw: string, status: number) => {
  assert.equal(statuses.get(flaw) ?? status, status, flaw);
  statuses.set(flaw, status);
  return flaw;
};
const WORDS: [start: string, flaw: string][] = [
  ['Refuzat: Host sau Origin străin', 'Foreign'], ['Refuzat: Host străin', 'ForeignHost'], ['Refuzat: Origin străin', 'ForeignOrigin'], ['Refuzat: redirect străin', 'ForeignRedirect'],
  ['Refuzat', 'NoAnswer'], ['Cale refuzată', 'BadPath'], ['Inexistent', 'UnknownPath'], ['Pagină inexistentă', 'UnknownPath'], ['Metodă', 'BadMethod'], ['Neautorizat', 'NoSession'],
  ['Linkul a expirat sau', 'SpentCode'], ['Linkul a expirat.', 'ExpiredLink'], ['Cerere prea mare', 'TooLarge'], ['Limita de sesiuni', 'NoRoom'], ['Consola nu răspunde', 'NoConsole'],
  ['Accesul nu se poate verifica', 'NoAccess'], ['Nu am putut salva', 'NotSaved'], ['Raport inexistent', 'NoReport'],
];
const flawOf = (status: number, body: string) => {
  const flaw = WORDS.find(([start]) => body.startsWith(start))?.[1];
  assert(flaw, `${status} ${body.slice(0, 80)}`);
  return refused(flaw, status);
};

// ---- A request and an answer of node:http, without a network
type Ask = { method: string; url: string; body?: string; host?: Text; origin?: Text; proto?: Text; cookie?: Text; range?: Text; length?: Text };
const requestOf = ({ method, url, body, host, origin, proto, cookie, range, length }: Ask) => Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
  method, url,
  headers: Object.fromEntries(Object.entries({ host, origin, 'x-forwarded-proto': proto, cookie, range, 'content-length': length }).filter(([, value]) => value != null)) as Record<string, string>,
});
class Answer extends Writable {
  status = 0;
  headers: Record<string, string> = {};
  headersSent = false;
  body = '';
  writeHead(status: number, headers: Record<string, string>) { Object.assign(this, { status, headers, headersSent: true }); }
  override _write(chunk: Buffer, _encoding: string, done: () => void) { this.body += chunk; done(); }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 2));

// ---- The gateways
const LOCAL = '127.0.0.1:7418';
const [CONSOLE, REPORT]: string[] = [site.site.consoleHost, site.site.reportHost];
const PORT = 7417;
const ORIGINS = [null, '', 'null', 'https://evil.example', `http://${LOCAL}`, `https://${LOCAL}`, `http://${LOCAL}/`, 'http://localhost:7418', 'HTTP://127.0.0.1:7418'];

for (const expected of [`http://${LOCAL}`, `https://${CONSOLE}`]) for (const required of [false, true]) for (const origin of [null, 'null', expected, expected + '/', expected.toUpperCase(), expected.slice(0, -1)]) {
  write('same_origin', { origin, expected, is_required: required }, lan.sameOrigin({ headers: origin === null ? {} : { origin } }, expected, required));
}

const local = (ask: { host: Text; origin: Text; url: string; method: string }) => {
  let passed = false;
  const res = new Answer();
  lan.localGateway({ local: () => { passed = true; } })(requestOf(ask), res);
  write('local_gate', ask, passed ? null : flawOf(res.status, res.body));
};
const HOME = { host: LOCAL, origin: null, url: '/connect', method: 'GET' };
for (const host of [null, '', LOCAL, 'localhost:7418', '127.0.0.1', '127.0.0.1:7417', LOCAL + '.', CONSOLE]) local({ ...HOME, host });
for (const origin of ORIGINS) local({ ...HOME, origin, method: 'POST' });
for (const url of ['/', '', '/connect?', '/connect?revoke=all', '/connect/', '/connected', '/Connect', '//connect', '/connect#x', '/connec', '/runs?/connect', 'http://127.0.0.1:7418/connect']) local({ ...HOME, url });
for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS', 'get', '']) local({ ...HOME, method });
local({ host: 'evil.example', origin: 'https://evil.example', url: '/x', method: 'PUT' });
local({ ...HOME, url: '/x', method: 'PUT' });

type Public = { proto: Text; host: Text; origin: Text; url: string; method: string };
const gate = async (ask: Public) => {
  sent = undefined;
  answers = undefined;
  const res = new Answer();
  lan.lanGateway({ authorize: async () => true }, PORT)(requestOf(ask), res);
  await settle();
  const route = sent as Sent | undefined;
  write('lan_gate', { ...ask, console_host: CONSOLE, report_host: REPORT }, route ? { tag: route.host === '127.0.0.2' ? 'Report' : 'Console' } : { tag: 'Refused', value: flawOf(res.status, res.body) });
};
const PAGE: Public = { proto: 'https', host: CONSOLE, origin: null, url: '/runs', method: 'GET' };
const LINK: Public = { ...PAGE, host: REPORT, url: '/report/r1?expires=1&sig=ab' };
for (const base of [PAGE, LINK]) {
  for (const proto of [null, 'http', 'HTTPS']) await gate({ ...base, proto });
  for (const host of [null, 'evil.example', base.host + ':443', 'x.' + base.host]) await gate({ ...base, host });
  for (const method of ['GET', 'POST']) for (const origin of [null, 'null', `https://${CONSOLE}`, `https://${REPORT}`, `http://${base.host}`]) await gate({ ...base, method, origin });
  for (const method of ['HEAD', 'PUT', 'post']) await gate({ ...base, method });
}
for (const url of ['', 'runs', '//evil.example', '/\\evil.example', '/a//b', '/a?next=//evil.example', '/a?b=\\', '/', `https://${CONSOLE}/runs`]) await gate({ ...PAGE, url });
for (const url of ['/', '/report', '/report/', '/report/r1', '/report/r1?', '/report/r1/', '/report/?expires=1', '/reports/r1', '/runs/r1/report', '/report/r%2F1?x=/a/b']) await gate({ ...LINK, url });
await gate({ proto: null, host: REPORT, origin: 'https://evil.example', url: '//', method: 'PUT' });
await gate({ ...LINK, origin: 'https://evil.example', url: '//', method: 'PUT' });
await gate({ ...LINK, origin: 'https://evil.example', url: '/x', method: 'PUT' });
await gate({ ...LINK, url: '/x', method: 'PUT' });

for (const is_allowed of [false, true]) for (const is_answered of [false, true]) {
  sent = undefined;
  const res = new Answer();
  lan.lanGateway({ authorize: async () => { if (is_answered) res.writeHead(204, {}); return is_allowed; } }, PORT)(requestOf(PAGE), res);
  await settle();
  const after = sent ? 'Forward' : is_answered ? 'Leave' : 'Refuse';
  if (after === 'Refuse') flawOf(res.status, res.body);
  write('after_access', { is_allowed, is_answered }, after);
}

const cross = async (is_report: boolean, url: string, method: string, range: Text, content_length: Text) => {
  sent = undefined;
  answers = undefined;
  lan.forward(requestOf({ url, method, range, length: content_length }), new Answer(), is_report ? '127.0.0.2' : '127.0.0.1', PORT);
  const { headers } = sent as unknown as Sent;
  write('crossing', { is_report, url, method, range, content_length }, { has_range: 'range' in headers, is_post: 'origin' in headers, has_length: 'content-length' in headers });
};
const VIDEO = '/runs/r1/videos/a.webm';
for (const url of [VIDEO, VIDEO + '?', VIDEO + '?x=/y', VIDEO + '/', '/runs/r1/videos/', '/runs/r1/videos', '/runs//videos/a', '/runs/r1/x/videos/a', '/runs/r1/screenshots/a.png', '/run/r1/videos/a', '/runs/r1?/videos/a', '/x/runs/r1/videos/a', '/runs']) await cross(false, url, 'GET', 'bytes=0-1', null);
for (const range of [null, '', 'x']) await cross(false, VIDEO, 'GET', range, '12');
for (const method of ['POST', 'HEAD', 'get']) await cross(false, VIDEO, method, 'bytes=0-1', '12');
for (const length of [null, '', '0', '007', '12', '-1', '+1', '1.5', '1e3', ' 1', '1,2', '18446744073709551616']) await cross(false, '/runs', 'POST', null, length);
await cross(true, VIDEO, 'GET', 'bytes=0-1', null);
await cross(true, '/report/r1', 'POST', 'bytes=0-1', '1');

for (const name of [...lan.RESPONSE_HEADERS as string[], 'set-cookie', 'location', 'cache-control', 'server', 'content-typ', 'content-type2', 'Content-Type', 'content-disposition', 'access-control-allow-origin', '']) {
  answers = { [name]: 'v' };
  const res = new Answer();
  lan.forward(requestOf(PAGE), res, '127.0.0.1', PORT);
  write('is_passed_back', name, res.headers[name] === 'v');
}
for (const answer of [{ location: 'https://evil.example/' }, 'none' as const]) {
  answers = answer;
  const res = new Answer();
  lan.forward(requestOf(PAGE), res, '127.0.0.1', PORT);
  await settle();
  flawOf(res.status, res.body);
}

const SIGNED = '/report/r1?expires=1&sig=ab';
for (const location of ['/', '/runs', '/runs?a=http://x', '//evil.example', '/\\evil.example', '/a\\b', '/a//b', '/a#b', '', 'runs', 'https://evil.example/', ...[SIGNED, '/report/r1?', '/report/r1', '/report/?a', '/report/r/1?a', '/report/r1?a#b', '/report/r1#b?a', '/report/r1?a\\b', '/report/r\\1?a', '/report/r1?a?b/c', '/reports/r1?a', '//report/r1?a', '', '/'].map((path) => `http://127.0.0.2:${PORT}${path}`),
  `http://127.0.0.1:${PORT}${SIGNED}`, `http://127.0.0.2:74170${SIGNED}`, `http://127.0.0.2${SIGNED}`, `https://127.0.0.2:${PORT}${SIGNED}`, `HTTP://127.0.0.2:${PORT}${SIGNED}`, ` http://127.0.0.2:${PORT}${SIGNED}`, `http://127a0.0.2:${PORT}${SIGNED}`]) {
  write('public_location', { location, report_origin: `http://127.0.0.2:${PORT}`, report_host: REPORT }, lan.publicLocation(location, PORT) ?? null);
}

// ---- The access gate, on a store of its own for each vector
type Held = { kind: 'Session' | 'Code'; expires: number; token?: string };
const T = 1_800_000_000_000;
const [CODE, SESSION] = ['c'.repeat(64), '5'.repeat(64)];
const PUBLIC = `https://${CONSOLE}`;
let dirs = 0;
async function atGate<T>(held: Held[], now: number, work: (gate: ReturnType<typeof access.createAccess>, db: DatabaseSync) => Promise<T>) {
  const dir = join(temp, 'access' + dirs++);
  mkdirSync(dir);
  const gate = access.createAccess(dir, () => now);
  const db = new DatabaseSync(join(dir, 'access.sqlite'));
  try {
    db.exec('begin');
    held.forEach(({ kind, expires, token }, at) => db.prepare('insert into credentials (hash, kind, expires) values (?, ?, ?)').run(token === undefined ? `held${at}` : createHash('sha256').update(token).digest('hex'), kind.toLowerCase(), expires));
    db.exec('commit');
    return await work(gate, db);
  } finally {
    db.close();
    gate.close();
  }
}
const enter = async (gate: { authorize: (req: unknown, res: Answer) => Promise<boolean> }, ask: Ask) => {
  const res = new Answer();
  const passed = await gate.authorize(requestOf(ask), res);
  await settle();
  return { passed, res };
};
const cookieOf = (token: string) => `__Host-msqa=${token}`;

const connect = (ask: { origin: Text; url: string; method: string }) => atGate([], T, async (gate) => {
  const res = new Answer();
  gate.local(requestOf(ask), res);
  const isPage = res.headers['content-type']?.startsWith('text/html');
  // The refusal says only `Origin` here, and it is the one of this computer.
  write('local_access', ask, isPage ? { tag: 'Page' } : res.status === 204 ? { tag: 'Revoke' } : res.status === 200 ? { tag: 'Issue' }
    : { tag: 'Refused', value: res.status === 403 ? refused('Foreign', 403) : flawOf(res.status, res.body) });
});
for (const origin of ORIGINS) await connect({ origin, url: '/connect', method: 'POST' });
for (const origin of [null, `http://${LOCAL}`]) for (const url of ['/connect?revoke=all', '/connect?revoke=all&x', '/connect?', '/connect/']) for (const method of ['GET', 'POST']) await connect({ origin, url, method });
for (const method of ['PUT', 'HEAD', 'DELETE', 'post']) await connect({ origin: null, url: '/connect', method });

const HEX = '0123456789abcdef'.repeat(4);
for (const cookie of ['', cookieOf(HEX), cookieOf(HEX) + ';', cookieOf(HEX) + '; a=b', 'a=b; ' + cookieOf(HEX), 'a=b;' + cookieOf(HEX), 'a=b;\t  ' + cookieOf(HEX) + ';c', 'a=b;\u00a0' + cookieOf(HEX), 'a=b;\u00c2' + cookieOf(HEX), 'a=b, ' + cookieOf(HEX), 'a=b ' + cookieOf(HEX), ' ' + cookieOf(HEX), 'x' + cookieOf(HEX),
  cookieOf(HEX.toUpperCase()), cookieOf(HEX.slice(1)), cookieOf(HEX + '0'), cookieOf(HEX) + ' ', cookieOf(HEX) + ' ;', cookieOf('g' + HEX.slice(1)), cookieOf(`"${HEX}"`), `__host-msqa=${HEX}`, `msqa=${HEX}`, `__Host-msqa =${HEX}`,
  `${cookieOf('x')}; ${cookieOf(HEX)}`, `${cookieOf(CODE)}; ${cookieOf(HEX)}`, `${cookieOf(HEX + '0')};${cookieOf(CODE)}`, `;${cookieOf(HEX)}`, `;;; ${cookieOf(HEX)}`, `a=;__Host-msqa=;${cookieOf(HEX)}`]) {
  write('session_token', cookie, access.SESSION_COOKIE.exec(cookie)?.[1] ?? null);
}

const authorize = (url: string, method: string, session: number | null, now = T) => atGate(session === null ? [] : [{ kind: 'Session', expires: session, token: SESSION }], now, async (gate) => {
  const { passed, res } = await enter(gate, { url, method, cookie: session === null ? null : cookieOf(SESSION) });
  // Without an Origin, the exchange of a code answers by itself, and that is how it is told from the others.
  const answer = passed ? { tag: 'Console' } : res.body.startsWith('Refuzat: Origin') ? { tag: 'Connect' } : res.status === 200 ? { tag: 'Page' } : { tag: 'Refused', value: flawOf(res.status, res.body) };
  write('authorize', { url, method, session, now }, answer);
});
for (const session of [null, T - 1, T, T + 1]) for (const [url, method] of [['/runs', 'GET'], ['/runs', 'POST'], ['/connect', 'GET']]) await authorize(url, method, session);
for (const url of ['/connect?x', '/connect/', '/connected', '/', '', '/Connect']) for (const method of ['GET', 'POST']) await authorize(url, method, null);
for (const method of ['PUT', 'HEAD', 'post']) for (const session of [null, T + 1]) await authorize('/connect', method, session);
await authorize('/runs', 'GET', 1, 0);
await authorize('/runs', 'GET', 0, 0);
await authorize('/runs', 'GET', 0, -1);

const redeem = (code: Text, session: number | null, live_until: number | null) => {
  const held: Held[] = [];
  if (session !== null) held.push({ kind: 'Session', expires: session, token: SESSION });
  if (live_until !== null) held.push({ kind: 'Code', expires: live_until, token: code ?? CODE });
  return atGate(held, T, async (gate) => {
    const { res } = await enter(gate, { url: '/connect', method: 'POST', origin: PUBLIC, cookie: session === null ? null : cookieOf(SESSION), body: code ?? 'c'.repeat(257) });
    const answer = res.headers['set-cookie'] ? { tag: 'Issue' } : res.status === 204 ? { tag: 'Already' } : { tag: 'Refused', value: flawOf(res.status, res.body) };
    write('redeem', { code, session, live_until, now: T }, answer);
  });
};
for (const code of [null, CODE]) for (const session of [null, T, T + 1]) for (const until of [null, T, T + 1]) await redeem(code, session, until);
for (const code of ['', 'c'.repeat(63), 'c'.repeat(65), 'C'.repeat(64), 'g'.repeat(64), CODE + '\n', ' ' + CODE, 'c'.repeat(256), HEX]) await redeem(code, null, T + 1);
await redeem('x', T + 1, null);

const issue = (kind: Held['kind'], held: Held[], now = T) => atGate(held, now, async (gate, db) => {
  if (kind === 'Code') gate.local(requestOf({ url: '/connect', method: 'POST', origin: `http://${LOCAL}` }), new Answer());
  else {
    const { res } = await enter(gate, { url: '/connect', method: 'POST', origin: PUBLIC, body: held.find(({ token }) => token)!.token });
    if (res.status !== 204) flawOf(res.status, res.body);
  }
  const rows = db.prepare('select hash, expires from credentials').all() as { hash: string; expires: number }[];
  const hashes = held.map(({ token }, at) => token === undefined ? `held${at}` : createHash('sha256').update(token).digest('hex'));
  const made = rows.find(({ hash }) => !hashes.includes(hash));
  // Nothing made: only the count of sessions refuses, and a refused request changes no session.
  write('issue', { kind, now, held: held.map(({ kind, expires }) => ({ kind, expires })) }, made ? { expires: made.expires, kept: hashes.map((it) => rows.some(({ hash }) => hash === it)) } : null);
});
const many = (kind: Held['kind'], count: number, expires = T + 1): Held[] => Array.from({ length: count }, () => ({ kind, expires }));
const USED: Held = { kind: 'Code', expires: T + 1, token: CODE };
const MIXED: Held[] = [...many('Session', 2), ...many('Code', 3), ...many('Code', 1, T), ...many('Session', 1, T), ...many('Code', 1, T - 1), ...many('Session', 1, T + 9), ...many('Code', 2, T + 9)];
for (const count of [0, 1, 18, 19, 20, 21, 25]) await issue('Code', many('Code', count));
for (const count of [99, 100, 101]) await issue('Code', many('Session', count));
for (const count of [0, 1, 98, 99, 100, 101]) await issue('Session', [...many('Session', count), USED]);
await issue('Session', [...many('Session', 99), ...many('Session', 5, T), USED]);
await issue('Session', [...many('Session', 100, T), USED]);
await issue('Session', [...many('Code', 25), USED]);
await issue('Code', MIXED);
await issue('Session', [...MIXED, USED]);
await issue('Code', [...many('Code', 10, T), ...many('Code', 20), ...MIXED]);
await issue('Code', [...many('Code', 1), ...many('Session', 3), ...many('Code', 20), ...many('Session', 1)]);
await issue('Code', [{ kind: 'Code', expires: 0 }, { kind: 'Code', expires: 1 }], 0);
{
  const gate = access.createAccess(mkdtempSync(join(temp, 'closed')), () => T);
  gate.close();
  const res = new Answer();
  gate.local(requestOf({ url: '/connect', method: 'POST', origin: `http://${LOCAL}` }), res);
  flawOf(res.status, res.body);
}
{
  const res = new Answer();
  lan.lanGateway({ authorize: async () => { throw new Error('no store'); } }, PORT)(requestOf(PAGE), res);
  await settle();
  flawOf(res.status, res.body);
}

// ---- The console and its report server
const [HOST, REPORTS] = [`127.0.0.1:${PORT}`, `127.0.0.2:${PORT}`];
const CSRF = 'f'.repeat(64);
const KEY = Buffer.alloc(32, 7);
const HASH = 'a'.repeat(64);
const runs = join(temp, 'runs');
const LISTED = 'cases/listed.yaml';
const history = store.openStore(join(temp, 'history.sqlite'));
const runOf = (id: string, casePath: string) => ({ id, casePath, title: 'r', status: 'passed', queuedAt: '2026-12-16T10:00:00.000Z', endedAt: '2026-12-16T10:01:00.000Z', hash: HASH });
for (const [id, path] of [['current', 'cases/left.yaml'], ['archived', 'cases/both.yaml']]) history.importRun(runOf(id, path));
/** The readers of the store that a page used, with their arguments. */
let used: [name: string, args: unknown[]][] = [];
const watched = new Proxy(history, {
  get: (target, name: string) => {
    if (name === 'isArchived') return (id: string) => id === 'archived';
    const value = target[name];
    return typeof value === 'function' ? (...args: unknown[]) => { used.push([name, args]); return value(...args); } : value;
  },
});
const state = pages.ConsoleState.of({
  store: watched, dir: temp, port: PORT, version: '0', csrf: CSRF, key: KEY, roots: [runs], models: ['m1'], targets: ['https://app.example'],
  cases: () => [LISTED, 'cases/both.yaml'].map((path) => ({ path, title: path, tags: [], hash: HASH })),
});
const provided = Layer.succeed(pages.ConsoleState, state);
const handler = (routes: Layer.Layer<never>) => HttpRouter.toWebHandler(routes.pipe(Layer.provideMerge(provided)) as unknown as Layer.Layer<never>, { disableLogger: true });
const [web, reports] = [handler(pages.consoleRoutes), handler(pages.reportRoutes)];
const headersOf = (headers: Record<string, Text | undefined>) => Object.entries(headers).filter((entry): entry is [string, string] => entry[1] != null);

const guard = async (server: typeof web, expected: string, host: Text, origin: Text, method: string) => {
  const answer = await server.handler(new Request(`http://${expected}/nowhere`, { method, headers: headersOf({ host, origin }) }));
  const body = await answer.text();
  write('guard', { host, expected, origin, method }, answer.status === 403 ? flawOf(403, body) : null);
};
for (const [server, expected] of [[web, HOST], [reports, REPORTS]] as const) {
  for (const host of [null, HOST, REPORTS, 'localhost:7417', expected + '0']) await guard(server, expected, host, null, 'GET');
  for (const method of ['GET', 'POST']) for (const origin of [null, 'null', `http://${HOST}`, `http://${REPORTS}`, `https://${expected}`]) await guard(server, expected, expected, origin, method);
}
for (const method of ['PUT', 'DELETE', 'HEAD', 'OPTIONS']) await guard(web, HOST, HOST, null, method);
await guard(web, HOST, 'evil.example', `http://${HOST}`, 'POST');

// ---- Report links
const clock = Date.now;
const linked = (expires: number | null, now: number, is_signed: boolean) => {
  Date.now = () => now;
  const id = 'r1';
  const sig = createHmac('sha256', KEY).update(`${id}\n${expires ?? 0}`).digest('hex');
  const url = new URL(`http://${REPORTS}/report/${id}?${expires === null ? '' : `expires=${expires}&`}sig=${is_signed ? sig : sig.replace(/^../, (at) => at === '00' ? '01' : '00')}`);
  write('valid_link', { expires, now, is_signed }, pages.validLink(KEY, id, url));
  Date.now = clock;
};
for (const is_signed of [true, false]) for (const expires of [null, 0, T - 1, T, T + 1, T + 60_000]) linked(expires, T, is_signed);
for (const [expires, now] of [[0, 0], [-1, -1], [-1, 0], [Number.MAX_SAFE_INTEGER, T], [2 ** 53, T], [2 ** 62, T], [Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER], [-(2 ** 53), -(2 ** 53)]]) linked(expires, now, true);
for (const now of [0, 1, -60_000, -60_001, T, Number.MAX_SAFE_INTEGER - 60_000]) write('link_expiry', now, Number(new URL(pages.reportLink(state, 'r1', now)).searchParams.get('expires')));
for (const url of ['/report/r1?expires=1&sig=ab', new URL(pages.reportLink(state, 'r1')).pathname + new URL(pages.reportLink(state, 'r1')).search]) {
  const answer = await reports.handler(new Request(`http://${REPORTS}${url}`, { headers: { host: REPORTS } }));
  flawOf(answer.status, await answer.text());
}

// ---- Byte ranges
const range = (header: Text, size: number) => {
  const answer = pages.byteRange(header ?? undefined, size);
  write('byte_range', { header, size }, answer === undefined ? { tag: 'Whole' } : answer === false ? { tag: 'Unsatisfiable' } : { tag: 'Part', value: answer });
};
for (const header of [null, '', 'bytes', 'bytes=', 'bytes=-', 'bytes=0-', 'bytes=0-0', 'bytes=0-8', 'bytes=0-9', 'bytes=0-10', 'bytes=8-', 'bytes=9-', 'bytes=9-9', 'bytes=10-', 'bytes=10-10', 'bytes=11-12', 'bytes=5-4', 'bytes=5-5', 'bytes=4-5', 'bytes=-0', 'bytes=-1', 'bytes=-9', 'bytes=-10', 'bytes=-11',
  'bytes=-99999999999999999999999', 'bytes=0-99999999999999999999999', 'bytes=99999999999999999999999-', 'bytes=007-0009', 'BYTES=1-2', 'Bytes=1-2', 'bytes=0-1,3-4', 'bytes=,', 'bytes=1-2,', 'bytes= 1-2', 'bytes=1 -2', 'bytes=1-2 ', ' bytes=1-2', 'bytes=1-2-3', 'bytes=--1', 'bytes=1', 'bytes=a-b', 'bytes=1-b', 'bytes=+1-2', 'bytes 1-2', 'items=1-2', 'octets=0-']) range(header, 10);
for (const size of [0, 1]) for (const header of [null, 'bytes=0-', 'bytes=0-0', 'bytes=-1', 'bytes=-0', 'bytes=1-']) range(header, size);
for (const header of ['bytes=0-', 'bytes=-1', 'bytes=9007199254740990-', 'bytes=9007199254740991-']) range(header, Number.MAX_SAFE_INTEGER);

// ---- Forms
const FORM = 'application/x-www-form-urlencoded';
const FORM_WORDS: [text: string, flaw: string][] = [['Cererea nu e un formular', 'NotForm'], ['Formularul e prea mare', 'TooLarge'], ['Formularul nu se poate citi', 'Unreadable'], ['Formularul a expirat', 'ExpiredForm']];
/** `cut`: the client goes away before the end of the body. */
const postForm = async (at: string, headers: Record<string, Text>, body: string, cut = false) => {
  const stream = new ReadableStream({
    pull: (stream) => {
      if (body) stream.enqueue(Buffer.from(body));
      if (cut) stream.error(new Error('cut'));
      else stream.close();
    },
  });
  const answer = await web.handler(new Request(`http://${HOST}${at}`, { method: 'POST', headers: headersOf({ host: HOST, origin: `http://${HOST}`, ...headers }), body: stream, duplex: 'half' } as RequestInit));
  const text = await answer.text();
  const flaw = FORM_WORDS.find(([words]) => text.includes(words))?.[1];
  return flaw ? refused(flaw, answer.status) : null;
};
const early = (flaw: Text) => flaw === 'NotForm' || flaw === 'TooLarge' ? flaw : null;
for (const content_type of [null, '', FORM, FORM + ';', FORM + '; charset=utf-8', FORM + ' ; charset=utf-8', FORM + '\t;', FORM + '\u00a0; x', FORM + '\u00c2; x', FORM + ' x', FORM + 'x', FORM + ',', FORM.toUpperCase(), 'text/plain', 'application/json', 'multipart/form-data', 'x' + FORM, FORM.slice(0, -1)]) {
  write('form_head', { content_type, content_length: null }, early(await postForm('/runs/cancel', { 'content-type': content_type }, '')));
}
for (const content_length of ['0', '262143', '262144', '262145', '0262144', '99999999999999999999999', '']) for (const content_type of [FORM, 'text/plain']) {
  write('form_head', { content_type, content_length }, early(await postForm('/runs/cancel', { 'content-type': content_type, 'content-length': content_length }, '')));
}
for (const is_read of [true, false]) for (const is_token_right of [true, false]) for (const tokens of [0, 1, 2, 3]) {
  const token = is_token_right ? CSRF : 'e'.repeat(64);
  const body = new URLSearchParams(Array.from({ length: tokens }, () => ['csrf', token])).toString();
  write('form_body', { is_read, tokens, is_token_right }, await postForm('/runs/cancel', { 'content-type': FORM }, body, !is_read));
}
for (const client of [null, '', 'stdio', 'Stdio', 'stdio2', 'web']) for (const is_rerun of [false, true]) {
  const flaw = await postForm(is_rerun ? '/runs/current/rerun' : '/runs', { 'content-type': FORM, 'x-midscene-client': client }, new URLSearchParams({ csrf: automation.automationToken(state) }).toString());
  write('takes_adapter_token', { client, is_rerun }, flaw !== 'ExpiredForm');
}

/** The largest size that passes. */
const largest = async (sizes: number[], passes: (size: number) => Promise<boolean>) => {
  let most = 0;
  for (const size of sizes) if (await passes(size)) most = size;
  return most;
};
write('body_limit', 'Code', await largest([64, 255, 256, 257, 300], (size) => atGate([], T, async (gate) => (await enter(gate, { url: '/connect', method: 'POST', origin: PUBLIC, body: 'c'.repeat(size) })).res.status !== 413)));
write('body_limit', 'Form', await largest([1000, 262_143, 262_144, 262_145, 300_000], async (size) => await postForm('/runs/cancel', { 'content-type': FORM, 'content-length': String(size) }, '') !== 'TooLarge'));

// ---- Report paths. Each file is really there, so only the rule refuses it.
const isReport = (root: string, path: Text) => {
  const at = path && path.startsWith('/') ? join(temp, 'files') + path : path;
  const from = join(temp, 'files') + root;
  mkdirSync(from, { recursive: true });
  if (at?.startsWith('/')) { mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, 'x'); }
  write('is_report', { path, root_name: basename(root), rest: path?.startsWith('/') ? relative(root, path) : 'r1/report/a.html' }, pages.openReport([from], at ?? undefined) !== undefined);
};
for (const path of [null, '', 'r1/report/a.html', '/state/runs/r1/report/a.html', '/state/runs/r1/report/a.htm', '/state/runs/r1/report/A.HTML', '/state/runs/r1/report/a.html5', '/state/runs/r1/report/a.txt', '/state/runs/r1/report/.html', '/state/runs/r1/report/html', '/state/runs/r1/report/a/b.html', '/state/runs/r1/reports/a.html',
  '/state/runs/r1/Report/a.html', '/state/runs/r1/a.html', '/state/runs/a.html', '/state/runs/report/a.html', '/state/runs/report/report/a.html', '/state/other/report/a.html', '/state/b.html', '/state/runs2/r1/report/a.html', '/state/runs/..r/report/a.html', '/state/runs/r1/report/..a.html']) isReport('/state/runs', path);
for (const path of ['/tests/report/a.html', '/tests/report/a.htm', '/tests/report/a.txt', '/tests/report/r1/a.html', '/tests/report/r1/report/a.html', '/tests/a.html', '/tests/report2/a.html', '/tests/report/..a.html']) isReport('/tests/report', path);

// ---- Pages
type Facts = { page: string; is_case_named: boolean; has_runs: boolean; is_in_catalog: boolean; run: string; archive: Text };
const drawn = async (url: URL, status: number, run?: unknown) => {
  used = [];
  const answer = await Effect.runPromise(pages.page(url, undefined, status, run).pipe(Effect.provideService(pages.ConsoleState, state))) as { status: number };
  const names = new Set(used.map(([name]) => name));
  return { status: answer.status, names, archive: used.some(([name, args]) => name === 'totals' && args[1] === true) };
};
const kindAt = async (path: string) => {
  const url = new URL(`http://${HOST}${path}`);
  const { names } = await drawn(url, 200);
  const kind = names.has('listCurrent') ? (names.has('listRuns') ? 'Guide' : names.has('scenarioSummaries') ? 'Cases' : 'Overview') : names.has('listRuns') ? 'Runs' : 'Other';
  write('page_kind', url.pathname, kind);
};
for (const path of ['/', '//', '///', '/dashboard', '/dashboard/', '/dashboards', '/cases', '/cases/', '/cases///', '/cases/x', '/Cases', '/runs', '/runs//', '/runs/r1', '/runs/r1/', '/guide', '/guide/', '/guid', '/settings', '//cases', '/x/cases', '/%63ases']) await kindAt(path);

const PATHS: Record<string, string> = { Overview: '/', Cases: '/cases', Runs: '/runs', Guide: '/guide', Other: '/runs/x' };
const plan = async (facts: Facts) => {
  const { page, is_case_named, has_runs, is_in_catalog, run, archive } = facts;
  const url = new URL(`http://${HOST}${PATHS[page]}`);
  const named = has_runs ? (is_in_catalog ? 'cases/both.yaml' : 'cases/left.yaml') : is_in_catalog ? LISTED : 'cases/gone.yaml';
  if (is_case_named) url.searchParams.set('case', named);
  if (archive !== null) url.searchParams.set('archive', archive);
  const id = { Current: 'current', Archived: 'archived' }[run];
  const { status, names, archive: is_archive } = await drawn(url, run === 'Missing' ? 404 : 200, id && history.get(id));
  const isGone = page === 'Cases' && is_case_named && names.has('listCurrent');
  const flaw = status === 200 ? null : refused(isGone ? 'UnknownCase' : 'NoRun', status);
  const source = names.has('listCurrent') ? 'Current' : names.has('listRuns') ? 'History' : names.has('scenario') ? 'Scenario' : names.has('reruns') ? 'Run' : 'Nothing';
  write('page_plan', facts, { flaw, source, is_archive });
};
const NO_CASE = { is_case_named: false, has_runs: false, is_in_catalog: false };
const RUN = ['NotAsked', 'Missing', 'Current', 'Archived'];
for (const page of Object.keys(PATHS)) for (const run of RUN) await plan({ page, ...NO_CASE, run, archive: '1' });
for (const archive of [null, '', '0', '11']) await plan({ page: 'Runs', ...NO_CASE, run: 'NotAsked', archive });
for (const has_runs of [false, true]) for (const is_in_catalog of [false, true]) {
  for (const run of RUN) await plan({ page: 'Cases', is_case_named: true, has_runs, is_in_catalog, run, archive: null });
  for (const page of ['Overview', 'Runs']) await plan({ page, is_case_named: true, has_runs, is_in_catalog, run: 'NotAsked', archive: null });
}

// ---- The name of a downloaded test
for (const path of ['cases/a.yaml', 'cases/a.yml', 'a.yaml', 'cases/x/01-long_name.v2.yaml', 'cases/a.YAML', 'cases/a.yaml.yml', 'cases/a.yaml.yaml', 'cases/a.yaml\n', 'cases/ayaml', 'cases/.yaml', '.yml', 'yaml', '', 'cases/a.ts', 'cases/a b"c.yaml', 'cases/a\r\nb: c.yaml', 'cases/șir.yaml', 'cases/s\u0326ir.yaml', 'cases/€.yaml', 'cases/😀.yaml', 'cases/a\\b.yaml', 'cases/a;b=c.yaml', '/a.yaml']) {
  write('spec_name', path, pages.specName(path));
}

// ---- The refusals that no rule above answers with
{
  const id = 'film';
  const dir = join(runs, id, 'video');
  const file = 'a'.repeat(32) + '.webm';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.complete'), '');
  writeFileSync(join(dir, file), 'x'.repeat(10));
  history.importRun(runOf(id, LISTED));
  const answer = await web.handler(new Request(`http://${HOST}/runs/${id}/videos/${file}`, { headers: { host: HOST, range: 'bytes=10-' } }));
  refused('BadRange', answer.status);
}
assert.equal(statuses.size, 23, [...statuses.keys()].join(' '));
for (const [flaw, status] of statuses) write('refusal_status', flaw, status);

await web.dispose();
await reports.dispose();
history.close();
rmSync(temp, { recursive: true, force: true });
