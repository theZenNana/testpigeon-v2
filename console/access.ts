// Access gate of the Midscene console on midscene.example.test. On this computer, http://127.0.0.1:7418/connect
// (local) issues a short-lived link. Each browser gets its own persistent cookie.
// The servers that call these check Host, Origin, method and X-Forwarded-Proto first; a POST here makes a credential,
// so it checks Origin again. The private state directory stores only hashes of credentials. Who gets what is Rattle's to say:
// rattle/rules/05-http. Here are the pages, the words, the random bytes and the store.
import {
  askAuthorize, askIssue, askLocalAccess, askRedeem, bodyLimit, isSameOrigin, refusalStatus, sessionToken, type Flaw, type Kind,
} from './rattle-http.ts';
import { rethrowRattle } from './rattle-result.ts';
import { site } from './site.ts';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, openSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCAL_ORIGIN = 'http://127.0.0.1:7418';
const PUBLIC_ORIGIN = 'https://' + site.consoleHost;

const WORDS: Partial<Record<Flaw, string>> = {
  Foreign: 'Refuzat: Origin străin',
  UnknownPath: 'Pagină inexistentă',
  BadMethod: 'Metodă nepermisă',
  NoSession: `Neautorizat. Pe calculatorul care rulează Midscene deschide ${LOCAL_ORIGIN}/connect și generează un link de conectare.`,
  SpentCode: `Linkul a expirat sau nu este valid. Generează altul pe calculator la ${LOCAL_ORIGIN}/connect.`,
  TooLarge: 'Cerere prea mare',
  NoRoom: 'Limita de sesiuni a fost atinsă. Gestionează accesul pe calculatorul local.',
  NotSaved: 'Nu am putut salva accesul.',
};
const REFUSAL_HEADERS: Partial<Record<Flaw, Record<string, string>>> = { BadMethod: { allow: 'GET, POST' }, TooLarge: { connection: 'close' } };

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

const refuse = (res: ServerResponse, flaw: Flaw) => text(res, refusalStatus(flaw), WORDS[flaw] ?? 'Refuzat', REFUSAL_HEADERS[flaw]);

const html = (res: ServerResponse, { html, csp }: ReturnType<typeof page>) => {
  res.writeHead(200, { ...HEADERS, 'content-security-policy': csp, 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
};

// The body as text, or undefined past the limit or when the client goes away; it stops reading at the limit.
const readSmall = (req: IncomingMessage, limit: number) =>
  new Promise<string | undefined>((resolve) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length <= limit) return;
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
  const find = db.prepare('select expires from credentials where hash = ? and kind = ?');
  const stored = db.prepare('select rowid as id, kind, expires from credentials order by rowid');
  const drop = db.prepare('delete from credentials where rowid = ?');
  const insert = db.prepare('insert into credentials (hash, kind, expires) values (?, ?, ?)');
  return {
    /** When a stored credential expires, past moments included. */
    expiry: (kind: Kind, token: string | undefined) =>
      token === undefined ? undefined : (find.get(digest(token), kind) as { expires: number } | undefined)?.expires,
    issue(kind: Kind, at: number) {
      const held = stored.all() as { id: number; kind: Kind; expires: number }[];
      const issued = askIssue(kind, at, held);
      if (!issued) return;
      held.forEach(({ id }, place) => { if (!issued.kept[place]) drop.run(id); });
      const token = randomBytes(32).toString('hex');
      insert.run(digest(token), kind, issued.expires);
      return { token, seconds: (issued.expires - at) / 1000 };
    },
    revoke: () => db.exec('delete from credentials'),
    close: () => db.close(),
  };
}

export function createAccess(dir: string, now: () => number = Date.now) {
  const credentials = openCredentials(dir);
  const sessionExpiry = (req: IncomingMessage) => credentials.expiry('session', sessionToken(req));

  const connect = async (req: IncomingMessage, res: ServerResponse) => {
    if (!isSameOrigin(req, PUBLIC_ORIGIN, true)) return refuse(res, 'Foreign');
    const code = await readSmall(req, bodyLimit('Code'));
    const at = now();
    const answer = askRedeem({ code, session: sessionExpiry(req), liveUntil: credentials.expiry('code', code), now: at });
    if (answer.tag === 'Refused') return refuse(res, answer.value);
    if (answer.tag === 'Already') return text(res, 204, '');
    const session = credentials.issue('session', at);
    if (!session) return refuse(res, 'NoRoom');
    text(res, 204, '', { 'set-cookie': `__Host-msqa=${session.token}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${session.seconds}` });
  };

  return {
    close: credentials.close,
    local(req: IncomingMessage, res: ServerResponse): void {
      const answer = askLocalAccess(req);
      if (answer.tag === 'Refused') return refuse(res, answer.value);
      if (answer.tag === 'Page') return html(res, LOCAL_PAGE);
      let code: ReturnType<typeof credentials.issue>;
      try {
        if (answer.tag === 'Revoke') {
          credentials.revoke();
          return text(res, 204, '');
        }
        code = credentials.issue('code', now());
      } catch (error) {
        rethrowRattle(error);
        /* No link was saved, so none is given. */
      }
      if (!code) return refuse(res, 'NotSaved');
      text(res, 200, `${PUBLIC_ORIGIN}/connect#${code.token}`);
    },

    /** The public side: true only when the caller may serve the request; false when this has answered it. */
    async authorize(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const answer = askAuthorize(req, sessionExpiry(req), now());
      if (answer.tag === 'Console') return true;
      if (answer.tag === 'Page') html(res, CONNECT_PAGE);
      else if (answer.tag === 'Connect') await connect(req, res);
      else refuse(res, answer.value);
      return false;
    },
  };
}
