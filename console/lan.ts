// LAN gateway for the console (MSQA_LAN=1). 192.0.2.1:7418 takes only what the HTTPS reverse proxy sends for
// midscene (console, behind a session) and midscene-report (signed report links, no session) and forwards it to
// 127.0.0.1 / 127.0.0.2 on the console port; 127.0.0.1:7418 takes only /connect, for access.ts. Anything else is refused
// before access or the console sees it. No request is logged: URLs carry report signatures and connect codes.
// What passes, and what crosses in each direction, is Rattle's to say: rattle/rules/05-http.
import {
  askAfterAccess, askCrossing, askLanGate, askLocalGate, askLocation, isPassedBack, refusalStatus, type Flaw,
} from './rattle-http.ts';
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

const WORDS: Partial<Record<Flaw, string>> = {
  Foreign: 'Refuzat: Host sau Origin străin',
  ForeignHost: 'Refuzat: Host străin',
  ForeignOrigin: 'Refuzat: Origin străin',
  BadPath: 'Cale refuzată',
  UnknownPath: 'Inexistent',
  BadMethod: 'Metodă refuzată',
  ForeignRedirect: 'Refuzat: redirect străin',
  NoConsole: 'Consola nu răspunde',
  NoAccess: 'Accesul nu se poate verifica',
};
const refuse = (res: ServerResponse, flaw: Flaw) => {
  res.writeHead(refusalStatus(flaw), { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(WORDS[flaw] ?? 'Refuzat');
};

// Without an answer from Rattle there is nothing to send, not even a status: the connection closes and nothing goes on. A throw
// in one of these event handlers would end the whole console.
const decided = (res: ServerResponse, work: () => void) => {
  try {
    work();
  } catch (error) {
    console.error(`Gateway: request closed without a decision (${error instanceof Error ? error.name : 'unknown error'})`);
    res.destroy();
  }
};

// Streams the request to the console on a fixed address. Only the body and its type cross: no cookie, credential or
// forwarded header; Host (and Origin for POST) are the console's own, so its guard sees a local request.
const forward = (req: IncomingMessage, res: ServerResponse, isReport: boolean, port: number) => {
  const ip = isReport ? '127.0.0.2' : '127.0.0.1';
  const crossing = askCrossing(req, isReport);
  const headers: OutgoingHttpHeaders = { host: `${ip}:${port}` };
  if (crossing.has_range) headers.range = req.headers.range;
  if (crossing.is_post) {
    headers.origin = `http://${ip}:${port}`;
    if (req.headers['content-type'] !== undefined) headers['content-type'] = req.headers['content-type'];
    if (crossing.has_length) headers['content-length'] = req.headers['content-length'];
  }
  const upstream = request({ host: ip, port, method: req.method, path: req.url, headers }, (answer) => {
    decided(res, () => {
      const out: OutgoingHttpHeaders = { 'cache-control': 'no-store' };
      if (answer.headers.location !== undefined) {
        const location = askLocation(answer.headers.location, `http://127.0.0.2:${port}`, REPORT_HOST);
        if (location === undefined) {
          answer.resume();
          return refuse(res, 'ForeignRedirect');
        }
        out.location = location;
      }
      for (const [name, value] of Object.entries(answer.headers)) if (isPassedBack(name)) out[name] = value;
      res.writeHead(answer.statusCode ?? refusalStatus('NoConsole'), out);
      pipeline(answer, res, () => {});
    });
    if (res.destroyed) answer.destroy();
  });
  upstream.on('error', () => decided(res, () => (res.headersSent ? res.destroy() : refuse(res, 'NoConsole'))));
  if (crossing.is_post) pipeline(req, upstream, () => {});
  else upstream.end();
};

export const localGateway = (access: Access) => (req: IncomingMessage, res: ServerResponse) => decided(res, () => {
  const flaw = askLocalGate(req);
  if (flaw) return refuse(res, flaw);
  access.local(req, res);
});

export const lanGateway = (access: Access, port: number) => (req: IncomingMessage, res: ServerResponse) => decided(res, () => {
  const route = askLanGate(req, CONSOLE_HOST, REPORT_HOST);
  if (route.tag === 'Refused') return refuse(res, route.value);
  // The console checks the signature; the gateway only lets report links through.
  if (route.tag === 'Report') return forward(req, res, true, port);
  access.authorize(req, res).then(
    (ok) => decided(res, () => {
      const next = askAfterAccess(ok, res.headersSent);
      if (next === 'Forward') forward(req, res, false, port);
      else if (next === 'Refuse') refuse(res, 'NoAnswer');
    }),
    () => decided(res, () => (res.headersSent ? res.destroy() : refuse(res, 'NoAccess'))),
  );
});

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
