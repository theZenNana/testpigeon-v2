import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render, type View } from './views.ts';
import type { Scenario } from './scenarios.ts';
import { scenarioPage } from './scenario-page.ts';

const hash = 'a'.repeat(64);
const casePath = 'cases/example.yaml';
const view = (over: Partial<View> = {}): View => ({
  url: new URL('http://console.test/cases?case=cases%2Fexample.yaml'),
  runs: [], cases: [{ path: casePath, title: 'Scenariu demonstrativ', hash, tags: ['threads'] }],
  models: [], targets: [], csrf: 'test-csrf', ...over,
});
const run = (over: Partial<Scenario['runs'][number]> = {}): Scenario['runs'][number] => ({
  id: 'run-new', casePath, title: 'Scenariu demonstrativ', hash, status: 'passed',
  queuedAt: '2026-12-17T10:00:00.000Z', archived: false, analyses: [], ...over,
});
const scenario = (over: Partial<Scenario> = {}): Scenario => ({ casePath, runs: [], corrections: [], ...over });

test('empty scenario has explicit history, correction and verification states and a category back link', () => {
  const page = scenarioPage(view(), scenario());
  assert.match(page, /<h1[^>]*>Scenariu demonstrativ<\/h1>/);
  assert.match(page, /href="\/cases\?zone=Aplica%C8%9Bie&#38;group=Threaduri"/);
  assert.match(page, /Aplicație · Threaduri/);
  assert.match(page, /<b>0<\/b> rulări/);
  assert.match(page, /Nicio rulare în istoric/);
  assert.match(page, /Nicio notă de corecție/);
  assert.match(page, /Nicio opinie finalizată/);
  assert.doesNotMatch(page, /<!doctype|<html|<main|<script/);
});

test('all runs include archives, execution models and analyses in supplied newest-first order', () => {
  const page = scenarioPage(view(), scenario({ runs: [
    run({ actualModel: 'actual-model', model: 'requested-model', analyses: [
      { body: 'Analiză recentă', author: 'Analist test', createdAt: '2026-12-17T11:00:00.000Z', videoSec: 12 },
      { body: 'Analiză veche', author: 'Analist test', createdAt: '2026-12-17T10:30:00.000Z' },
    ] }),
    run({ id: 'run-old', hash: 'b'.repeat(64), archived: true, status: 'failed', queuedAt: '2026-12-16T10:00:00.000Z' }),
  ] }));
  assert.match(page, /<b>2<\/b> rulări/);
  assert.match(page, /Arhivată/);
  assert.match(page, /Reușită/);
  assert.match(page, /Picată/);
  assert.match(page, /<time datetime="2026-12-17T10:00:00.000Z">/);
  assert.match(page, /Model efectiv[^]*actual-model/);
  assert.match(page, /Model cerut[^]*requested-model/);
  assert.match(page, /Model efectiv[^]*necunoscut/);
  assert.match(page, /Nicio analiză/);
  assert.ok(page.indexOf('href="/runs/run-new"') < page.indexOf('href="/runs/run-old"'));
  assert.ok(page.indexOf('Analiză recentă') < page.indexOf('Analiză veche'));
});

test('correction authors stay separate from completed reviewers and latest opinions include failures and trace state', () => {
  const reviews: NonNullable<View['reviews']> = new Map([['run-new', [
    { id: 5, runId: 'run-new', model: 'reviewer-a', status: 'error', requestedAt: '2026-12-17T12:00:00Z', body: 'Ultima încercare a eșuat' },
    { id: 4, runId: 'run-new', model: 'reviewer-b', status: 'running', requestedAt: '2026-12-17T11:00:00Z' },
    { id: 3, runId: 'run-new', model: 'reviewer-c', status: 'disputed', requestedAt: '2026-12-17T10:00:00Z', body: 'Opinie distinctă', traceId: 'trace-test' },
    { id: 2, runId: 'run-new', model: 'reviewer-a', status: 'confirmed', requestedAt: '2026-12-17T09:00:00Z', body: 'Opinie înlocuită' },
    { id: 1, runId: 'run-new', model: 'reviewer-d', status: 'queued', requestedAt: '2026-12-17T08:00:00Z' },
  ]]]);
  const page = scenarioPage(view({ reviews }), scenario({ runs: [run()], corrections: [
    { hash, author: 'Autor declarat test', body: 'Corecție recentă', createdAt: '2026-12-17T12:00:00Z' },
    { hash: 'b'.repeat(64), author: 'Autor anterior test', body: 'Corecție veche', createdAt: '2026-12-16T12:00:00Z' },
  ] }));
  const verified = page.match(/<p[^>]*data-reviewers[^>]*>([^]*?)<\/p>/)?.[1];
  assert.ok(verified);
  assert.match(verified, /reviewer-a/);
  assert.match(verified, /reviewer-c/);
  assert.doesNotMatch(verified, /reviewer-b|reviewer-d|Autor declarat test/);
  assert.match(page, /Autor declarat[^]*Autor declarat test/);
  assert.match(page, /Ultima corecție/);
  assert.match(page, /Corecție veche/);
  assert.match(page, /Ultima încercare a eșuat/);
  assert.match(page, /Opinie distinctă/);
  assert.match(page, /trace-test/);
  assert.match(page, /Trace indisponibil/);
  assert.doesNotMatch(page, /Opinie înlocuită/);
});

test('every observed revision transition without notes stays unknown, including returns and the current file', () => {
  const runs = [
    run({ hash, queuedAt: '2026-12-17T12:00:00Z' }),
    run({ id: 'middle', hash: 'b'.repeat(64), queuedAt: '2026-12-17T11:00:00Z' }),
    run({ id: 'first', hash, queuedAt: '2026-12-17T10:00:00Z' }),
  ];
  const page = scenarioPage(view(), scenario({ runs }));
  assert.equal(page.match(/Schimbare fără notă/g)?.length, 2);
  assert.match(page, /Autor necunoscut/);
  assert.equal(scenarioPage(view({ cases: [{ path: casePath, title: 'Test', tags: [], hash: 'c'.repeat(64) }] }),
    scenario({ runs })).match(/Schimbare fără notă/g)?.length, 3);
  const noted = scenarioPage(view(), scenario({ runs, corrections: [
    { hash: 'b'.repeat(64), body: 'Notă pe B', author: 'Autor test', createdAt: '2026-12-17T11:30:00Z' },
  ] }));
  assert.equal(noted.match(/Schimbare fără notă/g)?.length, 1);
  const same = scenarioPage(view(), scenario({ runs: [run(), run({ id: 'same' })] }));
  assert.doesNotMatch(same, /Schimbare fără notă/);
  const unknown = scenarioPage(view(), scenario({ runs: [run({ hash: undefined })] }));
  assert.doesNotMatch(unknown, /Schimbare fără notă/);
});

test('closed correction form sits outside live content with exactly the required fields', () => {
  const page = scenarioPage(view(), scenario());
  const form = page.match(/<details[^>]*>\s*<summary>Adaugă o notă de corecție<\/summary>([^]*?)<\/details>/);
  assert.ok(form);
  assert.doesNotMatch(form[0].split('>')[0], /\bopen\b/);
  assert.ok(page.indexOf(form[0]) > page.lastIndexOf('</div>'), 'form is outside live div');
  assert.match(form[1], /method="post" action="\/cases\/correction"/);
  assert.deepEqual([...form[1].matchAll(/\bname="([^"]+)"/g)].map(match => match[1]), ['csrf', 'casePath', 'hash', 'author', 'body']);
  assert.match(form[1], /name="author"[^>]*maxlength="100"[^>]*required/);
  assert.match(form[1], /name="body"[^>]*maxlength="1200"[^>]*required/);
  assert.match(form[1], /name="hash" value="a{64}"/);
  for (const invalid of ['', 'bad', 'A'.repeat(64), 'a'.repeat(65)]) {
    assert.doesNotMatch(scenarioPage(view({ cases: [{ path: casePath, title: 'Test', tags: [], hash: invalid }] }), scenario()), /<form/);
  }
  assert.doesNotMatch(scenarioPage(view({ cases: [] }), scenario()), /<form/);
  assert.doesNotMatch(scenarioPage(view({ cases: [{ path: casePath, title: 'Test', tags: [], hash, error: 'YAML invalid' }] }), scenario()), /<form/);
  const evalPath = 'cases/eval/example.yaml';
  assert.match(scenarioPage(view({ cases: [{ path: evalPath, title: 'Eval', tags: [], hash, placement: { zone: 'Zona test', group: 'Grup test' } }] }), scenario({ casePath: evalPath })),
    /href="\/cases\?kind=eval&#38;zone=Zona\+test&#38;group=Grup\+test"/);
});

test('a browser case moved by hand to Chat or Evaluri links back to the browser tab, not the eval one', () => {
  for (const zone of ['Chat', 'Evaluri']) {
    const page = scenarioPage(view({ cases: [{ path: casePath, title: 'Test', tags: [], hash, placement: { zone, group: '' } }] }), scenario());
    assert.match(page, new RegExp(`href="/cases\\?kind=browser&#38;zone=${zone}"`));
  }
});

test('untrusted content and URLs are escaped and live stamps track reviews, notes and catalog changes', () => {
  const hostile = '<img src=x onerror="bad()">&\' <script>bad()</script>';
  const path = `cases/${hostile}.yaml`;
  const data = scenario({ casePath: path, runs: [run({ id: hostile, hash: hostile, model: hostile, actualModel: hostile,
    analyses: [{ body: hostile, author: hostile, createdAt: hostile }] })],
    corrections: [{ hash: hostile, author: hostile, body: hostile, createdAt: hostile }] });
  const state = view({ csrf: hostile, cases: [{ path, title: hostile, hash, tags: [], placement: { zone: hostile, group: hostile } }],
    reviews: new Map([[hostile, [{ id: 1, runId: hostile, model: hostile, status: 'error', requestedAt: hostile, body: hostile, traceId: hostile }]]]) });
  const page = scenarioPage(state, data);
  assert.doesNotMatch(page, /<img|<script|<style|\sonerror="|\sonclick=|javascript:/);
  assert.match(page, /&#60;img src=x onerror=&#34;bad\(\)&#34;&#62;&#38;&#39;/);
  assert.ok(page.includes(`href="/runs/${encodeURIComponent(hostile).replaceAll("'", '&#39;')}"`));
  const stamp = (html: string) => html.match(/data-live="([^"]+)"/)?.[1];
  const original = stamp(page);
  assert.ok(original);
  assert.notEqual(stamp(scenarioPage({ ...state, reviews: new Map() }, data)), original);
  assert.notEqual(stamp(scenarioPage(state, { ...data, corrections: [] })), original);
  assert.notEqual(stamp(scenarioPage({ ...state, cases: [{ ...state.cases[0], title: 'Titlu schimbat' }] }, data)), original);
});

const creation = (page: string) => page.match(/<p[^>]*data-recording[^>]*>([^]*?)<\/p>/)?.[1];

test('a first recording that passed on the current YAML shows Reușită din prima right under the summary, linked to its run', () => {
  const page = scenarioPage(view(), scenario({ runs: [run({ id: 'normal' }), run({ id: 'rec-1', recording: true })] }));
  const zone = creation(page);
  assert.ok(zone);
  assert.match(zone, /href="\/runs\/rec-1"[^>]*>[^]*Creare live/);
  assert.match(zone, /Reușită din prima/);
  assert.ok(page.indexOf('class="summary"') < page.indexOf('data-recording'));
  assert.ok(page.indexOf('data-recording') < page.indexOf('scenario-corrections'));
  assert.doesNotMatch(creation(scenarioPage(view(), scenario({ runs: [run()] }))) ?? '', /Creare live/, 'no recording, no zone');
});

test('a failed first recording stays the creation result even when a later, newer attempt passes, archives included', () => {
  const runs = [
    run({ id: 'rec-2', recording: true, queuedAt: '2026-12-17T11:00:00.000Z' }),
    run({ id: 'rec-1', recording: true, status: 'failed', archived: true, hash: undefined }),
  ];
  const zone = creation(scenarioPage(view(), scenario({ runs })));
  assert.ok(zone);
  assert.match(zone, /href="\/runs\/rec-1"/);
  assert.match(zone, /Prima încercare: Picată/);
  assert.doesNotMatch(zone, /Reușită din prima|rec-2/);
});

test('a first recording that passed on another YAML hash names the change and never claims Reușită din prima', () => {
  const other = 'b'.repeat(64);
  const zone = creation(scenarioPage(view(), scenario({ runs: [run({ id: 'rec-1', recording: true, hash: other })] })));
  assert.ok(zone);
  assert.match(zone, /Trecută pe altă versiune/);
  assert.match(zone, new RegExp(`Versiune creare: ${other}`));
  assert.doesNotMatch(zone, /Reușită din prima/);
  const unknown = creation(scenarioPage(view(), scenario({ runs: [run({ id: 'rec-1', recording: true, hash: undefined })] })));
  assert.match(unknown ?? '', /Trecută, versiune neconfirmată/);
  assert.doesNotMatch(unknown ?? '', /Reușită din prima/);
});

test('recording rows in the history say Creare live instead of an unknown model', () => {
  const page = scenarioPage(view(), scenario({ runs: [run({ id: 'rec-1', recording: true }), run({ id: 'normal' })] }));
  const row = (id: string) => page.match(new RegExp(`<article[^>]*aria-label="Rulare ${id}"[^>]*>([^]*?)</article>`))?.[1] ?? '';
  assert.match(row('rec-1'), /Creare live/);
  assert.doesNotMatch(row('rec-1'), /Model efectiv|Model cerut/);
  assert.match(row('normal'), /Model efectiv: necunoscut/);
  assert.doesNotMatch(row('normal'), /Creare live/);
});

test('the run detail header marks a recording as Creare live and a run without DB steps says they were not separate', () => {
  const detail = (over: Partial<Scenario['runs'][number]>, steps: NonNullable<View['steps']>) => render(view({
    url: new URL('http://console.test/runs/rec-1'), runs: [run({ id: 'rec-1', ...over })], steps })).split('<script>')[0];
  const page = detail({ recording: true }, [{ name: 'Save', status: 'passed' }]);
  assert.match(page, /<p class="eyebrow">[^<]*<span[^]*?<span class="tag">Creare live<\/span>[^]*?<\/p>/);
  assert.match(page, /<dt>Verificări DB<\/dt><dd>Pornite · niciun pas DB în rulare<\/dd><dd class="muted">[^<]*niciun pas DB separat în rulare/);
  const plain = detail({}, [{ name: 'app.dbRowExists', status: 'passed', input: JSON.stringify({ cube: 'crm/organizations', match: { name: 'Zorbix' } }) }]);
  assert.doesNotMatch(plain, /Creare live|pas DB separat/);
});

test('current version refreshes independently of the version pinned in the untouched correction form', () => {
  const state = view();
  const original = scenarioPage(state, scenario());
  const changed = scenarioPage({ ...state, cases: [{ ...state.cases[0], hash: 'b'.repeat(64) }] }, scenario());
  assert.match(original, /Versiunea notei: a{64}/);
  assert.match(changed, /Versiune curentă: b{64}/);
  assert.notEqual(original.match(/data-live="([^"]+)"/)?.[1], changed.match(/data-live="([^"]+)"/)?.[1]);
});
