// Access gate on loopback with a fake clock. No requests outside the test servers.
//   pnpm exec tsx --test console/access.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Script } from 'node:vm';
import { createAccess } from './access.ts';

const LOCAL_ORIGIN = 'http://127.0.0.1:7418';
const PUBLIC_ORIGIN = 'https://testpigeon.example.test';

const listen = async (t: TestContext, server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const setup = async (t: TestContext) => {
  let clock = Date.parse('2026-12-16T12:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'midscene-gate-'));
  let access = createAccess(dir, () => clock);
  t.after(() => { access.close(); rmSync(dir, { recursive: true }); });
  const restart = () => {
    access.close();
    access = createAccess(dir, () => clock);
  };
  const local = await listen(t, createServer((req, res) => access.local(req, res)));
  const remote = await listen(
    t,
    createServer(async (req, res) => {
      if (await access.authorize(req, res)) res.end('consola');
    }),
  );
  const issue = (headers: Record<string, string> = { origin: LOCAL_ORIGIN }) => fetch(`${local}/connect`, { method: 'POST', headers });
  const link = async () => (await issue()).text();
  const redeem = (link: string, origin = PUBLIC_ORIGIN, cookie = '') =>
    fetch(`${remote}/connect`, { method: 'POST', headers: { origin, cookie, 'content-type': 'text/plain' }, body: new URL(link).hash.slice(1) });
  const open = (cookie?: string) => fetch(`${remote}/runs`, { headers: cookie === undefined ? {} : { cookie } });
  const tick = (ms: number) => {
    clock += ms;
  };
  return { local, remote, issue, link, redeem, open, tick, restart, dir };
};

const cookieOf = (response: Response) => response.headers.getSetCookie()[0]?.split(';')[0];

test('both /connect pages are Romanian, no-store, no-referrer, and their one script is the one the CSP allows', async (t) => {
  const { local, remote } = await setup(t);
  for (const [url, words] of [
    [`${local}/connect`, ['lang="ro"', 'Generează link', 'Copiază linkul', 'Deschide Midscene']],
    [`${remote}/connect`, ['lang="ro"', "history.replaceState(null, '', location.pathname)", "location.replace('/runs')"]],
  ] as const) {
    const response = await fetch(url);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    for (const word of words) assert.ok(html.includes(word), word);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    assert.equal(scripts.length, 1);
    new Script(scripts[0]);
    const hash = createHash('sha256').update(scripts[0]).digest('base64');
    assert.match(response.headers.get('content-security-policy') ?? '', new RegExp(`^default-src 'none'.*script-src 'sha256-${hash.replace(/[+/]/g, '\\$&')}'`));
  }
});

test('one link signs in separate browsers without replacing an active cookie, even after restart', async (t) => {
  const { link, redeem, open, restart, tick, dir } = await setup(t);
  const url = await link();
  assert.match(url, /^https:\/\/testpigeon\.example\.test\/connect#[0-9a-f]{64}$/);

  const first = await redeem(url);
  assert.equal(first.status, 204);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const [setCookie] = first.headers.getSetCookie();
  assert.match(setCookie, /^__Host-msqa=[0-9a-f]{64}; Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000$/);
  const console = await open(cookieOf(first));
  assert.equal(console.status, 200);
  assert.equal(await console.text(), 'consola');

  restart();
  const second = await redeem(url);
  assert.equal(second.status, 204);
  assert.notEqual(cookieOf(first), cookieOf(second));
  const file = join(dir, 'access.sqlite');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const disk = readFileSync(file);
  for (const token of [new URL(url).hash.slice(1), cookieOf(first).split('=')[1], cookieOf(second).split('=')[1]]) {
    assert.equal(disk.includes(token), false);
  }
  tick(2 * 86_400_000);
  restart();
  assert.equal((await redeem(url)).status, 403);
  for (const cookie of [cookieOf(first), cookieOf(second)]) {
    for (const target of [url, PUBLIC_ORIGIN + '/connect', await link()]) {
      const again = await redeem(target, PUBLIC_ORIGIN, cookie);
      assert.equal(again.status, 204);
      assert.equal(again.headers.getSetCookie().length, 0);
    }
    assert.equal((await open(cookie)).status, 200);
  }
});

test('a link expires after 5 minutes and a session after one year', async (t) => {
  const { link, redeem, open, tick } = await setup(t);
  const late = await link();
  tick(5 * 60_000);
  assert.equal((await redeem(late)).status, 403);

  const onTime = await link();
  tick(5 * 60_000 - 1);
  const signedIn = await redeem(onTime);
  assert.equal(signedIn.status, 204);
  const cookie = cookieOf(signedIn);
  tick(365 * 86_400_000 - 1);
  assert.equal((await open(cookie)).status, 200);
  tick(1);
  assert.equal((await open(cookie)).status, 401);
});

test('without a valid session cookie the console answers 401 in Romanian, pointing to the local page', async (t) => {
  const { open } = await setup(t);
  for (const cookie of [undefined, `__Host-msqa=${'a'.repeat(64)}`, 'msqa=x']) {
    const response = await open(cookie);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /^Neautorizat\. .*http:\/\/127\.0\.0\.1:7418\/connect/);
  }
});

test('a foreign or missing Origin makes no link and spends no code', async (t) => {
  const { issue, link, redeem, open } = await setup(t);
  for (const headers of [{ origin: 'http://evil.example' }, { origin: 'http://127.0.0.1:7418.evil.example' }, { origin: 'null' }, {}] as Record<string, string>[]) {
    const response = await issue(headers);
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /connect#/);
  }

  const url = await link();
  for (const origin of ['https://evil.example', LOCAL_ORIGIN, 'http://testpigeon.example.test']) assert.equal((await redeem(url, origin)).status, 403);
  const signedIn = await redeem(url);
  assert.equal(signedIn.status, 204);
  assert.equal((await open(cookieOf(signedIn))).status, 200);
});

test('a body past the limit is refused without reading it all', async (t) => {
  const { remote } = await setup(t);
  const response = await fetch(`${remote}/connect`, { method: 'POST', headers: { origin: PUBLIC_ORIGIN }, body: 'a'.repeat(10_000) });
  assert.equal(response.status, 413);
});

test('at most 20 links are live: a new one drops the oldest', async (t) => {
  const { link, redeem } = await setup(t);
  const urls = [];
  for (let i = 0; i < 21; i++) urls.push(await link());
  assert.equal((await redeem(urls[0])).status, 403);
  assert.equal((await redeem(urls[1])).status, 204);
  assert.equal((await redeem(urls[20])).status, 204);
});

test('only an explicit local POST can revoke sessions and unexpired links', async t => {
  const { local, link, redeem, open, restart } = await setup(t);
  const url = await link();
  const cookie = cookieOf(await redeem(url));
  const endpoint = local + '/connect?revoke=all';
  assert.equal((await fetch(endpoint)).status, 200);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { origin: PUBLIC_ORIGIN } })).status, 403);
  assert.equal((await open(cookie)).status, 200);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { origin: LOCAL_ORIGIN } })).status, 204);
  restart();
  assert.equal((await open(cookie)).status, 401);
  assert.equal((await redeem(url)).status, 403);
  assert.equal((await redeem(await link())).status, 204);
});

test('a full session store never evicts another browser to admit a new one', async t => {
  const { link, redeem, open } = await setup(t);
  const url = await link();
  const first = cookieOf(await redeem(url));
  for (let i = 1; i < 100; i++) assert.equal((await redeem(url)).status, 204);
  assert.equal((await redeem(url)).status, 429);
  assert.equal((await open(first)).status, 200);
  assert.equal((await redeem(url, PUBLIC_ORIGIN, first)).status, 204);
});

test('Chromium opens the permanent local bookmark and two browser profiles keep their cookies across restart', async t => {
  const { local, remote, restart, tick, link } = await setup(t);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const bookmark = LOCAL_ORIGIN + '/connect?open=1';
  const runs = PUBLIC_ORIGIN + '/runs';
  const profile = async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.route('**/*', async route => {
      const request = route.request();
      const { origin, pathname, search } = new URL(request.url());
      const target = origin === LOCAL_ORIGIN ? local : origin === PUBLIC_ORIGIN ? remote : undefined;
      if (!target) return route.abort();
      const headers = await request.allHeaders();
      const response = await fetch(target + pathname + search, {
        method: request.method(), body: request.postData(),
        headers: { origin: headers.origin ?? '', cookie: headers.cookie ?? '' },
      });
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    return page;
  };
  const first = await profile();
  const second = await profile();
  const open = async (page: typeof first, url: string) => {
    await page.goto(url, { waitUntil: 'commit' });
    await page.waitForURL(runs);
    assert.equal(await page.locator('body').innerText(), 'consola');
    const cookies = await page.context().cookies(PUBLIC_ORIGIN);
    assert.equal(cookies.length, 1);
    return cookies[0].value;
  };
  const session = await open(first, bookmark);
  const shared = await link();
  const other = await open(second, shared);
  assert.ok(session !== other);
  tick(6 * 60_000);
  restart();
  assert.ok(await open(first, bookmark) === session);
  assert.ok(await open(second, shared) === other);
  assert.ok(await open(first, PUBLIC_ORIGIN + '/connect') === session);
  assert.ok(await open(second, runs) === other);
});
