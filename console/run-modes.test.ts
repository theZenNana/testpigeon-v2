// The launch modes on /cases, offline: render() output served to a routed Chromium page, no instance, no server.
// Every list, the root included, is one flat table; the mode radios sit outside the polled region; a launch posts
// the chosen mode, and the small and Playwright modes stay blocked until the case reached their stage.
//   MSQA_OFFLINE=1 node --import tsx --test console/run-modes.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from './store.ts';
import { render, TEST_URL, type View } from './views.ts';

// The staged fixture of stages.test.ts, copied: importing that file would run its test here too.
const HASH = 'a'.repeat(64);
const LARGE = 'claude-opus-5-5';
const SMALL = 'sub/glm-5.3-flash';
const at = (minute: number) => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
const run = (path: string, id: string, minute: number, over: Partial<Run>): Run => ({
  id, casePath: path, title: 'Caz', status: 'passed', queuedAt: at(minute), startedAt: at(minute), endedAt: at(minute + 1),
  target: TEST_URL, hash: HASH, ...over,
});
const large = (path: string) => run(path, `${path}-large`, 0, { stage: 'large', model: LARGE, actualModel: LARGE });
const small = (path: string) => run(path, `${path}-small`, 2, { stage: 'small', model: SMALL, actualModel: SMALL });

// Never run (Aplicație / Setări), large passed (Aplicație / Threaduri), both Midscene stages passed (Motor / Formulare).
const NEVER = 'cases/never.yaml';
const LARGE_DONE = 'cases/large-done.yaml';
const READY = 'cases/ready.yaml';
const cases = [
  { path: NEVER, title: 'Nerulat', tags: ['settings'], hash: HASH, playwright: true },
  { path: LARGE_DONE, title: 'Trecut pe mare', tags: ['sidebar', 'threads'], hash: HASH, playwright: true },
  { path: READY, title: 'Gata de E2E', tags: ['pilot', 'crm'], hash: HASH, playwright: true },
];
const runs = [small(READY), large(READY), large(LARGE_DONE)];
const view = (href: string): View => ({
  url: new URL(href, 'http://console.test'), runs, cases, models: [LARGE, SMALL], targets: [TEST_URL], csrf: 'tok',
});

const rows = (page: string) => [...page.matchAll(/<tr data-search="[^"]*"[^>]*data-path="([^"]+)"/g)].map(([, path]) => path);
const list = (page: string) => /<section id="cases-live"[^]*?<\/section>/.exec(page)?.[0] ?? '';

test('the root and every zone or group filter show one flat table of the matching cases with one shared select and group launch', () => {
  for (const [query, expected] of [['', [NEVER, LARGE_DONE, READY]], ['zone=Aplica%C8%9Bie', [NEVER, LARGE_DONE]], ['group=Threaduri', [LARGE_DONE]], ['zone=Motor&group=Formulare', [READY]]] as const) {
    const live = list(render(view('/cases?' + query)));
    assert.deepEqual(rows(live), [...expected], `${query}: catalog order`);
    assert.doesNotMatch(live, /class="group"|<details|<h[23]>/, `${query}: no zone or subgroup block`);
    assert.equal(live.match(/<table>/g)?.length, 1, `${query}: one table`);
    assert.equal(live.match(/data-select/g)?.length, 1, `${query}: one shared select`);
    assert.match(live, /<div class="flat-tools">\s*<label class="select-all"><input type="checkbox" data-select>[^]*?<\/label>\s*<button [^>]*data-group-run\b/, query);
    assert.equal(live.match(/data-group-run\b/g)?.length, 1, `${query}: one group launch`);
  }
  // The root rows carry their placement instead of sitting in zone blocks.
  const tr = (path: string) => new RegExp(`<tr [^>]*data-path="${path}"[^>]*>`).exec(list(render(view('/cases'))))?.[0] ?? '';
  for (const [path, zone, group] of [[NEVER, 'Aplicație', 'Setări'], [LARGE_DONE, 'Aplicație', 'Threaduri'], [READY, 'Motor', 'Formulare']]) {
    assert.match(tr(path), new RegExp(`\\sdata-zone="${zone}"`), path);
    assert.match(tr(path), new RegExp(`\\sdata-group="${group}"`), path);
  }
});

test('the mode radios sit in fieldset.run-modes outside every polled region: default, full, large, small, playwright', () => {
  const page = render(view('/cases'));
  const fieldset = /<fieldset class="run-modes"[^]*?<\/fieldset>/.exec(page)?.[0] ?? '';
  assert.ok(fieldset, 'one fieldset.run-modes');
  assert.equal(page.match(/<fieldset class="run-modes"/g)?.length, 1);
  // data-run-mode followed by a space or >, so the rows' data-run-model never counts.
  const RADIO = /<input\b[^>]*\bdata-run-mode[\s>][^>]*>?/g;
  assert.doesNotMatch(list(page), RADIO, 'not inside cases-live');
  const radios = [...fieldset.matchAll(RADIO)].map(([tag]) => tag);
  assert.deepEqual(radios.map(tag => /\bvalue="([^"]*)"/.exec(tag)?.[1]), ['', 'full', 'large', 'small', 'playwright']);
  for (const tag of radios) assert.match(tag, /\btype="radio"/);
  assert.deepEqual(radios.map(tag => / checked\b/.test(tag)), [true, false, false, false, false], 'the default mode starts checked');
  assert.equal(page.match(RADIO)?.length, radios.length, 'no mode radio elsewhere on the page');
});

test('a READY row turns auto LLM off so it never repeats Mic, and a queued Playwright full run closes every explicit mode', () => {
  const box = (page: string) => new RegExp(`<input [^>]*name="casePath" value="${READY}"[^>]*>`).exec(list(page))?.[0] ?? '';
  const modes = (tag: string) => /\sdata-modes="([^"]*)"/.exec(tag)?.[1].split(' ').filter(Boolean);
  const ready = box(render(view('/cases')));
  assert.match(ready, /\sdata-available="false"/, 'auto LLM would run the small stage again');
  for (const value of ['small', 'full', 'playwright']) assert.ok(modes(ready)?.includes(value), `${value} stays explicit`);

  const queued = run(READY, 'ready-pw', 4, { status: 'queued', engine: 'playwright', mode: 'full', startedAt: undefined, endedAt: undefined });
  const page = render({ ...view('/cases'), runs: [queued, ...runs] });
  assert.match(box(page), /\sdata-available="false"/);
  assert.deepEqual(modes(box(page)), [], 'no explicit mode while Playwright waits');
  assert.equal(/Rulează E2E · (\d+) pregătite/.exec(page)?.[1], '0');
});

test('Chromium: the modes post the real /runs shape from a row and from the selection, block early stages, fit 375 and 1366', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const posted: { path: string; form: URLSearchParams }[] = [];
  const base = 'http://console.test';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (route.request().method() === 'POST') {
      posted.push({ path: url.pathname, form: new URLSearchParams(route.request().postData()!) });
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(view(url.href)) });
  });
  const launch = async (button: ReturnType<typeof page.locator>) => {
    const before = posted.length;
    const sent = page.waitForResponse(response => response.request().method() === 'POST');
    await button.click();
    await sent;
    assert.equal(posted.length, before + 1, 'one POST per launch');
    assert.equal(posted.at(-1)!.path, '/runs');
    return posted.at(-1)!.form;
  };
  const mode = (value: string) => page.locator(`fieldset.run-modes input[data-run-mode][value="${value}"]`);
  const neverRow = page.locator(`tr[data-path="${NEVER}"]`);
  const neverBox = neverRow.locator('input[form=batch][name=casePath]');
  const quick = neverRow.locator('[data-case-run]');
  const runSelection = page.locator('#batch .primary');
  const batchSubmit = page.locator('[data-batch-submit]');
  const fullShape = (form: URLSearchParams, paths: string[]) => {
    assert.deepEqual(form.getAll('casePath'), paths);
    assert.deepEqual(form.getAll('mode'), ['full']);
    assert.deepEqual(form.getAll('model'), ['auto']);
    assert.deepEqual(form.getAll('target'), [TEST_URL]);
    assert.deepEqual(form.getAll('verifyDb'), ['true']);
    assert.equal(form.has('engine'), false, 'full mode sends no engine');
    assert.equal(form.get('csrf'), 'tok');
  };
  const fits = async (where: string) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${where}: no sideways scroll`);
    assert.ok(await page.locator('fieldset.run-modes').evaluate(box => box.scrollWidth <= box.clientWidth
      && box.getBoundingClientRect().right <= innerWidth), `${where}: the modes fit`);
  };

  for (const width of [375, 1366]) {
    await page.setViewportSize({ width, height: 900 });
    for (const query of ['', '?zone=Aplica%C8%9Bie']) {
      await page.goto(base + '/cases' + query);
      await fits(`${width}px /cases${query}`);
      assert.equal(await page.locator('#cases-live :is(.group, details), [data-expand]').count(), 0, `/cases${query}: no group`);
    }
  }
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(base + '/cases?zone=Aplica%C8%9Bie');
  assert.equal(await page.locator('fieldset.run-modes').evaluate(box => box.closest('[data-live]')), null, 'outside the polled regions');
  assert.ok(await mode('').isChecked(), 'the default mode starts checked');

  // The shared select ticks exactly the filtered cases.
  await page.locator('.select-all [data-select]').check();
  assert.deepEqual(await page.locator('[name=casePath]:checked').evaluateAll(boxes => boxes.map(box => (box as HTMLInputElement).value)), [NEVER, LARGE_DONE]);
  await page.locator('.select-all [data-select]').uncheck();

  // Small and Playwright on a case that never ran: the row, the selection and the top submit stay disabled. The full
  // launch of the whole selection from the top submit right after must be the only new POST.
  await neverBox.check();
  const before = posted.length;
  for (const value of ['small', 'playwright']) {
    if (await mode(value).isEnabled()) await mode(value).check();
    else assert.equal(await mode(value).isChecked(), false, `${value}: a disabled mode stays unchecked`);
    assert.ok(await quick.isDisabled(), `${value}: the row launch is disabled`);
    assert.ok(await runSelection.isDisabled(), `${value}: the selection launch is disabled`);
    assert.ok(await batchSubmit.isDisabled(), `${value}: the top submit is disabled`);
  }
  await mode('full').check();
  await page.locator('.select-all [data-select]').check();
  fullShape(await launch(batchSubmit), [NEVER, LARGE_DONE]);
  assert.equal(posted.length, before + 1, 'small and Playwright posted nothing before eligibility');

  // The row's own launch goes through #quick-run with the same full shape.
  await page.locator('.select-all [data-select]').uncheck();
  fullShape(await launch(quick), [NEVER]);
  assert.deepEqual(errors, []);
});
