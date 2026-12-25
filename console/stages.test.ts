// The qualification row of a scenario page in Chromium, offline: render() output served to a routed page, no instance.
// One capsule height, the current stage outlined, the state on its own line, the stage links, no sideways scroll.
//   MSQA_OFFLINE=1 pnpm exec tsx --test console/stages.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { site } from './site.ts';
import { TRIAGE } from './models.ts';
import type { Run } from './store.ts';
import { render, type View } from './views.ts';

const HASH = 'a'.repeat(64);
const LARGE = 'claude-opus-5-5';
const SMALL = 'sub/glm-5.3-flash';
const at = (minute: number) => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
// A run that ends a minute after it starts, so the next stage started at minute + 2 confirms after it.
const run = (path: string, id: string, minute: number, over: Partial<Run>): Run => ({
  id, casePath: path, title: 'Caz', status: 'passed', queuedAt: at(minute), startedAt: at(minute), endedAt: at(minute + 1),
  target: '', hash: HASH, ...over,
});
const large = (path: string, status: Run['status'] = 'passed') => run(path, `${path}-large`, 0, { stage: 'large', model: LARGE, actualModel: LARGE, status });
const small = (path: string, status: Run['status'] = 'passed') => run(path, `${path}-small`, 2, { stage: 'small', model: SMALL, actualModel: SMALL, status });
const e2e = (path: string) => run(path, `${path}-e2e`, 4, { engine: 'playwright', verifyDb: true });

type Fixture = { name: string; playwright: boolean; runs: Run[]; links: string[]; state: string; tone: '--accent' | '--ok' | '--bad' };
const fixture = (name: string, playwright: boolean, build: (path: string) => Run[], state: string, tone: Fixture['tone']): Fixture => {
  const runs = build(`cases/${name}.yaml`); // newest first, as the history comes
  return { name, playwright, runs, links: runs.map(run => `/runs/${encodeURIComponent(run.id)}`).reverse(), state, tone };
};
const fixtures = [
  fixture('never', true, () => [], 'Urmează modelul mare', '--accent'),
  fixture('small-failed', true, path => [small(path, 'failed'), large(path)], 'Eșec la modelul mic', '--bad'),
  fixture('small-running', true, path => [small(path, 'running'), large(path)], 'În curs · modelul mic', '--accent'),
  fixture('playwright-ready', true, path => [small(path), large(path)], 'Urmează E2E', '--accent'),
  fixture('complete', true, path => [e2e(path), small(path), large(path)], 'Complet', '--ok'),
  fixture('visual', false, () => [], 'Urmează modelul mare', '--accent'),
];

const view = (url: URL, item: Fixture, over: Partial<View> = {}): View => {
  const casePath = `cases/${item.name}.yaml`;
  return {
    url, runs: item.runs, models: [LARGE, SMALL], targets: ['wayland'], csrf: 'tok',
    cases: [{ path: casePath, title: `Caz ${item.name}`, tags: [], hash: HASH, playwright: item.playwright }],
    scenario: { casePath, corrections: [], runs: item.runs.map(run => ({ ...run, archived: false, analyses: [] })) },
    ...over,
  };
};

// The scenario page of a fixture, on the test target unless over says otherwise.
const scenario = (name: string, over: Partial<View> = {}) => {
  const item = fixtures.find(item => item.name === name)!;
  const url = new URL('http://console.test/cases?case=' + encodeURIComponent(`cases/${name}.yaml`));
  return render(view(url, item, { targets: [site.testUrl], ...over }));
};
// The "Alte moduri de rulare" form: its hidden fields, each radio's enabled state, the fieldset and the submit.
const modes = (page: string) => {
  const panel = page.match(/<details class="review-request"><summary>Alte moduri de rulare<\/summary>([^]*?)<\/details>/)?.[1];
  if (panel === undefined) return undefined;
  return {
    panel,
    fields: Object.fromEntries([...panel.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(match => [match[1], match[2]])),
    radios: Object.fromEntries([...panel.matchAll(/<input type="radio" name="mode" value="([a-z]+)"([^>]*)>/g)]
      .map(match => [match[1], !/\bdisabled\b/.test(match[2])])),
    fieldsetDisabled: /<fieldset class="run-modes" disabled>/.test(panel),
    submitDisabled: /<button type="submit" class="primary" disabled>/.test(panel),
  };
};

test('the automatic Gemini check is labelled only on eligible scenarios', () => {
  const models = [LARGE, SMALL, TRIAGE];
  const active = scenario('never', { models });
  assert.match(active, /Rulează cu Gemini Decision 2 · Opus 5.5 la respingere/);
  assert.match(modes(active)!.panel, /LLM mare · Gemini Decision 2/);
  assert.doesNotMatch(scenario('visual', { models }), /Gemini Decision/);
});

test('scenario page: other run modes post full, large, small or playwright to /runs on the test target', () => {
  const page = scenario('never');
  const form = modes(page);
  assert.ok(form, 'the details render on an active scenario with the test target');
  assert.match(form.panel, /^\s*<form method="post" action="\/runs">/, 'one native form, outside the stage forms');
  const { requestId, ...fields } = form.fields;
  assert.deepEqual(fields, { csrf: 'tok', casePath: 'cases/never.yaml', model: 'auto', target: site.testUrl, verifyDb: 'true' });
  const ids = [...page.matchAll(/name="requestId" value="([^"]+)"/g)].map(match => match[1]);
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.equal(ids.filter(id => id === requestId).length, 1, 'its requestId is its own');
  assert.match(form.panel, /<fieldset class="run-modes"><legend>[^<]+<\/legend>/);
  assert.match(form.panel, /value="full"[^>]*> Cap-coadă/);
  assert.match(form.panel, /value="large"[^>]*> LLM mare · Claude Opus 5\.5/);
  assert.match(form.panel, /value="small"[^>]*> LLM mic · GLM 5\.3 Flash/);
  assert.match(form.panel, /value="playwright"[^>]*> Playwright E2E/);
  assert.match(form.panel, /<button type="submit" class="primary">[^]*Pornește modul ales<\/button>/);
  assert.deepEqual(form.radios, { full: true, large: true, small: false, playwright: false }, 'small waits for large, E2E for both');
  assert.match(page, /Rulează cu Claude Opus 5\.5<\/button>/, 'the stage launch stays');
  assert.doesNotMatch(page, /<form(?:(?!<\/form>)[^])*<form/, 'no form inside another');
});

test('scenario page: small opens after large, E2E once both passed, the export stays; visual cases have no E2E mode', () => {
  assert.deepEqual(modes(scenario('small-failed'))?.radios, { full: true, large: true, small: true, playwright: false });
  const ready = scenario('playwright-ready');
  assert.deepEqual(modes(ready)?.radios, { full: true, large: true, small: true, playwright: true });
  assert.match(ready, /Exportă \.spec\.mjs<\/a>/);
  assert.deepEqual(modes(scenario('complete'))?.radios, { full: true, large: true, small: true, playwright: true });
  assert.deepEqual(modes(scenario('visual'))?.radios, { full: true, large: true, small: false });
  assert.match(modes(scenario('visual'))!.panel, /vizual/i, 'the note says where a visual case stops');
});

test('scenario page: a busy stage or a missing model disables the modes that need it', () => {
  const busy = modes(scenario('small-running'))!;
  assert.ok(busy.fieldsetDisabled && busy.submitDisabled, 'a queued or running stage blocks every mode');
  const noLarge = modes(scenario('playwright-ready', { models: [SMALL] }))!;
  assert.deepEqual(noLarge.radios, { full: false, large: false, small: true, playwright: true });
  assert.ok(!noLarge.submitDisabled);
  const none = modes(scenario('never', { models: [] }))!;
  assert.deepEqual(none.radios, { full: false, large: false, small: false, playwright: false });
  assert.ok(none.submitDisabled, 'nothing to choose, nothing to submit');
});

test('scenario page: no other run modes without the test target, on a useless or an archived scenario', () => {
  assert.equal(modes(scenario('never', { targets: ['wayland'] })), undefined);
  assert.equal(modes(scenario('never', { useless: new Set(['cases/never.yaml']) })), undefined);
  const archived = { path: 'cases/never.yaml', title: 'Caz', tags: [], hash: HASH, playwright: true, placement: { zone: 'Arhivă', group: '' } };
  assert.equal(modes(scenario('never', { cases: [archived] })), undefined);
});

test('Chromium: the stage capsules share one compact row, the current one outlined, the state under them', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const item = fixtures.find(item => `cases/${item.name}.yaml` === url.searchParams.get('case'));
    if (url.origin !== 'http://console.test' || route.request().method() !== 'GET' || !item) return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(view(url, item)) });
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 375, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const item of fixtures) {
        const where = `${colorScheme} ${width}px ${item.name}`;
        await page.goto('http://console.test/cases?case=' + encodeURIComponent(`cases/${item.name}.yaml`));
        const band = page.locator('.pills.stages');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${where}: no sideways scroll`);
        assert.ok(await band.evaluate(band => band.scrollWidth <= band.clientWidth), `${where}: the row fits its box`);
        if (width < 360) continue; // below 360px the capsules may wrap; only the overflow is checked

        const seen = await band.evaluate(band => {
          // No named helper here: tsx would wrap it in a __name call the page does not have.
          const toneOf = Object.fromEntries(['--accent', '--ok', '--bad'].map(name => {
            const probe = document.createElement('i');
            probe.style.color = `var(${name})`;
            band.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return [name, color];
          }));
          const strong = band.querySelector(':scope > .strong')!;
          const capsules = [...band.querySelectorAll(':scope > :is(.badge, .chip, .tag)')].map(capsule => {
            const box = capsule.getBoundingClientRect();
            const style = getComputedStyle(capsule);
            return {
              text: capsule.textContent!, top: box.top, bottom: box.bottom, height: box.height, current: capsule.hasAttribute('aria-current'),
              font: style.fontSize, weight: style.fontWeight, padding: [style.paddingLeft, style.paddingRight], align: style.alignItems,
              shadow: style.boxShadow, border: [style.borderTopWidth, style.borderTopColor], icon: capsule.querySelector('svg')!.getBoundingClientRect(),
            };
          });
          const style = getComputedStyle(strong);
          return {
            gap: getComputedStyle(band).columnGap, capsules, accent: toneOf['--accent'], toneOf,
            strong: { text: strong.textContent!, top: strong.getBoundingClientRect().top, font: parseFloat(style.fontSize), color: style.color },
            links: [...band.querySelectorAll('a')].map(link => link.getAttribute('href')),
          };
        });

        assert.equal(seen.gap, '4px', `${where}: gap`);
        assert.equal(seen.capsules.length, 3, `${where}: three capsules`);
        if (!item.playwright) assert.match(seen.capsules[2].text, /Vizual AI/, `${where}: the visual tag is the third capsule`);
        assert.deepEqual(seen.links, item.links, `${where}: each run stage links to its run`);
        for (const capsule of seen.capsules) {
          const label = `${where} ${capsule.text.split(' · ')[0]}`;
          assert.ok(Math.abs(capsule.height - 27) <= 1, `${label}: height ${capsule.height}`);
          assert.equal(capsule.top, seen.capsules[0].top, `${label}: same row`);
          assert.deepEqual([capsule.font, capsule.weight], [seen.capsules[0].font, seen.capsules[0].weight], `${label}: same text size`);
          assert.deepEqual(capsule.padding, ['7px', '7px'], `${label}: side padding`);
          assert.equal(capsule.align, 'center', `${label}: centered`);
          assert.deepEqual([capsule.icon.width, capsule.icon.height], [14, 14], `${label}: 14px icon`);
          assert.equal(capsule.shadow, 'none', `${label}: no shadow`);
          assert.deepEqual(capsule.border, ['1px', capsule.current ? seen.accent : 'rgba(0, 0, 0, 0)'], `${label}: outline`);
        }
        assert.equal(seen.capsules.filter(capsule => capsule.current).length, item.state === 'Complet' ? 0 : 1, `${where}: one current stage`);
        assert.equal(seen.strong.text, item.state, `${where}: state`);
        assert.ok(seen.strong.top >= Math.max(...seen.capsules.map(capsule => capsule.bottom)), `${where}: the state sits under the capsules`);
        assert.ok(seen.strong.font >= 12 && seen.strong.font <= 13, `${where}: state font ${seen.strong.font}px`);
        assert.equal(seen.strong.color, seen.toneOf[item.tone], `${where}: state color`);
      }
    }
  }
  assert.deepEqual(errors, []);
});
