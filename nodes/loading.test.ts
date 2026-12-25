// Loading watch contract, offline: Chromium with page.route and setContent, no app, a 200 ms limit.
//   pnpm exec tsx --test nodes/loading.test.ts
import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type Page } from 'playwright';
import { watchLoading, type SlowLoad } from './loading.ts';

const LIMIT = 200;
const INTERVAL = 20;
const ORIGIN = 'http://app.test';
const RECORD = '/cubes/work%2Ftimesheets/0b9c5f7e-1d2a-4c3b-9e8f-123456789abc?token=re_secret#key';
// PageState while loading: the spinner is an svg beside the title, as in the app's PageState.tsx.
const pageState = (title = 'Loading…', style = '') =>
  `<div data-slot="empty"><div data-slot="empty-title" style="${style}"><span><svg aria-hidden="true" width="24" height="24"></svg>${title}</span></div></div>`;

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());

// A page at ORIGIN + path, answered by page.route, then filled with setContent.
const open = async (t: TestContext, body: string, path = RECORD) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>app</title>' }));
  await page.goto(ORIGIN + path);
  await page.setContent(body);
  return page;
};
const watch = (t: TestContext, page: Page) => {
  const events: SlowLoad[] = [];
  const stop = watchLoading(page, (event) => events.push(event), LIMIT, INTERVAL);
  t.after(stop);
  return { events, stop };
};
// Counts the watch's reads, so a stopped loop shows as a count that no longer moves.
const countReads = (page: Page) => {
  const reads = { count: 0 };
  const real = page.evaluate.bind(page);
  page.evaluate = ((...args: Parameters<typeof real>) => {
    reads.count++;
    return real(...args);
  }) as typeof page.evaluate;
  return reads;
};
const show = (page: Page, body: string) => page.evaluate((html) => (document.body.innerHTML = html), body);

test('a visible loading PageState past the limit is reported once, with the route and nothing of the URL', async (t) => {
  const page = await open(t, pageState());
  const before = Date.now();
  const { events } = watch(t, page);
  await sleep(LIMIT * 4);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.path, '/cubes/work/timesheets');
  assert.ok(event.startedAt >= before && event.startedAt < before + LIMIT, `startedAt ${event.startedAt - before} ms after start`);
  assert.ok(event.elapsedMs >= LIMIT && event.elapsedMs < LIMIT + 10 * INTERVAL, `elapsedMs ${event.elapsedMs}`);
  assert.doesNotMatch(JSON.stringify(event), /token|re_secret|key|0b9c5f7e/);
});

test('each loading title counts: English, Romanian, with an ellipsis or three dots', async (t) => {
  const titles = ['Loading…', 'Se încarcă…', 'Loading...', 'Se încarcă...'];
  const watches = await Promise.all(titles.map(async (title) => watch(t, await open(t, pageState(`  ${title}\n`)))));
  await sleep(LIMIT * 3);
  assert.deepEqual(watches.map(({ events }) => events.length), [1, 1, 1, 1]);
});

test('the route keeps at most /cubes/<pack>/<cube>, drops ids, keys and odd parts, and /pair is never watched', async (t) => {
  const cases: [string, string | null][] = [
    ['/cubes/crm%2Forganizations/0b9c5f7e-1d2a-4c3b-9e8f-123456789abc?q=1#x', '/cubes/crm/organizations'],
    ['/cubes/work/timesheets/new', '/cubes/work/timesheets'],
    ['/cubes/people%2Fion-popescu-1800101/abc', '/cubes/people'],
    ['/cubes/%zz/org_1', '/cubes'],
    ['/settings/api-keys?key=sk-abc123', '/settings'],
    ['/a1b2c3d4-5e6f/x', '/'],
    ['/', '/'],
    ['/pair?token=secret', null],
  ];
  const watches = await Promise.all(cases.map(async ([path]) => watch(t, await open(t, pageState(), path))));
  await sleep(LIMIT * 3);
  assert.deepEqual(
    watches.map(({ events }) => events.map((event) => event.path)),
    cases.map(([, path]) => (path === null ? [] : [path])),
  );
});

test('a load hidden before the limit is not reported; shown again, it starts over', async (t) => {
  const page = await open(t, pageState());
  const { events } = watch(t, page);
  await sleep(LIMIT / 2);
  await show(page, '<p>Timesheets</p>');
  await sleep(LIMIT);
  assert.equal(events.length, 0);
  const shownAgain = Date.now();
  await show(page, pageState());
  await sleep(LIMIT / 2);
  assert.equal(events.length, 0);
  await sleep(LIMIT * 2);
  assert.equal(events.length, 1);
  assert.ok(events[0].startedAt >= shownAgain);
});

test('a URL change, query included, starts the load over and can be reported again', async (t) => {
  const page = await open(t, pageState());
  const { events } = watch(t, page);
  await sleep(LIMIT * 0.6);
  await page.evaluate(() => history.pushState(null, '', '?tab=2'));
  await sleep(LIMIT * 0.6);
  await page.evaluate(() => history.pushState(null, '', '?tab=3'));
  await sleep(LIMIT * 0.6);
  assert.equal(events.length, 0);
  await sleep(LIMIT * 2);
  await page.evaluate(() => history.pushState(null, '', '/cubes/crm%2Fdeals'));
  await sleep(LIMIT * 3);
  assert.deepEqual(events.map((event) => event.path), ['/cubes/work/timesheets', '/cubes/crm/deals']);
});

test('a new document at the same URL is a new load', async (t) => {
  const page = await open(t, pageState());
  const { events } = watch(t, page);
  await sleep(LIMIT * 2);
  await page.reload();
  await page.setContent(pageState());
  await sleep(LIMIT * 3);
  assert.equal(events.length, 2);
  assert.ok(events[1].startedAt > events[0].startedAt + LIMIT);
});

test('a PageState a person cannot see is not reported', async (t) => {
  const hidden = [
    `<div style="display:none">${pageState()}</div>`,
    `<div hidden>${pageState()}</div>`,
    pageState('Loading…', 'visibility:hidden'),
    `<div style="opacity:0">${pageState()}</div>`,
    `<div style="position:absolute;top:-500px">${pageState()}</div>`,
    `<div style="position:absolute;left:200vw">${pageState()}</div>`,
    `<div style="height:0;overflow:hidden">${pageState()}</div>`,
  ];
  const watches = await Promise.all([...hidden, pageState()].map(async (body) => watch(t, await open(t, body))));
  await sleep(LIMIT * 3);
  assert.deepEqual(watches.map(({ events }) => events.length), [...hidden.map(() => 0), 1]);
});

test('chat, generic spinners and other titles are never reported', async (t) => {
  const others = [
    `<aside aria-label="Chat panel" data-companion-skip="">${pageState()}</aside>`,
    '<button disabled>Loading…</button>',
    '<div role="status"><svg aria-hidden="true" width="24" height="24"></svg>Loading…</div>',
    pageState('Se încarcă mesajele…'),
    pageState('Loading… messages'),
    pageState('Nothing here yet'),
  ];
  const watches = await Promise.all([...others, pageState()].map(async (body) => watch(t, await open(t, body))));
  await sleep(LIMIT * 3);
  assert.deepEqual(watches.map(({ events }) => events.length), [...others.map(() => 0), 1]);
});

test('stop is synchronous and idempotent, and no callback follows it, even with a read in flight', async (t) => {
  const page = await open(t, pageState());
  const reads = countReads(page);
  const { events, stop } = watch(t, page);
  await sleep(LIMIT - 4 * INTERVAL);
  // The page's main thread is busy for 400 ms, so the next read waits past the limit; stop comes while it waits.
  await page.evaluate(() => void setTimeout(() => {
    const end = Date.now() + 400;
    while (Date.now() < end);
  }, 0));
  await sleep(100);
  stop();
  stop();
  const count = reads.count;
  await sleep(600);
  assert.equal(events.length, 0);
  assert.equal(reads.count, count);
});

test('the watch stops by itself when the page closes', async (t) => {
  const page = await open(t, pageState());
  const reads = countReads(page);
  const { events } = watch(t, page);
  await sleep(LIMIT / 2);
  await page.close();
  await sleep(4 * INTERVAL);
  const count = reads.count;
  await sleep(LIMIT * 2);
  assert.equal(events.length, 0);
  assert.equal(reads.count, count);
});

test('a callback that throws does not stop the watch or escape it', async (t) => {
  const page = await open(t, pageState());
  const events: SlowLoad[] = [];
  t.after(watchLoading(page, (event) => {
    events.push(event);
    throw new Error('caller failed');
  }, LIMIT, INTERVAL));
  await sleep(LIMIT * 2);
  await page.evaluate(() => history.pushState(null, '', '/team'));
  await sleep(LIMIT * 2);
  assert.deepEqual(events.map((event) => event.path), ['/cubes/work/timesheets', '/team']);
});
