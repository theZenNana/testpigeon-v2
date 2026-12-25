// Access gate of the Midscene console on midscene.example.test. On this computer, http://127.0.0.1:7418/connect
// (local) issues a short-lived link. Each browser gets its own persistent cookie.
// The servers that call these check Host, Origin, method and X-Forwarded-Proto first; a POST here makes a credential,
// so it checks Origin again. The private state directory stores only hashes of credentials.
import { site } from './site.ts';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, openSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCAL_ORIGIN = 'http://127.0.0.1:7418';
const PUBLIC_ORIGIN = 'https://' + site.consoleHost;
const CODE_TTL_MS = 5 * 60_000;
const SESSION_TTL_S = 365 * 86_400;
// Bound outstanding links without displacing sessions in other browsers.
const MAX_CODES = 20;
const MAX_SESSIONS = 100;
// A code is 64 hex chars; anything longer is not a code.
const MAX_BODY_CHARS = 256;
const CODE = /^[0-9a-f]{64}$/;
const SESSION_COOKIE = /(?:^|;\s*)__Host-msqa=([0-9a-f]{64})(?:;|$)/;

const NO_SESSION = `Neautorizat. Pe calculatorul care rulează Midscene deschide ${LOCAL_ORIGIN}/connect și generează un link de conectare.`;
const SPENT = `Linkul a expirat sau nu este valid. Generează altul pe calculator la ${LOCAL_ORIGIN}/connect.`;

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
};
const LOCKED = "default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

// The script runs under its own sha256, nothing else. It posts by fetch, not by form: with no-referrer a browser sends
// a form POST as Origin: null, a same-origin fetch keeps the real Origin.
const page = (title: string, body: string, script: string) => ({
  html: `<!doctype html>\n<html lang="ro">\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n${body}\n<script>${script}</script>\n</html>\n`,
  csp: `${LOCKED}; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; connect-src 'self'`,
});

const LOCAL_PAGE = page(
  'Conectare Midscene',
  `<h1>Conectare Midscene</h1>
<p><a href="/connect?open=1">Deschide Midscene pe acest calculator</a>. Poți salva această adresă în favorite.</p>
<p>Pentru alte dispozitive, generează un link. Oricine îl are se poate conecta timp de 5 minute, inclusiv din mai multe browsere.</p>
<button id="make" type="button">Generează link</button>
<div id="result" hidden>
<p><input id="link" readonly size="90" aria-label="Link de conectare"></p>
<button id="copy" type="button">Copiază linkul</button>
<a id="open" target="_blank" rel="noreferrer">Deschide Midscene</a>
</div>
<p id="status" role="status"></p>
<p>Fiecare browser rămâne conectat un an, inclusiv după repornire.</p>
<button id="revoke" type="button">Deconectează toate browserele și anulează linkurile generate</button>`,
  `
const $ = (id) => document.getElementById(id);
const say = (text) => { $('status').textContent = text; };
const generate = async (open) => {
  say('');
  try {
    const response = await fetch('/connect', { method: 'POST' });
    const text = await response.text();
    if (!response.ok) return say(text);
    if (open) return location.replace(text);
    $('link').value = text;
    $('open').href = text;
    $('result').hidden = false;
  } catch {
    say('Linkul nu s-a generat. Încearcă din nou.');
  }
};
$('make').addEventListener('click', () => generate(false));
if (new URLSearchParams(location.search).get('open') === '1') generate(true);
$('revoke').addEventListener('click', async () => {
  if (!confirm('Deconectezi toate browserele și anulezi linkurile generate?')) return;
  try {
    const response = await fetch('/connect?revoke=all', { method: 'POST' });
    if (response.status !== 204) return say('Deconectarea a eșuat.');
    $('result').hidden = true;
    $('link').value = '';
    $('open').removeAttribute('href');
    say('Toate browserele sunt deconectate. Linkurile generate au fost anulate.');
  } catch { say('Deconectarea a eșuat.'); }
});
$('copy').addEventListener('click', () =>
  navigator.clipboard.writeText($('link').value).then(
    () => say('Link copiat. Valabil 5 minute de la generare.'),
    () => { $('link').select(); say('Copierea a eșuat. Linkul e selectat, copiază-l manual.'); },
  ),
);
`,
);

const CONNECT_PAGE = page(
  'Conectare Midscene',
  '<p id="status" role="status">Se conectează…</p>',
  `
const code = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const say = (text) => { document.getElementById('status').textContent = text; };
fetch('/connect', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: /^[0-9a-f]{64}$/.test(code) ? code : '' })
    .then(async (response) => (response.ok ? location.replace('/runs') : say(await response.text())))
    .catch(() => say('Conectarea a eșuat. Generează un link nou.'));
`,
);

const text = (res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) => {
  res.writeHead(status, { ...HEADERS, 'content-security-policy': LOCKED, 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(message);
};

const html = (res: ServerResponse, { html, csp }: ReturnType<typeof page>) => {
  res.writeHead(200, { ...HEADERS, 'content-security-policy': csp, 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
};

const pathOf = (req: IncomingMessage) => (req.url ?? '').split('?')[0];

// The body as text, or undefined past MAX_BODY_CHARS or when the client goes away; it stops reading at the limit.
const readSmall = (req: IncomingMessage) =>
  new Promise<string | undefined>((resolve) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length <= MAX_BODY_CHARS) return;
      req.removeAllListeners('data');
      req.pause();
      resolve(undefined);
    });
    req.on('end', () => resolve(body));
    req.on('close', () => resolve(undefined));
    req.on('error', () => resolve(undefined));
  });

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

// openState already holds the exclusive coordinator lock on this private directory.
function openCredentials(dir: string) {
  const file = join(dir, 'access.sqlite');
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  const db = new DatabaseSync(file);
  db.exec(`create table if not exists credentials (
    hash text primary key, kind text not null, expires integer not null
  )`);
  const find = db.prepare('select 1 from credentials where hash = ? and kind = ? and expires > ?');
  const prune = db.prepare('delete from credentials where expires <= ?');
  const trimCodes = db.prepare(`delete from credentials where rowid in (
    select rowid from credentials where kind = 'code' order by rowid desc limit -1 offset ?
  )`);
  const count = db.prepare("select count(*) as n from credentials where kind = 'session'");
  const insert = db.prepare('insert into credentials (hash, kind, expires) values (?, ?, ?)');
  return {
    live: (kind: 'session' | 'code', token: string, at: number) => !!find.get(digest(token), kind, at),
    issue(kind: 'session' | 'code', at: number) {
      prune.run(at);
      if (kind === 'session' && Number(count.get()?.n) >= MAX_SESSIONS) return;
      const token = randomBytes(32).toString('hex');
      insert.run(digest(token), kind, at + (kind === 'session' ? SESSION_TTL_S * 1000 : CODE_TTL_MS));
      if (kind === 'code') trimCodes.run(MAX_CODES);
      return token;
    },
    revoke: () => db.exec('delete from credentials'),
    close: () => db.close(),
  };
}

export function createAccess(dir: string, now: () => number = Date.now) {
  const credentials = openCredentials(dir);
  const signedIn = (req: IncomingMessage) => {
    const session = SESSION_COOKIE.exec(req.headers.cookie ?? '')?.[1];
    return session !== undefined && credentials.live('session', session, now());
  };

  const connect = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.origin !== PUBLIC_ORIGIN) return text(res, 403, 'Refuzat: Origin străin');
    const code = await readSmall(req);
    if (code === undefined) return text(res, 413, 'Cerere prea mare', { connection: 'close' });
    if (signedIn(req)) return text(res, 204, '');
    if (!CODE.test(code) || !credentials.live('code', code, now())) return text(res, 403, SPENT);
    const session = credentials.issue('session', now());
    if (!session) return text(res, 429, 'Limita de sesiuni a fost atinsă. Gestionează accesul pe calculatorul local.');
    text(res, 204, '', { 'set-cookie': `__Host-msqa=${session}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_S}` });
  };

  return {
    close: credentials.close,
    local(req: IncomingMessage, res: ServerResponse): void {
      if (pathOf(req) !== '/connect') return text(res, 404, 'Pagină inexistentă');
      if (req.method === 'GET') return html(res, LOCAL_PAGE);
      if (req.method !== 'POST') return text(res, 405, 'Metodă nepermisă', { allow: 'GET, POST' });
      if (req.headers.origin !== LOCAL_ORIGIN) return text(res, 403, 'Refuzat: Origin străin');
      try {
        if (req.url === '/connect?revoke=all') {
          credentials.revoke();
          return text(res, 204, '');
        }
        const code = credentials.issue('code', now());
        text(res, 200, `${PUBLIC_ORIGIN}/connect#${code}`);
      } catch {
        text(res, 503, 'Nu am putut salva accesul.');
      }
    },

    /** The public side: true only when the caller may serve the request; false when this has answered it. */
    async authorize(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      if (pathOf(req) === '/connect') {
        if (req.method === 'GET') html(res, CONNECT_PAGE);
        else if (req.method === 'POST') await connect(req, res);
        else text(res, 405, 'Metodă nepermisă', { allow: 'GET, POST' });
        return false;
      }
      if (signedIn(req)) return true;
      text(res, 401, NO_SESSION);
      return false;
    },
  };
}
