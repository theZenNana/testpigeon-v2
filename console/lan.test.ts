// LAN gateway contract, offline: a fake console on 127.0.0.1/127.0.0.2, a fake access and both gateways on loopback
// ports, reached with the Host headers the reverse proxy sends. No LAN address, browser or real access.ts.
//   pnpm exec tsx --test console/lan.test.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import * as Effect from 'effect/Effect';
import { type Access, CONSOLE_HOST, LOCAL_HOST, REPORT_HOST, lanGateway, listen, localGateway } from './lan.ts';

const SIG = 'a'.repeat(64);
const LAN = { host: CONSOLE_HOST, 'x-forwarded-proto': 'https', cookie: 'session=ok' };
const REPORT = { host: REPORT_HOST, 'x-forwarded-proto': 'https' };

type Seen = { ip: string; method: string; url: string; headers: IncomingHttpHeaders; body: string };
type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

const listenOn = async (server: Server, host: string, port: number) => {
  server.listen(port, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
};

const send = (port: number, path: string, headers: Record<string, string>, method = 'GET', body?: string) =>
  new Promise<Answer>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk)).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });

const setup = async (t: TestContext) => {
  const seen: Seen[] = [];
  const calls: string[] = [];
  let port = 0;
  // The console as http.ts answers: pages with CSP and no-store, POST redirects, report links on 127.0.0.2.
  const fakeConsole = () =>
    createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk)).on('end', () => {
        const ip = req.socket.localAddress ?? '';
        seen.push({ ip, method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        const redirect = (location: string) => res.writeHead(303, { location }).end();
        const route = `${ip} ${req.method} ${req.url}`;
        if (route === '127.0.0.1 GET /runs/r1/videos/a.webm')
          return res.writeHead(206, { 'content-range': 'bytes 1-3/8', 'accept-ranges': 'bytes', 'content-length': '3' }).end('123');
        if (route === '127.0.0.1 GET /runs')
          return res
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'", 'cache-control': 'no-store', 'set-cookie': 'leak=1', 'x-internal': 'yes' })
            .end('<p>runs</p>');
        if (route === '127.0.0.1 POST /runs') return redirect('/runs/abc');
        if (route === '127.0.0.1 GET /runs/r1/report') return redirect(`http://127.0.0.2:${port}/report/r1?expires=99&sig=${SIG}`);
        if (route === '127.0.0.1 GET /runs/foreign/report') return redirect('http://evil.example/report/r1?sig=x');
        if (route === '127.0.0.1 GET /runs/relative-proto/report') return redirect('//evil.example/report/r1');
        if (route === '127.0.0.1 GET /runs/https/report') return redirect(`https://127.0.0.2:${port}/report/r1?sig=x`);
        if (route === '127.0.0.1 GET /runs/off-path/report') return redirect(`http://127.0.0.2:${port}/runs?sig=x`);
        if (route === `127.0.0.2 GET /report/r1?expires=99&sig=${SIG}`)
          return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; connect-src data: blob:" }).end('<p>report</p>');
        res.writeHead(404).end();
      });
    });
  const access: Access = {
    local: (req, res) => {
      calls.push(`local ${req.method} ${req.url}`);
      res.end('local');
    },
    authorize: async (req, res) => {
      calls.push(`authorize ${req.method} ${req.url}`);
      if (req.headers['x-break']) throw new Error('store down');
      if (req.headers['x-silent']) return false;
      if (req.url?.startsWith('/connect')) {
        res.writeHead(200).end('connected');
        return false;
      }
      if (req.headers.cookie === 'session=ok') return true;
      res.writeHead(401).end('login');
      return false;
    },
  };

  const pages = fakeConsole();
  const reports = fakeConsole();
  port = await listenOn(pages, '127.0.0.1', 0);
  await listenOn(reports, '127.0.0.2', port);
  const lanServer = createServer(lanGateway(access, port));
  const localServer = createServer(localGateway(access));
  const lanPort = await listenOn(lanServer, '127.0.0.1', 0);
  const localPort = await listenOn(localServer, '127.0.0.1', 0);
  t.after(async () => {
    for (const server of [lanServer, localServer, pages, reports]) {
      server.closeAllConnections();
      server.close();
    }
  });
  return {
    port,
    seen,
    calls,
    lan: (path: string, headers: Record<string, string> = LAN, method?: string, body?: string) => send(lanPort, path, headers, method, body),
    local: (path: string, headers: Record<string, string> = { host: LOCAL_HOST }, method?: string) => send(localPort, path, headers, method),
  };
};

test('a console page passes authorize and streams back with its CSP and no-store, without the console extra headers', async (t) => {
  const { port, seen, calls, lan } = await setup(t);
  const page = await lan('/runs', { ...LAN, authorization: 'Basic eDp5', 'x-forwarded-for': '10.0.0.9', referer: 'https://evil.example/' });
  assert.equal(page.status, 200);
  assert.equal(page.body, '<p>runs</p>');
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['content-security-policy'], "default-src 'none'");
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal(page.headers['x-internal'], undefined);
  assert.deepEqual(calls, ['authorize GET /runs']);

  const [forwarded] = seen;
  assert.equal(forwarded.ip, '127.0.0.1');
  assert.equal(forwarded.headers.host, `127.0.0.1:${port}`);
  for (const name of ['origin', 'cookie', 'authorization', 'x-forwarded-proto', 'x-forwarded-for', 'referer'])
    assert.equal(forwarded.headers[name], undefined, name);
});

test('a console POST streams the form with the console Origin and its type, and keeps the relative redirect', async (t) => {
  const { port, seen, lan } = await setup(t);
  const form = 'csrf=c&requestId=r&casePath=cases%2Fa.yaml';
  const posted = await lan('/runs', { ...LAN, origin: `https://${CONSOLE_HOST}`, 'content-type': 'application/x-www-form-urlencoded' }, 'POST', form);
  assert.equal(posted.status, 303);
  assert.equal(posted.headers.location, '/runs/abc');

  const [forwarded] = seen;
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.body, form);
  assert.equal(forwarded.headers.host, `127.0.0.1:${port}`);
  assert.equal(forwarded.headers.origin, `http://127.0.0.1:${port}`);
  assert.equal(forwarded.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(forwarded.headers['content-length'], String(form.length));
  assert.equal(forwarded.headers.cookie, undefined);
});

test('a report link moves to the report host with its signature and opens there without a session', async (t) => {
  const { port, seen, calls, lan } = await setup(t);
  const redirect = await lan('/runs/r1/report');
  assert.equal(redirect.status, 303);
  const link = new URL(redirect.headers.location ?? '');
  assert.equal(link.href, `https://${REPORT_HOST}/report/r1?expires=99&sig=${SIG}`);

  const report = await lan(link.pathname + link.search, REPORT);
  assert.equal(report.status, 200);
  assert.equal(report.body, '<p>report</p>');
  assert.match(String(report.headers['content-security-policy']), /connect-src data: blob:/);
  assert.equal(report.headers['cache-control'], 'no-store');
  assert.equal(seen[1].ip, '127.0.0.2');
  assert.equal(seen[1].headers.host, `127.0.0.2:${port}`);
  assert.deepEqual(calls, ['authorize GET /runs/r1/report'], 'the report asks for no session');
});

test('a redirect to anything but a relative path or a 127.0.0.2 report link is refused', async (t) => {
  const { lan } = await setup(t);
  for (const id of ['foreign', 'relative-proto', 'https', 'off-path']) {
    const answer = await lan(`/runs/${id}/report`);
    assert.equal(answer.status, 502, id);
    assert.equal(answer.headers.location, undefined, id);
  }
});

test('LAN requests off the contract reach neither access nor the console', async (t) => {
  const { seen, calls, lan } = await setup(t);
  const post = { ...LAN, origin: `https://${CONSOLE_HOST}` };
  const refusals: [string, number, Promise<Answer>][] = [
    ['no x-forwarded-proto', 403, lan('/runs', { host: CONSOLE_HOST, cookie: 'session=ok' })],
    ['plain http', 403, lan('/runs', { ...LAN, 'x-forwarded-proto': 'http' })],
    ['foreign Host', 403, lan('/runs', { ...LAN, host: 'evil.example' })],
    ['Host with a port', 403, lan('/runs', { ...LAN, host: `${CONSOLE_HOST}:443` })],
    ['local Host', 403, lan('/runs', { ...LAN, host: LOCAL_HOST })],
    ['absolute URL', 400, lan('http://127.0.0.1:7417/runs')],
    ['protocol-relative path', 400, lan('//evil.example/runs')],
    ['double slash inside', 400, lan('/runs//x')],
    ['backslash', 400, lan('/runs\\x')],
    ['foreign Origin', 403, lan('/runs', { ...LAN, origin: 'https://evil.example' })],
    ['POST without Origin', 403, lan('/runs', LAN, 'POST', 'a=1')],
    ['POST with the report Origin', 403, lan('/runs', { ...LAN, origin: `https://${REPORT_HOST}` }, 'POST', 'a=1')],
    ['PUT', 405, lan('/runs', post, 'PUT')],
    ['DELETE', 405, lan('/runs', post, 'DELETE')],
    ['POST on the report host', 405, lan(`/report/r1?sig=${SIG}`, { ...REPORT, origin: `https://${REPORT_HOST}` }, 'POST')],
    ['console page on the report host', 404, lan('/runs', REPORT)],
    ['report path with two parts', 404, lan('/report/r1/x', REPORT)],
    ['report path with no slug', 404, lan('/report/', REPORT)],
  ];
  for (const [name, status, answer] of refusals) {
    const { status: got, headers } = await answer;
    assert.equal(got, status, name);
    assert.equal(headers['cache-control'], 'no-store', name);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(seen, []);
});

test('without a session, on /connect or when access fails, authorize answers and the console is not reached', async (t) => {
  const { seen, calls, lan } = await setup(t);
  const anonymous = { host: CONSOLE_HOST, 'x-forwarded-proto': 'https' };
  assert.deepEqual([(await lan('/runs', anonymous)).status, (await lan('/runs', anonymous)).body], [401, 'login']);
  assert.equal((await lan('/connect?code=x', anonymous)).body, 'connected');
  assert.equal((await lan('/connect', { ...anonymous, origin: `https://${CONSOLE_HOST}` }, 'POST', 'code=x')).body, 'connected');
  assert.equal((await lan('/runs', { ...LAN, 'x-break': '1' })).status, 500);
  assert.equal((await lan('/runs', { ...LAN, 'x-silent': '1' })).status, 403, 'false without an answer still refuses');
  assert.deepEqual(calls, ['authorize GET /runs', 'authorize GET /runs', 'authorize GET /connect?code=x', 'authorize POST /connect', 'authorize GET /runs', 'authorize GET /runs']);
  assert.deepEqual(seen, []);
});

test('the local server hands only GET and POST /connect on Host 127.0.0.1:7418 to access.local', async (t) => {
  const { seen, calls, local } = await setup(t);
  assert.equal((await local('/connect?code=x')).body, 'local');
  assert.equal((await local('/connect', { host: LOCAL_HOST, origin: `http://${LOCAL_HOST}` }, 'POST')).body, 'local');
  const refusals: [string, number, Answer][] = [
    ['localhost', 403, await local('/connect', { host: 'localhost:7418' })],
    ['console port', 403, await local('/connect', { host: '127.0.0.1:7417' })],
    ['LAN Host', 403, await local('/connect', { host: CONSOLE_HOST })],
    ['foreign Origin', 403, await local('/connect', { host: LOCAL_HOST, origin: 'https://evil.example' }, 'POST')],
    ['console page', 404, await local('/runs')],
    ['longer path', 404, await local('/connectx')],
    ['PUT', 405, await local('/connect', { host: LOCAL_HOST }, 'PUT')],
  ];
  for (const [name, status, answer] of refusals) assert.equal(answer.status, status, name);
  assert.deepEqual(calls, ['local GET /connect?code=x', 'local POST /connect']);
  assert.deepEqual(seen, []);
});

test('listen closes its server with the scope and fails the scope when the address is not on this machine', async () => {
  const server = createServer((_req, res) => res.end());
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* listen(server, '127.0.0.1', 0);
        assert.ok(server.listening);
      }),
    ),
  );
  assert.equal(server.listening, false);

  // 192.0.2.1 is TEST-NET-1: never assigned here, so the bind fails before any packet leaves.
  const exit = await Effect.runPromiseExit(Effect.scoped(listen(createServer(), '192.0.2.1', 0)));
  assert.equal(exit._tag, 'Failure');
});

test('only an authorized console video GET passes Range and receives the byte headers', async (t) => {
  const { lan, seen } = await setup(t);
  const headers = { ...LAN, range: 'bytes=1-3' };
  const path = '/runs/r1/videos/a.webm';
  assert.equal((await lan(path, { ...headers, cookie: '' })).status, 401);
  assert.equal(seen.length, 0);
  const video = await lan(path, headers);
  assert.equal(video.status, 206);
  assert.equal(video.body, '123');
  assert.equal(video.headers['content-range'], 'bytes 1-3/8');
  assert.equal(video.headers['accept-ranges'], 'bytes');
  assert.equal(seen[0].headers.range, headers.range);
  assert.equal(seen[0].headers.cookie, undefined);
  await lan('/runs', headers);
  await lan('/report/r1', { ...REPORT, range: 'bytes=1-3' });
  assert.equal(seen[1].headers.range, undefined);
  assert.equal(seen[2].headers.range, undefined);
});
