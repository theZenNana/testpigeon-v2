// LAN gateway for the console (MSQA_LAN=1). 192.0.2.1:7418 takes only what the HTTPS reverse proxy sends for
// midscene (console, behind a session) and midscene-report (signed report links, no session) and forwards it to
// 127.0.0.1 / 127.0.0.2 on the console port; 127.0.0.1:7418 takes only /connect, for access.ts. Anything else is refused
// before access or the console sees it. Nothing is logged: URLs carry report signatures and connect codes.
import { site } from './site.ts';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import * as Effect from 'effect/Effect';

/** The shared instance createAccess() of access.ts returns. */
export interface Access {
  local(req: IncomingMessage, res: ServerResponse): void;
  /** false once it has answered (refusal, /connect); true for a valid session, response untouched. */
  authorize(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export const LOCAL_HOST = '127.0.0.1:7418';
export const CONSOLE_HOST = site.consoleHost;
export const REPORT_HOST = site.reportHost;

const refuse = (res: ServerResponse, status: number, message: string) => {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(message);
};

// A path the console resolves, never a URL: absolute-form, // (protocol-relative) and \ (read as / by browsers) are out.
const localPath = (url: string | undefined) => url !== undefined && url.startsWith('/') && !url.includes('//') && !url.includes('\\');

// Origin, when sent, must be the host's own; required marks POST on the LAN, where a browser always sends one.
const sameOrigin = (req: IncomingMessage, origin: string, required: boolean) =>
  req.headers.origin === undefined ? !required : req.headers.origin === origin;

const RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'accept-ranges',
  'content-range',
  'content-security-policy',
  'x-content-type-options',
  'referrer-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
];

// Relative redirects stay; the report link moves to the report host, signature untouched. Any other target is refused.
const publicLocation = (location: string, port: number) => {
  if (location.startsWith('/') && !location.startsWith('//') && !location.includes('\\')) return location;
  const report = new RegExp(`^http://127\\.0\\.0\\.2:${port}(/report/[^/?#\\\\]+\\?[^#\\\\]*)$`).exec(location);
  return report ? `https://${REPORT_HOST}${report[1]}` : undefined;
};

// Streams the request to the console on a fixed address. Only the body and its type cross: no cookie, credential or
// forwarded header; Host (and Origin for POST) are the console's own, so its guard sees a local request.
const forward = (req: IncomingMessage, res: ServerResponse, ip: string, port: number) => {
  const post = req.method === 'POST';
  const headers: OutgoingHttpHeaders = { host: `${ip}:${port}` };
  if (ip === '127.0.0.1' && req.method === 'GET' && /^\/runs\/[^/?]+\/videos\/[^/?]+(?:\?|$)/.test(req.url ?? '') && req.headers.range) {
    headers.range = req.headers.range;
  }
  if (post) {
    headers.origin = `http://${ip}:${port}`;
    if (req.headers['content-type'] !== undefined) headers['content-type'] = req.headers['content-type'];
    if (/^\d+$/.test(req.headers['content-length'] ?? '')) headers['content-length'] = req.headers['content-length'];
  }
  const upstream = request({ host: ip, port, method: req.method, path: req.url, headers }, (answer) => {
    const location = answer.headers.location === undefined ? undefined : publicLocation(answer.headers.location, port);
    if (answer.headers.location !== undefined && location === undefined) {
      answer.resume();
      return refuse(res, 502, 'Refuzat: redirect străin');
    }
    const out: OutgoingHttpHeaders = { 'cache-control': 'no-store' };
    for (const name of RESPONSE_HEADERS) if (answer.headers[name] !== undefined) out[name] = answer.headers[name];
    if (location !== undefined) out.location = location;
    res.writeHead(answer.statusCode ?? 502, out);
    pipeline(answer, res, () => {});
  });
  upstream.on('error', () => (res.headersSent ? res.destroy() : refuse(res, 502, 'Consola nu răspunde')));
  if (post) pipeline(req, upstream, () => {});
  else upstream.end();
};

export const localGateway = (access: Access) => (req: IncomingMessage, res: ServerResponse) => {
  if (req.headers.host !== LOCAL_HOST || !sameOrigin(req, `http://${LOCAL_HOST}`, false)) return refuse(res, 403, 'Refuzat: Host sau Origin străin');
  if (!/^\/connect(\?|$)/.test(req.url ?? '')) return refuse(res, 404, 'Inexistent');
  if (req.method !== 'GET' && req.method !== 'POST') return refuse(res, 405, 'Metodă refuzată');
  access.local(req, res);
};

export const lanGateway = (access: Access, port: number) => (req: IncomingMessage, res: ServerResponse) => {
  const host = req.headers.host;
  if (req.headers['x-forwarded-proto'] !== 'https' || (host !== CONSOLE_HOST && host !== REPORT_HOST)) return refuse(res, 403, 'Refuzat: Host străin');
  if (!localPath(req.url)) return refuse(res, 400, 'Cale refuzată');
  if (!sameOrigin(req, `https://${host}`, req.method === 'POST')) return refuse(res, 403, 'Refuzat: Origin străin');
  if (host === REPORT_HOST) {
    if (req.method !== 'GET') return refuse(res, 405, 'Metodă refuzată');
    // The console checks the signature; the gateway only lets report links through.
    if (!/^\/report\/[^/?]+(\?|$)/.test(req.url ?? '')) return refuse(res, 404, 'Inexistent');
    return forward(req, res, '127.0.0.2', port);
  }
  if (req.method !== 'GET' && req.method !== 'POST') return refuse(res, 405, 'Metodă refuzată');
  access.authorize(req, res).then(
    (ok) => {
      if (ok && !res.headersSent) forward(req, res, '127.0.0.1', port);
      else if (!res.headersSent) refuse(res, 403, 'Refuzat');
    },
    () => (res.headersSent ? res.destroy() : refuse(res, 500, 'Accesul nu se poate verifica')),
  );
};

/** Listens until the scope closes; a bind that fails (address missing, port taken) fails the scope. */
export const listen = (server: Server, host: string, port: number) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => {
      server.listen(port, host);
      return once(server, 'listening');
    }),
    () =>
      Effect.promise(() => {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        return closed;
      }),
  );

export const serveLan = (access: Access, port: number) =>
  Effect.all([listen(createServer(localGateway(access)), '127.0.0.1', 7418), listen(createServer(lanGateway(access, port)), site.lanIp, 7418)], {
    discard: true,
  });
