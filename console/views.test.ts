// render() on fixed views: the pages, the query filters, the re-run dialog, the capture gallery, the history-only
// pages without targets, and hostile data in every field.
//   pnpm exec tsx --test console/views.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { snapshotHistory, stageModel, type Review, type Run } from './store.ts';
import { renderRerun, render, TEST_URL, type View } from './views.ts';
import { executionModel, REVIEW_MODELS, modelLabel } from './models.ts';

const run = (over: Partial<Run> = {}): Run => ({
  id: 'r1',
  casePath: 'cases/01-org-and-contact.yaml',
  title: 'Organizație și contact',
  status: 'passed',
  queuedAt: '2026-12-16T10:00:00.000Z',
  startedAt: '2026-12-16T10:00:02.000Z',
  endedAt: '2026-12-16T10:01:07.000Z',
  durationMs: 65_000,
  model: 'sub/glm-5.3-flash',
  target: '',
  hash: 'h1',
  report: '/abs/midscene_run/report/r1.html',
  ...over,
});

const view = (path: string, over: Partial<View> = {}): View => ({
  url: new URL(path, 'http://console.test'),
  runs: [run()],
  cases: [{ path: 'cases/01-org-and-contact.yaml', title: 'Organizație și contact', tags: ['crm'], hash: 'h1' }],
  models: ['sub/glm-5.3-flash'],
  targets: ['wayland'],
  csrf: 'tok',
  ...over,
});

test('/runs lists the history with status, duration and the report in a new tab', () => {
  for (const path of ['/runs']) {
    const page = render(view(path));
    assert.match(page, /<html lang="ro">/);
    assert.match(page, /<a href="\/runs" aria-current="page"><svg[^]*?<\/svg>Rulări<b/);
    assert.match(page, /Reușită/);
    assert.match(page, /1 min 05 s/);
    assert.match(page, /href="\/runs\/r1\/report" target="_blank" rel="noopener noreferrer"/);
    assert.match(page, /<time datetime="2026-12-16T10:00:02.000Z">/);
    // The run in progress has its own chip, even with none running; queued alone stays under Active.
    assert.match(page, /<a class="chip s-running" href="\/runs\?status=running"><b>0<\/b> Rulează<\/a>/);
    assert.doesNotMatch(page, /chip s-queued/);
  }
});

test('a browser test past one minute is marked in red, finished or running; an evaluation and a minute sharp are not', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const runs = [
    run({ id: 'late', durationMs: 60_001 }),
    run({ id: 'sharp', durationMs: 60_000 }),
    run({ id: 'stuck', status: 'running', startedAt: ago(90_000), endedAt: undefined, durationMs: undefined }),
    run({ id: 'fresh', status: 'running', target: 'wayland', startedAt: ago(5_000), endedAt: undefined, durationMs: undefined }),
    run({ id: 'eval', casePath: 'cases/eval/chat/ask.yaml', durationMs: 600_000 }),
  ];
  const page = render(view('/runs', { runs }));
  assert.match(page, /callout bad" role="status"><strong>Avem o problemă: 2 rulări au ținut peste 1 minut\./);
  assert.match(page, /chip s-slow" href="\/runs\?status=slow"><b>2<\/b>/);
  assert.equal(page.match(/badge slow/g)?.length, 2);
  const only = render(view('/runs?status=slow', { runs }));
  assert.deepEqual([...only.matchAll(/data-href="\/runs\/(\w+)"/g)].map(([, id]) => id).sort(), ['late', 'stuck']);
  assert.match(render(view('/runs/late', { runs })), /badge slow/);
  assert.doesNotMatch(render(view('/runs', { runs: [runs[1]!] })), /badge slow|Avem o problemă|s-slow"/);
});

test('case, model and target filters in the query narrow the table; status chips count the rest', () => {
  const runs = [
    run({ id: 'a', model: 'm1' }),
    run({ id: 'b', model: 'm2', status: 'failed', target: 'wayland' }),
    run({ id: 'c', model: 'm1', status: 'failed', queuedAt: '2026-12-16T11:00:00.000Z' }),
  ];
  const byModel = render(view('/runs?model=m1', { runs, models: ['m1', 'm2'] }));
  assert.match(byModel, /href="\/runs\/a"/);
  assert.match(byModel, /href="\/runs\/c"/);
  assert.doesNotMatch(byModel, /href="\/runs\/b"/);
  assert.match(byModel, /<b>2<\/b> Toate/);
  assert.match(byModel, /<b>1<\/b> Picate/);
  assert.match(byModel, /href="\/runs\?model=m1&#38;status=failed"/);
  assert.ok(byModel.indexOf('href="/runs/c"') < byModel.indexOf('href="/runs/a"'), 'newest first');

  const failed = render(view('/runs?model=m1&status=failed', { runs, models: ['m1', 'm2'] }));
  assert.match(failed, /href="\/runs\/c"/);
  assert.doesNotMatch(failed, /href="\/runs\/a"/);
  assert.match(failed, /<input type="hidden" name="status" value="failed">/);

  const auto = render(view('/runs?target=%40auto', { runs }));
  assert.doesNotMatch(auto, /href="\/runs\/b"/);
  assert.match(auto, /<option value="@auto" selected>Auto<\/option>/);

  const byCase = render(view('/runs?case=cases%2Fother.yaml', { runs }));
  assert.match(byCase, /Nicio rulare pentru filtrele alese/);
});

test('a run page shows the steps, the first failed one, warnings and durations', () => {
  const failing = run({
    status: 'failed',
    error: 'Butonul Save lipsește',
    warnings: ['Modelul a răspuns lent'],
    steps: [
      { name: 'Deschide formularul', status: 'passed', durationMs: 1200 },
      { name: 'Salvează', status: 'failed', durationMs: 300, error: 'Butonul Save lipsește' },
      { name: 'Verifică', status: 'failed' },
    ],
  });
  const page = render(view('/runs/r1', { runs: [failing] }));
  assert.match(page, /Primul pas picat: <a href="#step-2">Salvează<\/a>/);
  assert.equal(page.match(/class="first-failed"/g)?.length, 1);
  assert.match(page, /Modelul a răspuns lent/);
  assert.match(page, /1,2 s/);
  assert.match(page, /300 ms/);
  assert.match(page, /href="\/runs\/r1\/report" target="_blank" rel="noopener noreferrer"/);
  assert.match(render(view('/runs/nope')), /Rularea nu există/);
});

test('a run page links only the report filename and keeps the button, both to the console route', () => {
  const page = render(view('/runs/a%2Fb', { runs: [run({ id: 'a/b', report: '/home/FixtureQa/run/report/r<1>&"x".html' })] }));
  assert.match(page, /<dt>Fișier raport<\/dt><dd><a href="\/runs\/a%2Fb\/report" target="_blank" rel="noopener noreferrer"><code>r&#60;1&#62;&#38;&#34;x&#34;\.html<\/code><\/a><\/dd>/);
  assert.match(page, /<a class="button [^"]*" href="\/runs\/a%2Fb\/report" target="_blank" rel="noopener noreferrer"><span>Raport <span class="long">Midscene<\/span><\/span>/);
  assert.doesNotMatch(page, /file:|\/home\//);

  const none = render(view('/runs/r1', { runs: [run({ report: undefined })] }));
  assert.doesNotMatch(none, /Fișier raport|\/report"/);
});

test('old diagnostics hide home paths and keep the full stack behind the first line', () => {
  const error = 'Save failed\n    at /home/FixtureQa/project/save.ts:9\n' + 'x'.repeat(2200) + ' end';
  const runs = [run({ status: 'failed', error, warnings: ['/home/FixtureQa/test.log'], steps: [{ name: 'Save', status: 'failed', error }] })];
  for (const path of ['/', '/runs', '/runs/r1']) {
    const page = render(view(path, { runs }));
    assert.doesNotMatch(page, /\/home\//);
    assert.match(page, /save\.ts:9/);
    if (path === '/runs/r1') {
      assert.match(page, /<p>Save failed<\/p>\s*<details><summary>Eroare completă<\/summary><pre>Save failed\n    at save\.ts:9\nx{2200} end<\/pre><\/details>/);
    }
  }
});

test('the first failed step box shows the values line of a got/expected error; other errors keep one line', () => {
  const error = 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n    at check (/home/FixtureQa/x.ts:4:2)\n20 !== 21';
  const failing = (text: string) => render(view('/runs/r1', { runs: [run({ status: 'failed', steps: [{ name: 'Totalul', status: 'failed', error: text }] })] }));
  assert.match(failing(error), /<p>AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:<\/p><p>20 !== 21<\/p>\s*<details><summary>Eroare completă/);
  assert.match(failing('Save failed\nsecond line'), /<p>Save failed<\/p>\s*<details>/);
  assert.match(failing('expected /team, got /login'), /<p>expected \/team, got \/login<\/p>\s*<\/div>/, 'one line, nothing folded');
});

test('a run page puts the newest analysis under the title, the older ones folded, before the error and the media', () => {
  const analyses = [
    { body: 'Save nu răspunde.\nFormularul rămâne deschis.', author: 'QA bot', createdAt: '2026-12-17T09:00:00.000Z', videoSec: 24 },
    { body: 'A doua trecere', author: 'Ana', createdAt: '2026-12-16T09:00:00.000Z', videoSec: 75.6 },
    { body: 'Prima trecere', author: 'Ana', createdAt: '2026-12-15T09:00:00.000Z' },
  ];
  const videos = [{ file: 'a.webm', size: 1 }];
  const failing = run({ status: 'failed', error: 'Butonul Save lipsește' });
  const page = render(view('/runs/r1', { runs: [failing], analyses, videos })).split('<script>')[0];
  const box = /<section id="analysis-live" class="analysis" data-live="[0-9a-f]{12}" aria-label="Analiză">[^]*?<\/section>/.exec(page)?.[0] ?? '';
  assert.ok(page.indexOf('<h1>') < page.indexOf('id="analysis-live"'));
  assert.ok(page.indexOf('id="analysis-live"') < page.indexOf('class="callout bad run-error"'), 'before the error');
  assert.ok(page.indexOf('id="analysis-live"') < page.indexOf('id="media"'), 'before the media');
  assert.match(box, /<h2>Analiză<\/h2><div class="analysis-entry">\s*<p class="analysis-body">Save nu răspunde\.\nFormularul rămâne deschis\.<\/p>/);
  assert.match(box, /<p class="analysis-meta">QA bot · <time datetime="2026-12-17T09:00:00.000Z">[^<]+<\/time> · <a href="#video" data-seek="24">Vezi în film la 0:24<\/a><\/p>/);
  const older = box.slice(box.indexOf('<details>'));
  assert.match(older, /^<details><summary>2 analize anterioare<\/summary>/);
  assert.ok(older.indexOf('A doua trecere') < older.indexOf('Prima trecere'), 'in the caller\'s order');
  assert.match(older, /data-seek="75.6">Vezi în film la 1:15<\/a>/);
  assert.doesNotMatch(older, /Save nu răspunde/, 'the newest shows once, outside');
  assert.equal(box.match(/data-seek=/g)?.length, 2, 'no link without videoSec');

  const stamp = (html: string, id: string) => new RegExp(`id="${id}"[^>]*data-live="([^"]+)"`).exec(html)?.[1];
  const next = render(view('/runs/r1', { runs: [failing], analyses: analyses.slice(1), videos }));
  assert.notEqual(stamp(next, 'analysis-live'), stamp(page, 'analysis-live'), 'a new analysis swaps the box');
  assert.equal(stamp(next, 'run-live'), stamp(page, 'run-live'), 'and leaves the run alone');
});

test('the seek link shows second zero and needs exactly one film; without analyses the box is a quiet label', () => {
  const analyses = [{ body: 'Eroarea apare imediat', author: 'QA bot', createdAt: '2026-12-17T09:00:00.000Z', videoSec: 0 }];
  const one = [{ file: 'a.webm', size: 1 }];
  assert.match(render(view('/runs/r1', { analyses, videos: one })), /<a href="#video" data-seek="0">Vezi în film la 0:00<\/a>/);
  for (const videos of [undefined, [], [...one, { file: 'b.webm', size: 2 }]]) {
    const page = render(view('/runs/r1', { analyses, videos })).split('<script>')[0];
    assert.match(page, /Eroarea apare imediat/);
    assert.doesNotMatch(page, /data-seek|Vezi în film/, `${videos?.length ?? 'no'} films`);
  }
  const empty = render(view('/runs/r1')).split('<script>')[0];
  assert.match(empty, /<section id="analysis-live" class="analysis" data-live="[0-9a-f]{12}" aria-label="Analiză">\s*<p class="muted">Analiză la cerere<\/p>\s*<\/section>/);
  assert.doesNotMatch(empty, /<h2>Analiză<\/h2>|class="analysis-entry"/);
});

test('hostile analysis text and author come out escaped', () => {
  const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
  const page = render(view('/runs/r1', { analyses: [{ body: evil, author: evil, createdAt: evil, videoSec: 3 }], videos: [{ file: 'a.webm', size: 1 }] }));
  assert.equal(page.match(/<script/g)?.length, 1);
  assert.ok(!page.includes(evil));
  assert.equal(page.match(/<p class="analysis-body">&#60;script&#62;alert\(1\)&#60;\/script&#62;&#60;img src=x onerror=alert\(2\)&#62;&#34;&#39;&#38;<\/p>/g)?.length, 1);
  assert.match(page, /<p class="analysis-meta">&#60;script&#62;[^<]*· &#60;script&#62;[^<]* · <a href="#video" data-seek="3">/, 'author and an unreadable date');
});

test('the re-run dialog uses the saved model, keeps the target and flags changed YAML', () => {
  const options = { models: ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna'], targets: ['wayland', 'headless'] };
  const same = render(view('/runs/r1', { ...options, defaultModel: 'sub/glm-5.3-flash', runs: [run({ model: 'sub/gpt-5.6-luna', target: 'wayland' })] }));
  assert.match(same, /<form method="post" action="\/runs\/r1\/rerun">/);
  assert.match(same, /name="parentId" value="r1"/);
  assert.match(same, /name="casePath" value="cases\/01-org-and-contact.yaml"/);
  assert.match(same, /name="model" value="sub\/glm-5.3-flash"/);
  assert.doesNotMatch(same, /<select name="model"/);
  assert.match(same, /<option value="wayland" selected>/);
  assert.doesNotMatch(same, /YAML-ul cazului s-a schimbat/);

  const stale = render(view('/runs/r1', { ...options, runs: [run({ model: 'sub/old', hash: 'h0' })] }));
  assert.match(stale, /YAML-ul cazului s-a schimbat/);
  assert.match(stale, /Reluarea folosește setările curente ale cazului/);
});

test('on app-test launch forms keep the exact target and cannot override saved models', () => {
  const url = 'https://app-test.example.test';
  const single = { targets: [url], models: ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna'] };
  const cases = render(view('/cases', single));
  const rerun = render(view('/runs/r1', { ...single, runs: [run({ model: 'sub/glm-5.3-flash', target: url })] }));
  assert.match(cases, /<button type="submit" class="primary">Rulează selecția<\/button>/);
  assert.match(cases, /name="model" value="auto"/);
  assert.match(rerun, /<form method="post" action="\/runs\/r1\/rerun">/);
  assert.match(rerun, /name="model" value="sub\/gpt-5.6-luna"/);
  assert.match(render(view('/runs', single)), />Reia acum<\/button>/);
  for (const page of [cases, rerun]) {
    assert.ok(page.includes('name="target"'));
    assert.match(page, /<input type="hidden" name="target" value="https:\/\/app-test\.example\.test">/);
    assert.match(page, /<span class="strong">app-test<\/span><span>Testele rulează pe rând și pot modifica datele existente\.<\/span>/);
    assert.doesNotMatch(page, /<option value="">Auto|Alege modelul/);
  }

  // Retired historical models do not override the current case settings.
  const noLuna = render(view('/cases', { ...single, models: ['sub/glm-5.3-flash'] }));
  const old = render(view('/runs/r1', { ...single, runs: [run({ model: 'sub/old', target: 'wayland' })] }));
  const none = render(view('/runs/r1', { ...single, runs: [run({ model: undefined })] }));
  for (const page of [noLuna, old, none]) {
    assert.doesNotMatch(page, /<select name="model"/);
  }
  assert.match(old, /Ținta anterioară, wayland, nu mai e disponibilă\. Reluarea pornește pe app-test\./);

  // Another single target keeps Auto and the first model.
  const other = render(view('/cases', { models: ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna'] }));
  assert.match(other, /<option value="" selected>Auto<\/option><option value="wayland">/);
  assert.match(other, /name="model" value="auto"/);
  assert.doesNotMatch(other, /app-test|Alege modelul|pe rând/);
});

test('cases page: search and zone in the query, one form that posts the selected casePath values', () => {
  const cases = [
    { path: 'cases/01-org.yaml', title: 'Organizație și contact', tags: ['crm', 'writes'], hash: 'h1' },
    { path: 'cases/03-settings.yaml', title: 'Setări profil', tags: ['settings'], hash: 'h3' },
    { path: 'cases/bad.yaml', title: 'Stricat', tags: [], hash: 'h4', error: 'bad indentation' },
  ];
  const page = render(view('/cases', { cases }));
  assert.match(page, /<a href="\/cases" aria-current="page"><svg[^]*?<\/svg>Scenarii<b/);
  assert.match(page, /<form method="post" action="\/runs" id="batch">/);
  assert.match(page, /name="csrf" value="tok"/);
  assert.match(page, /name="casePath" value="cases\/01-org.yaml"/);
  assert.match(page, /name="casePath" value="cases\/bad.yaml" id="case-\d+" aria-label="Selectează Stricat" disabled/);
  assert.match(page, /YAML invalid: bad indentation/);
  const ids = [...page.matchAll(/name="requestId" value="([0-9a-f-]{36})"/g)].map((match) => match[1]);
  assert.ok(ids.length > 0 && new Set(ids).size === ids.length, 'one fresh requestId per form');

  const search = render(view('/cases?q=SET%C4%82RI', { cases }));
  assert.match(search, />1 din 3 cazuri<\/p>/);
  assert.match(search, /value="cases\/03-settings.yaml"/);
  assert.match(search, /data-search-cases name="q" value="SETĂRI"/);
  assert.match(search, /data-search="setări profil/);
  const tagged = render(view('/cases?zone=Negrupate', { cases }));
  assert.match(tagged, />2 din 3 cazuri<\/p>/);
  assert.match(tagged, /value="cases\/01-org.yaml"/);
  assert.doesNotMatch(tagged, /value="cases\/03-settings.yaml"/);
});

test('empty Inutile shows a plain sidebar count and dedicated subtitle', () => {
  const page = render(view('/cases?useless=1'));
  assert.match(page, /Inutile<b class="">0<\/b>/);
  assert.match(page, />0 cazuri marcate ca inutile<\/p>/);
  assert.doesNotMatch(page, /Bifează unul/);
});

const listOf = (page: string) => /<section id="cases-live"[^]*?<\/section>/.exec(page)?.[0] ?? '';
// The only list shape: one .flat-tools with the select-all then the group launch, one table, no zone or subgroup block.
const flatList = (page: string, label: string) => {
  const live = listOf(page);
  assert.doesNotMatch(live, /class="group"|<details|<summary|<h[23]>/, `${label}: no zone or subgroup block`);
  assert.doesNotMatch(page.split('<script>')[0], /data-expand/, `${label}: nothing to expand`);
  assert.equal(live.match(/<table>/g)?.length, 1, `${label}: one table`);
  const tools = live.match(/<div class="flat-tools">[^]*?<\/div>/g) ?? [];
  assert.equal(tools.length, 1, `${label}: one .flat-tools`);
  assert.match(tools[0], /^<div class="flat-tools">\s*<label class="select-all"><input type="checkbox" data-select> Selectează toate cazurile afișate<\/label>\s*<button type="button" class="small quick" form="quick-run" data-group-run\b/, `${label}: select-all, then the group launch`);
  assert.equal(live.match(/data-select\b/g)?.length, 1, `${label}: one select`);
  assert.equal(live.match(/data-group-run\b/g)?.length, 1, `${label}: one group launch`);
};
// Each row's path and placement from its tr, in page order; the values stay escaped as in the HTML.
const placements = (page: string) => [...listOf(page).matchAll(/<tr [^>]*data-search="[^>]*>/g)].map(([tag]) => {
  const attr = (name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  const group = attr('data-group');
  return [attr('data-path'), group ? `${attr('data-zone')} / ${group}` : attr('data-zone')];
});

test('cases page places each case by tag on its row: Aplicație and Motor subgroups, Negrupate, all in one table in catalog order', () => {
  const cases = [
    { path: 'cases/00-loose.yaml', title: 'Fără zonă', tags: ['misc'], hash: 'h0' },
    { path: 'cases/01-org.yaml', title: 'Organizație', tags: ['pilot', 'crm'], hash: 'h1' },
    { path: 'cases/02-list.yaml', title: 'Listă facturi', tags: ['pilot', 'invoicing', 'visual'], hash: 'h2' },
    { path: 'cases/34-link.yaml', title: 'Legătură', tags: ['pilot', 'crm', 'relations'], hash: 'h34' },
    { path: 'cases/04-nav.yaml', title: 'Navigare setări', tags: ['sidebar', 'settings'], hash: 'h4' },
    { path: 'cases/05-thread.yaml', title: 'Thread nou', tags: ['sidebar', 'threads'], hash: 'h5' },
    { path: 'cases/16-collapse.yaml', title: 'Restrânge bara', tags: ['sidebar', 'shell'], hash: 'h16' },
    { path: 'cases/17-inbox.yaml', title: 'Inbox', tags: ['sidebar', 'messages'], hash: 'h17' },
    { path: 'cases/21-today.yaml', title: 'Today', tags: ['sidebar', 'team'], hash: 'h21' },
    { path: 'cases/24-access.yaml', title: 'Acces', tags: ['settings', 'access'], hash: 'h24' },
  ];
  const page = render(view('/cases', { cases }));
  flatList(page, '/cases');
  assert.deepEqual(placements(page), [
    ['cases/00-loose.yaml', 'Negrupate'],
    ['cases/01-org.yaml', 'Motor / Formulare'],
    ['cases/02-list.yaml', 'Motor / Liste'],
    ['cases/34-link.yaml', 'Motor / Relații și ștergere'],
    ['cases/04-nav.yaml', 'Aplicație / Setări'], // settings wins over sidebar
    ['cases/05-thread.yaml', 'Aplicație / Threaduri'],
    ['cases/16-collapse.yaml', 'Aplicație / Bară laterală'], // sidebar alone
    ['cases/17-inbox.yaml', 'Aplicație / Mesaje'],
    ['cases/21-today.yaml', 'Aplicație / Astăzi'],
    ['cases/24-access.yaml', 'Aplicație / Setări'],
  ]);
  assert.deepEqual(boxes(page), cases.map(entry => entry.path), 'catalog order, not zone order');
  assert.match(page, /data-group-run>\s*<svg[^]*?<\/svg>Rulează <span data-size>10<\/span>/);

  const ids = [...page.matchAll(/name="casePath" value="[^"]+" id="(case-\d+)"/g)].map((match) => match[1]);
  assert.equal(ids.length, cases.length);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  for (const id of ids) assert.match(page, new RegExp(`id="${id}" aria-label="Selectează [^"]+"`));
});

test('cases page: zona: and grup: tags place a case before the rules and stay hidden; a saved placement wins over both', () => {
  const cases = [
    { path: 'cases/40-x.yaml', title: 'Etichetat', tags: ['settings', 'zona: Facturi ', 'grup:Liste', 'invoicing'], hash: 'h40' },
    { path: 'cases/41-y.yaml', title: 'Doar grup', tags: ['threads', 'grup:Fixate'], hash: 'h41' },
    { path: 'cases/42-z.yaml', title: 'Gol', tags: ['pilot', 'zona:'], hash: 'h42' },
    { path: 'cases/43-w.yaml', title: 'Mutat', tags: ['settings', 'zona:Facturi'], hash: 'h43', placement: { zone: 'Mutate', group: '' } },
    { path: 'cases/44-v.yaml', title: 'Mutat în grup', tags: ['misc'], hash: 'h44', placement: { zone: 'Facturi', group: 'Liste' } },
  ];
  const page = render(view('/cases', { cases }));
  assert.deepEqual(placements(page), [
    ['cases/40-x.yaml', 'Facturi / Liste'],
    ['cases/41-y.yaml', 'Aplicație / Fixate'],
    ['cases/42-z.yaml', 'Motor / Formulare'],
    ['cases/43-w.yaml', 'Mutate'],
    ['cases/44-v.yaml', 'Facturi / Liste'],
  ]);
  assert.doesNotMatch(page, /zona:|grup:/);
  assert.doesNotMatch(page, /name="tag"|invoicing|>settings<|class="tag"/);
  assert.doesNotMatch(page, /<select[^>]+name="(?:zone|group)"/);
  assert.match(page, /<span>Categorie<\/span>/);
  assert.match(page, /<span>Subcategorie \(opțională\)<\/span>/);
  assert.equal(page.match(/data-move="/g)?.length, cases.length);
  assert.equal(page.match(/form="triage"/g)?.length, cases.length);
  assert.match(page, /data-destination="Facturi" data-subgroup="Liste"/);

  // The move dialog suggests the zones and subgroups in use and the empty ones of Aplicație, Motor and Fluxuri.
  const options = (id: string) => [...(new RegExp(`<datalist id="${id}">([^]*?)</datalist>`).exec(page)?.[1] ?? '')
    .matchAll(/<option value="([^"]*)">/g)].map(([, value]) => value);
  for (const zone of ['Aplicație', 'Motor', 'Fluxuri', 'Facturi', 'Mutate', 'Negrupate']) assert.ok(options('move-zones').includes(zone), zone);
  for (const group of ['Fixate', 'Liste', 'Formulare', 'Astăzi', 'Roluri', 'Salarizare', 'Service']) assert.ok(options('move-groups').includes(group), group);
  assert.equal(new Set(options('move-zones')).size, options('move-zones').length, 'each zone once');
  assert.ok(!options('move-groups').includes(''), 'no blank subgroup');
});

test('cases search matches zone and subgroup names; the search, zone and group filters keep the one flat table', () => {
  const cases = [
    { path: 'cases/05-thread.yaml', title: 'Thread nou', tags: ['sidebar', 'threads'], hash: 'h5' },
    { path: 'cases/17-inbox.yaml', title: 'Inbox', tags: ['sidebar', 'messages'], hash: 'h17' },
    { path: 'cases/24-access.yaml', title: 'Acces', tags: ['settings'], hash: 'h24' },
  ];
  const byGroup = render(view('/cases?q=threaduri', { cases }));
  assert.match(byGroup, /data-search="thread nou [^"]*aplicație threaduri"/);
  flatList(byGroup, 'q=threaduri');
  const byZone = render(view('/cases?q=aplica%C8%9Bie', { cases }));
  assert.match(byZone, /data-search="inbox [^"]*aplicație mesaje"/);
  for (const [query, expected] of [
    ['zone=Aplica%C8%9Bie', ['cases/05-thread.yaml', 'cases/17-inbox.yaml', 'cases/24-access.yaml']],
    ['group=Set%C4%83ri', ['cases/24-access.yaml']],
    ['group=Threaduri', ['cases/05-thread.yaml']],
  ] as const) {
    const filtered = render(view('/cases?' + query, { cases }));
    flatList(filtered, query);
    assert.deepEqual(boxes(filtered), [...expected], `${query}: catalog order`);
  }
  assert.match(render(view('/cases?q=nimic', { cases })), /Niciun caz pentru căutarea aceasta/);
});

test('over 80 cases the unfiltered page stays one flat table in catalog order: nothing folds, archived cases stay out', () => {
  const many = (n: number, tags: string[], prefix: string) =>
    Array.from({ length: n }, (_, index) => ({ path: `cases/${prefix}-${index}.yaml`, title: `${prefix} ${index}`, tags, hash: `${prefix}${index}` }));
  const cases = [...many(60, ['settings'], 'set'), ...many(15, ['pilot'], 'pil'), ...many(10, ['sidebar', 'threads'], 'thr')];
  const big = render(view('/cases', { cases }));
  flatList(big, '85 cases');
  assert.deepEqual(boxes(big), cases.map(entry => entry.path));
  assert.deepEqual([...new Set(placements(big).map(([, place]) => place))], ['Aplicație / Setări', 'Motor / Formulare', 'Aplicație / Threaduri']);
  assert.match(listOf(big), /<span data-size>85<\/span>/);
  flatList(render(view('/cases?q=set', { cases })), '85 cases, searched');
  const archived = many(40, ['zona:E2E', 'grup:invoicing'], 'e2e').map(entry => ({ ...entry, path: entry.path.replace('cases/', 'cases/e2e/') }));
  const mixed = render(view('/cases', { cases: [...cases.slice(0, 80), ...archived] }));
  flatList(mixed, '80 active, 40 archived');
  assert.deepEqual(boxes(mixed), cases.slice(0, 80).map(entry => entry.path));
});

const HAIKU = 'claude-haiku-5-5';
// Three active browser cases, two cases/e2e/ ports that land in Arhivă and two evaluations that land in Chat.
const zoned = [
  { path: 'cases/05-thread.yaml', title: 'Thread nou', tags: ['sidebar', 'threads'], hash: 'h5' },
  { path: 'cases/02-list.yaml', title: 'Listă facturi', tags: ['pilot', 'visual'], hash: 'h2' },
  { path: 'cases/90-own.yaml', title: 'Propriu', tags: ['zona:Proprii'], hash: 'h90' },
  { path: 'cases/e2e/proforma.yaml', title: 'Proformă (port)', tags: ['zona:E2E', 'grup:invoicing', 'chat'], hash: 'hp' },
  { path: 'cases/e2e/catalog/t004.yaml', title: 'Produse (port)', tags: ['zona:E2E', 'grup:crm', 'forms'], hash: 'ht' },
  { path: 'cases/eval/chat/a.yaml', title: 'Evaluare chat', tags: ['zona:Evaluri', 'grup:chat'], hash: 'hc' },
  { path: 'cases/eval/erp/b.yaml', title: 'Evaluare ERP', tags: ['zona:Evaluri', 'grup:erp'], hash: 'hb' },
];
const zonedModels = { cases: zoned, models: ['sub/glm-5.3-flash', HAIKU] };
const mainOf = (page: string) => page.split('<main id="main">')[1].split('</main>')[0];
const sorted = (values: string[]) => [...values].sort();

test('the browser page lists, counts and selects only active cases; Arhivă stays folded in the sidebar with its own link', () => {
  const page = render(view('/cases', zonedModels));
  assert.deepEqual(boxes(page), ['cases/05-thread.yaml', 'cases/02-list.yaml', 'cases/90-own.yaml']);
  assert.ok(!mainOf(page).includes('cases/e2e/'), 'no archived row in the default DOM');
  assert.match(page, /id="cases-count" data-live="[^"]+" data-total="3"/);
  assert.match(page, />3 cazuri YAML\./);
  assert.match(page, /Teste în browser <b>3<\/b>/);
  assert.match(page, /Scenarii<b class="">3<\/b>/);
  flatList(page, '/cases');
  assert.deepEqual(placements(page), [['cases/05-thread.yaml', 'Aplicație / Threaduri'], ['cases/02-list.yaml', 'Motor / Liste'], ['cases/90-own.yaml', 'Proprii']]);
  assert.doesNotMatch(mainOf(page), /data-zone="Arhivă"|<h2>Arhivă<\/h2>/);

  const nav = tree(page);
  const at = (needle: string) => {
    const index = nav.indexOf(needle);
    assert.ok(index >= 0, needle);
    return index;
  };
  const order = ['data-category="Aplicație"', 'data-category="Motor"', 'data-category="Fluxuri"', 'href="/cases?kind=eval"', 'data-category="Proprii"', 'data-category="Arhivă"'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'Aplicație, Motor, Fluxuri, Chat, custom, Arhivă last');
  assert.match(nav, /href="\/cases\?kind=eval"[^>]*>(?:(?!<\/a>)[^])*Chat(?:(?!<\/a>)[^])*<b>2<\/b>/, 'Chat links the evaluations with their count');
  assert.match(nav, /href="\/cases\?zone=Aplica%C8%9Bie&#38;group=Threaduri"><span>Threaduri<\/span><b>1<\/b>/);
  assert.match(nav, /href="\/cases\?zone=Motor&#38;group=Liste"><span>Liste<\/span><b>1<\/b>/);
  assert.match(nav, /href="\/cases\?zone=Fluxuri"><span>Fluxuri<\/span><b>0<\/b>/, 'an empty zone stays with 0');
  assert.match(nav, /href="\/cases\?zone=Fluxuri&#38;group=Salarizare"><span>Salarizare<\/span><b>0<\/b>/, 'an empty group stays with 0');
  assert.match(nav, /href="\/cases\?zone=Motor&#38;group=Roluri"><span>Roluri<\/span><b>0<\/b>/);
  assert.match(nav, /<details data-category="Arhivă">/, 'folded');
  assert.match(nav, /href="\/cases\?zone=Arhiv%C4%83"><span>Arhivă<\/span><b>2<\/b>/);
  assert.ok(nav.indexOf('data-category="Arhivă"') > nav.lastIndexOf('data-category="Proprii"'));

  const health = render(view('/', zonedModels)).split('Sănătate pe categorii')[1].split('</section>')[0];
  assert.deepEqual([...health.matchAll(/<strong>([^<]+)<\/strong>/g)].map(([, zone]) => zone), ['Aplicație', 'Motor', 'Proprii'], 'dashboard: active zones in order');
});

test('?zone=Arhivă lists the archived cases as an ordinary table to launch or select one by one', () => {
  const page = render(view(ARCHIVE_ZONE, zonedModels));
  flatList(page, ARCHIVE_ZONE);
  assert.deepEqual(placements(page), [['cases/e2e/proforma.yaml', 'Arhivă / Facturare'], ['cases/e2e/catalog/t004.yaml', 'Arhivă / CRM']]);
  assert.match(page, /data-search="proformă \(port\) cases\/e2e\/proforma\.yaml arhivă facturare"/, 'the e2e group comes from grup: translated');
  assert.match(page, /data-search="produse \(port\) cases\/e2e\/catalog\/t004\.yaml arhivă crm"/);
  assert.match(page, /data-total="2"/);
  for (const entry of zoned.slice(3, 5)) {
    const row = page.split(`data-path="${entry.path}"`)[1].split('</tr>')[0];
    assert.match(row, new RegExp(`name="casePath" value="${entry.path}" id="case-\\d+" aria-label="Selectează ${entry.title.replace(/[()]/g, '\\$&')}"`));
    assert.match(row, /<button type="button" class="small quick" form="quick-run" data-case-run>/, 'launch enabled');
    assert.match(row, /data-open="move-cases" data-move=/);
  }
  assert.ok(!mainOf(page).includes('cases/05-thread.yaml'), 'active cases stay out of the archive filter');
  assert.match(tree(page), /href="\/cases\?zone=Arhiv%C4%83" aria-current="page"><span>Arhivă<\/span>/);
});

test('?useless=1 restores archived and active cases alike; /runs keeps the history of archived cases', () => {
  const useless = new Set([zoned[0].path, zoned[3].path]);
  const page = render(view('/cases?useless=1', { ...zonedModels, useless }));
  assert.deepEqual(sorted(boxes(page)), sorted([zoned[0].path, zoned[3].path]));
  assert.equal(page.match(/form="triage"/g)?.length, 2);
  assert.match(page, />2 cazuri marcate ca inutile<\/p>/);
  assert.ok(!mainOf(render(view('/cases', { ...zonedModels, useless }))).includes(zoned[3].path));

  const runs = [run({ id: 'port', casePath: zoned[3].path }), run({ id: 'own', casePath: zoned[2].path })];
  const history = render(view('/runs', { ...zonedModels, runs }));
  assert.match(history, /data-href="\/runs\/port"/);
  assert.match(history, /data-href="\/runs\/own"/);
  assert.match(history, /Teste în browser <b>2<\/b>/);
  // The server sends the archived history; the fixture's runs stand for it.
  const archived = render(view('/runs?archive=1', { ...zonedModels, runs, archive: true, history: snapshotHistory(runs, undefined, {}, zoned) }));
  assert.match(archived, /data-href="\/runs\/port"/);
});

test('Chat holds the evaluations: ?zone=Chat and ?zone=Evaluri open the evaluations tab, kind=browser keeps a hand-moved browser case', () => {
  const evals = render(view('/cases?kind=eval', zonedModels));
  flatList(evals, 'kind=eval');
  assert.deepEqual(placements(evals), [['cases/eval/chat/a.yaml', 'Chat / Chat'], ['cases/eval/erp/b.yaml', 'Chat / ERP']]);
  assert.match(tree(evals), /href="\/cases\?zone=Chat(?:&#38;kind=eval)?"><span>Chat<\/span><b>2<\/b>/);
  assert.match(tree(evals), /href="\/cases\?zone=Chat&#38;group=ERP(?:&#38;kind=eval)?"><span>ERP<\/span><b>1<\/b>/);
  assert.doesNotMatch(tree(evals), /data-category="Evaluri"/);
  for (const query of ['zone=Chat', 'zone=Evaluri', 'zone=Evaluri&kind=eval']) {
    const page = render(view('/cases?' + query, zonedModels));
    assert.match(page, /aria-current="page">Evaluri/, query);
    assert.deepEqual(sorted(boxes(page)), ['cases/eval/chat/a.yaml', 'cases/eval/erp/b.yaml'], query);
  }

  const hand = { path: 'cases/91-hand.yaml', title: 'Mutat în Chat', tags: [], hash: 'h91', placement: { zone: 'Chat', group: '' } };
  const cases = [...zoned, hand];
  const browser = render(view('/cases?zone=Chat&kind=browser', { cases }));
  assert.match(browser, /aria-current="page">Teste în browser/);
  assert.deepEqual(boxes(browser), [hand.path]);
  assert.match(tree(render(view('/cases', { cases }))), /href="\/cases\?zone=Chat&#38;kind=browser"/);
  assert.match(render(view('/cases', { cases })), /Teste în browser <b>4<\/b>/, 'a hand-moved browser case stays active');
});

test('an evaluation moved by hand to zone Evaluri keeps its own link: list, history and tree highlight stay on Evaluri, not Chat', () => {
  const moved = { path: 'cases/eval/erp/moved.yaml', title: 'Evaluare mutată', tags: [], hash: 'hm', placement: { zone: 'Evaluri', group: 'X' } };
  const cases = [...zoned, moved];
  assert.match(tree(render(view('/cases?kind=eval', { cases }))), /href="\/cases\?zone=Evaluri&#38;group=X&#38;kind=eval"><span>X<\/span><b>1<\/b>/);

  const page = render(view('/cases?zone=Evaluri&group=X&kind=eval', { cases }));
  assert.deepEqual(boxes(page), [moved.path]);
  assert.match(tree(page), /<details data-category="Evaluri" open>/);
  assert.match(tree(page), /href="\/cases\?zone=Evaluri&#38;group=X&#38;kind=eval" aria-current="page">/);
  assert.doesNotMatch(tree(page), /<details data-category="Chat" open>/, 'a real Evaluri zone takes the highlight from the Chat alias');

  const runs = [run({ id: 'moved', casePath: moved.path }), run({ id: 'chat', casePath: zoned[5].path })];
  const history = render(view('/runs?zone=Evaluri&group=X&kind=eval', { cases, runs }));
  assert.match(history, /data-href="\/runs\/moved"/);
  assert.doesNotMatch(history, /data-href="\/runs\/chat"/);
});

test('Chromium: the root is one flat table; select-all and the group launch take the visible rows, survive a refresh and never reach Arhivă', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const posted: URLSearchParams[] = [];
  const runs: Run[] = [];
  const base = 'http://console.test';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (route.request().method() === 'POST') {
      posted.push(new URLSearchParams(route.request().postData()!));
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(view(url.href, { ...zonedModels, runs })) });
  });
  const launch = async (button: ReturnType<typeof page.locator>) => {
    const sent = page.waitForResponse(response => response.request().method() === 'POST');
    await button.click();
    await sent;
    return posted.at(-1)!;
  };
  const ticked = () => page.locator('[name=casePath]:checked').evaluateAll(boxes => boxes.map(box => (box as HTMLInputElement).value));
  const active = ['cases/05-thread.yaml', 'cases/02-list.yaml', 'cases/90-own.yaml'];
  const placed = () => page.locator('tr[data-search]').evaluateAll(rows => rows.map(row => [(row as HTMLElement).dataset.path, (row as HTMLElement).dataset.zone, (row as HTMLElement).dataset.group]));
  const flat = async (label: string) => {
    assert.equal(await page.locator('#cases-live :is(.group, details, h2, h3), [data-expand]').count(), 0, `${label}: no zone block, nothing to expand`);
    assert.equal(await page.locator('#cases-live table').count(), 1, `${label}: one table`);
    assert.deepEqual(await placed(), [['cases/05-thread.yaml', 'Aplicație', 'Threaduri'], ['cases/02-list.yaml', 'Motor', 'Liste'], ['cases/90-own.yaml', 'Proprii', '']], label);
  };
  const search = page.locator('[data-search-cases]');
  const selectAll = page.locator('.flat-tools .select-all [data-select]');
  const groupRun = page.locator('.flat-tools [data-group-run]');

  await page.clock.install();
  await page.goto(base + '/cases');
  await flat('/cases');
  // A search narrows the select-all and the group launch to the rows it leaves visible.
  await search.fill('motor');
  assert.equal(await groupRun.locator('[data-size]').innerText(), '1');
  await selectAll.check();
  assert.deepEqual(await ticked(), ['cases/02-list.yaml']);
  assert.deepEqual((await launch(groupRun)).getAll('casePath'), ['cases/02-list.yaml']);
  await search.fill('');
  assert.equal(await groupRun.locator('[data-size]').innerText(), '3');
  assert.deepEqual((await launch(groupRun)).getAll('casePath'), active, 'the group launch in catalog order');
  await selectAll.check();
  assert.deepEqual(await ticked(), active);
  // A live refresh swaps the list for the same flat table and keeps the ticks; a focused box in the list would hold it.
  runs.push(run({ id: 'fresh', casePath: active[0] }));
  await search.focus();
  await page.clock.fastForward(5100);
  await page.locator(`tr[data-path="${active[0]}"] a.last`).waitFor();
  await flat('after the refresh');
  assert.deepEqual(await ticked(), active);
  const batch = await launch(page.locator('#batch .primary'));
  assert.deepEqual(batch.getAll('casePath'), active, 'no archived case in the batch');

  const archive = page.locator('#desktop-nav [data-category="Arhivă"]');
  assert.equal(await archive.getAttribute('open'), null, 'Arhivă starts folded');
  await archive.locator('summary a').click();
  await page.waitForURL('**/cases?zone=Arhiv%C4%83');
  const row = page.locator('tr[data-path="cases/e2e/proforma.yaml"]');
  const single = await launch(row.locator('[data-case-run]'));
  assert.deepEqual(single.getAll('casePath'), ['cases/e2e/proforma.yaml']);
  assert.equal(single.get('model'), HAIKU);
  assert.equal(single.get('csrf'), 'tok');
  await row.getByRole('checkbox', { name: 'Selectează Proformă (port)' }).check();
  assert.deepEqual(await ticked(), ['cases/e2e/proforma.yaml']);
  const picked = await launch(page.locator('#batch .primary'));
  assert.deepEqual(picked.getAll('casePath'), ['cases/e2e/proforma.yaml']);
  assert.deepEqual(errors, []);
});

test('the launch bar counts the selection and opens a separate move form that never posts to /runs', () => {
  const cases = [
    { path: 'cases/01-org.yaml', title: 'Organizație', tags: ['pilot'], hash: 'h1' },
    { path: 'cases/bad.yaml', title: 'Stricat', tags: ['misc'], hash: 'h2', error: 'bad' },
  ];
  const page = render(view('/cases', { cases }));
  assert.match(page, /<output class="selected" data-selected>0 cazuri selectate<\/output>\s*<button type="submit" class="primary">Rulează selecția<\/button>/);
  assert.match(page, /<button type="button" data-open="move-cases" disabled>Mută selecția…<\/button>/);
  flatList(page, '/cases');
  assert.match(listOf(page), /data-group-run>\s*<svg[^]*?<\/svg>Rulează <span data-size>1<\/span>/, 'the group launch counts only valid cases');
  assert.match(render(view('/cases', { cases: cases.slice(1) })), /data-group-run disabled>/, 'a list of invalid cases cannot launch');

  // Forms never nest, and the move form follows the run form.
  let depth = 0;
  for (const [tag] of page.matchAll(/<\/?form\b/g)) {
    depth += tag === '<form' ? 1 : -1;
    assert.ok(depth <= 1 && depth >= 0, 'no nested form');
  }
  assert.ok(page.indexOf('action="/runs"') < page.indexOf('</form>\n<dialog id="move-cases"'));

  const move = /<dialog id="move-cases"[^]*?<\/dialog>/.exec(page)?.[0] ?? '';
  assert.match(move, /<form method="post" action="\/cases\/group">/);
  assert.match(move, /<input type="hidden" name="csrf" value="tok"><span data-move-paths hidden><\/span>/);
  assert.match(move, /<input type="text" name="zone" required maxlength="64" list="move-zones"/);
  assert.match(move, /<input type="text" name="group" maxlength="64" list="move-groups"/);
  assert.match(move, /<button type="submit" name="reset" value="1" formnovalidate>/);
  assert.match(move, /<button type="submit" formmethod="dialog" formnovalidate>Anulează<\/button>/);
  assert.doesNotMatch(move, /\/runs|formaction|name="casePath"|requestId/);
  assert.doesNotMatch(page, /innerHTML|insertAdjacentHTML|outerHTML/, 'the script builds no markup from strings');
});

// A cases/e2e/ port lives in Arhivă; this one was moved back by hand, so the active page mixes Haiku and native models.
const ported = [
  { path: 'cases/e2e/threads/create.yaml', title: 'Thread nou (port)', tags: ['threads'], hash: 'he', placement: { zone: 'Aplicație', group: 'Threaduri' } },
  { path: 'cases/01-org.yaml', title: 'Organizație', tags: ['crm'], hash: 'h1' },
];
const ARCHIVE_ZONE = '/cases?zone=Arhiv%C4%83';

test('execution defaults to Haiku for eval and e2e paths and Luna for native cases', () => {
  const models = [HAIKU, 'sub/gpt-5.6-luna'];
  for (const path of ['cases/eval/a.yaml', 'cases/eval/deep/b.yaml', 'cases/e2e/a.yaml', 'cases/e2e/deep/b.yaml']) assert.equal(executionModel(path, models), HAIKU, path);
  for (const path of ['cases/01-org.yaml', 'cases/e2e.yaml', 'cases/x/e2e/a.yaml', 'e2e/a.yaml']) assert.equal(executionModel(path, models), 'sub/gpt-5.6-luna', path);
});

test('case rows show the resolved model; launch controls have no model chooser', () => {
  const page = render(view('/cases', { cases: ported, models: ['sub/glm-5.3-flash', HAIKU] }));
  for (const entry of ported) assert.ok(page.includes(`data-model="${executionModel(entry.path, ['sub/glm-5.3-flash', HAIKU])}"`));
  assert.doesNotMatch(page, /<select name="model"|data-port-note hidden/);
  assert.deepEqual(placements(page), [['cases/e2e/threads/create.yaml', 'Aplicație / Threaduri'], ['cases/01-org.yaml', 'Negrupate']]);

  assert.doesNotMatch(render(view('/cases', { cases: ported, models: [HAIKU], targets: [] })).split('<script>')[0], /id="batch"| data-model="|data-port-note hidden/);
});

// Exercise the real selection script without launching a browser or a run.
const launchBar = (models: string[]) => {
  const script = /<script>([^]*)<\/script>/.exec(render(view('/cases', { cases: ported, models })))?.[1] ?? '';
  // Visible rows: the script stops a selection that holds a row the search hides.
  const row = { hidden: false };
  const boxes = [
    { value: ported[0].path, checked: false, closest: () => row, dataset: { model: HAIKU, available: String(models.includes(HAIKU)) } },
    { value: ported[1].path, checked: false, closest: () => row, dataset: { model: 'sub/glm-5.3-flash', available: 'true' } },
  ];
  const submit = { disabled: false };
  const model = { value: 'auto' };
  const checked = () => boxes.filter((box) => box.checked);
  let change = (_event: unknown) => {};
  const document = {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'change') change = listener;
    },
    querySelectorAll: (selector: string) => selector.endsWith(':checked') ? checked() : selector.includes('#batch button[type=submit]') ? [submit] : [],
    querySelector: () => null,
    getElementById: (id: string) => id === 'batch' ? { elements: { model }, querySelector: () => submit } : null,
  };
  runInNewContext(script, { document, setInterval: () => 0 });
  const tick = (index: number, on: boolean) => {
    boxes[index].checked = on;
    change({ target: { matches: (selector: string) => selector.includes('[name=casePath]') } });
  };
  return { tick, model, submit };
};

test('selection posts the individual model or auto for a mixed batch and blocks unavailable models', () => {
  const bar = launchBar(['sub/glm-5.3-flash', HAIKU]);
  bar.tick(1, true);
  assert.equal(bar.model.value, 'sub/glm-5.3-flash');
  bar.tick(0, true);
  assert.equal(bar.model.value, 'auto');
  assert.equal(bar.submit.disabled, false);
  bar.tick(0, false);
  assert.equal(bar.model.value, 'sub/glm-5.3-flash');

  const missing = launchBar(['sub/glm-5.3-flash']);
  missing.tick(0, true);
  assert.equal(missing.submit.disabled, true, 'no Haiku, no launch');
  missing.tick(0, false);
  assert.equal(missing.submit.disabled, true, 'empty selection');
  missing.tick(1, true);
  assert.equal(missing.submit.disabled, false);
});

test('reruns resolve current overrides and block a missing model without offering a replacement', () => {
  const models = ['sub/glm-5.3-flash', HAIKU];
  const portRun = run({ casePath: ported[0].path, hash: 'he', model: 'sub/glm-5.3-flash' });
  const overrides = new Map([[portRun.casePath, HAIKU]]);
  const dialog = render(view('/runs/r1', { cases: ported, models, caseModels: overrides, runs: [portRun] }));
  assert.match(dialog, /name="model" value="claude-haiku-5-5"/);
  assert.doesNotMatch(dialog, /<select name="model"/);
  assert.doesNotMatch(dialog, /nu mai e disponibil|callout bad/);

  const none = render(view('/runs/r1', { cases: ported, models: [], runs: [portRun] }));
  assert.match(none, /Niciun model disponibil/);
  assert.match(none, /class="primary" disabled>Pornește reluarea/);

  const old = render(view('/runs/r1', { cases: ported, models, runs: [run({ casePath: ported[1].path })] }));
  assert.match(old, /name="model" value="sub\/glm-5.3-flash"/);
  assert.doesNotMatch(old, /cases\/e2e și cases\/eval/);
});

test('hostile zone and subgroup names from the tags or the saved placement come out escaped', () => {
  const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
  const cases = [
    { path: 'cases/a.yaml', title: 'A', tags: [`zona:${evil}`, `grup:${evil}`], hash: 'ha' },
    { path: 'cases/b.yaml', title: 'B', tags: [], hash: 'hb', placement: { zone: evil, group: `${evil}2` } },
  ];
  for (const path of ['/cases', `/cases?q=${encodeURIComponent(evil)}`]) {
    const page = render(view(path, { cases }));
    assert.equal(page.match(/<script/g)?.length, 1, path);
    assert.doesNotMatch(page, /<img/, path);
    assert.ok(!page.includes(evil), path);
    const safe = '&#60;script&#62;alert(1)&#60;/script&#62;&#60;img src=x onerror=alert(2)&#62;&#34;&#39;&#38;';
    assert.deepEqual(placements(page), [['cases/a.yaml', `${safe} / ${safe}`], ['cases/b.yaml', `${safe} / ${safe}2`]], path);
  }
});

test('without targets every page is a plain history: no launch control, filters, links, report and refresh stay', () => {
  const history = {
    targets: [],
    scenarioSummaries: new Map([['cases/01-org-and-contact.yaml', { total: 2, archived: 0, reviewers: [] }]]),
    models: ['sub/glm-5.3-flash', 'sub/unused'],
    runs: [run(), run({ id: 'r2', status: 'failed', model: 'sub/old', target: 'http://127.0.0.1:4100', queuedAt: '2026-12-16T11:00:00.000Z' })],
  };
  const pages = Object.fromEntries(['/runs', '/cases', '/runs/r1'].map((path) => [path, render(view(path, history))]));
  for (const [path, page] of Object.entries(pages)) {
    // An AI review request starts no run, and the server records it without targets: only it posts and ticks.
    assert.doesNotMatch(page, /<dialog id="rerun-|method="post" action="\/runs(?!\/review")|type="checkbox"(?! (?:form="review-batch" )?name="(?:runId|model)")|class="launch-bar"|>Reia|Rulare nouă|run-pilot/, path);
    if (path !== '/cases') assert.match(page, /action="\/runs\/review"/, path);
    assert.match(page, /data-live="[0-9a-f]{12}"/, path);
    if (path !== '/cases') assert.match(page, /href="\/runs\/r1\/report" target="_blank" rel="noopener noreferrer"/, path);
  }

  const runs = pages['/runs'];
  assert.match(runs, /<h1>Rulări<\/h1><p class="muted">Rulările din terminal apar automat aici\.<\/p>/);
  assert.match(runs, /<form class="filters" method="get" action="\/runs"/);
  assert.match(runs, /<option value="sub\/old">/);
  assert.doesNotMatch(runs, /sub\/unused/, 'model filter comes from the runs only');
  assert.match(runs, /<span title="http:\/\/127\.0\.0\.1:4100">127\.0\.0\.1<\/span>/);
  assert.match(runs, /href="\/runs\/r2"/);

  const cases = pages['/cases'];
  assert.match(cases, /1 caz YAML\. Rulările din terminal apar automat aici\./);
  assert.match(cases, /<form class="filters" method="get" action="\/cases"/);
  assert.match(cases, /<a class="strong" href="\/cases\?case=cases%2F01-org-and-contact\.yaml">Organizație și contact<\/a>/);
  assert.match(cases, /href="\/cases\?case=cases%2F01-org-and-contact\.yaml">Istoric 2<\/a>/);
  assert.doesNotMatch(cases, /id="batch"|id="quick-run"/);

  const detail = pages['/runs/r1'];
  assert.match(detail, /<h1>Organizație și contact<\/h1>/);
  assert.match(detail, /<dt>Țintă<\/dt><dd>Auto<\/dd>/);
  assert.match(render(view('/runs/nope', history)), /Rularea nu există/);
});

test('a run page shows its captures as a carousel before the steps: big image, one control row, numbered strip, one viewer', () => {
  const screenshots = [{ file: 'pas 1#.png', capturedAt: Date.parse('2026-12-16T10:00:05.000Z') }, { file: 'b.png' }];
  const page = render(view('/runs/a%2Fb', { runs: [run({ id: 'a/b' })], screenshots }));
  const src = '\\/runs\\/a%2Fb\\/screenshots\\/pas%201%23\\.png';
  assert.ok(page.indexOf('data-carousel') < page.indexOf('id="pasi"'), 'gallery before the steps');
  assert.match(page, /<h2 id="shots-title">Galerie foto \(2\)<\/h2>\s*<section class="carousel" aria-roledescription="carousel" aria-labelledby="shots-title" tabindex="-1" data-carousel>/);
  assert.match(page, new RegExp(`<a class="stage" href="${src}" data-shot-open data-swipe><img data-shot-img src="${src}" loading="lazy" alt="Captura 1 din 2, ora \\d{2}:\\d{2}:\\d{2}"></a>`));
  assert.match(page, new RegExp(`<ol class="shots"><li>\\s*<a href="${src}" data-shot="0" data-title="" aria-current="true"><img src="${src}" loading="lazy" alt="Captura 1 din 2, ora \\d{2}:\\d{2}:\\d{2}">`));
  assert.match(page, /<span class="shot-cap">#1 · <time datetime="2026-12-16T10:00:05.000Z">\d{2}:\d{2}:\d{2}<\/time><\/span>/);
  assert.match(page, /data-shot="1" data-title=""><img src="\/runs\/a%2Fb\/screenshots\/b\.png" loading="lazy" alt="Captura 2 din 2">\s*<span class="shot-cap">#2<\/span>/);
  const images = page.match(/<img [^>]*>/g) ?? [];
  assert.equal(images.length, 4, 'the big image, two thumbnails and the viewer');
  for (const image of images) assert.match(image, /loading="lazy" alt="Captura /);

  // Arrows, live counter and step title share one row, under the big image and in the viewer.
  const row = (title: string) => new RegExp(`<div class="shot-bar">\\s*<button type="button" data-shot-step="-1" aria-label="Captura anterioară">←</button>\\s*` +
    `<output data-frame aria-live="polite">1 / 2</output>${title}\\s*<button type="button" data-shot-step="1" aria-label="Captura următoare">→</button>\\s*</div>`);
  assert.match(page, row('<strong data-shot-title>Captura 1 din 2, ora \\d{2}:\\d{2}:\\d{2}</strong>'));
  assert.match(page, row('<h2 id="shot-viewer-title" data-shot-title>Captura 1 din 2, ora \\d{2}:\\d{2}:\\d{2}</h2>'));
  assert.equal(page.match(/class="shot-bar"/g)?.length, 2);

  assert.equal(page.match(/<dialog id="shot-viewer"/g)?.length, 1);
  const viewer = /<dialog id="shot-viewer"[^]*?<\/dialog>/.exec(page)?.[0] ?? '';
  assert.match(viewer, /<button type="submit" autofocus>Închide<\/button>/);
  assert.match(viewer, new RegExp(`<a data-shot-original href="${src}" target="_blank" rel="noopener noreferrer">`));
  assert.match(viewer, new RegExp(`<a data-shot-download href="${src}" download>Descarcă</a>`));
  assert.match(viewer, new RegExp(`<img data-shot-img data-swipe src="${src}"`));

  assert.doesNotMatch(render(view('/runs', { screenshots })), /<img|<dialog id="shot-viewer"/, 'the list page loads no image');
});

test('one capture: no arrows, the strip stays hidden for the script, the counter says 1 / 1', () => {
  const page = render(view('/runs/r1', { screenshots: [{ file: 'a.png' }] }));
  // The page script names the attributes too, so this looks in the markup only.
  assert.doesNotMatch(page.split('<script>')[0], /data-shot-step/);
  assert.match(page, /<ol class="shots" hidden><li>\s*<a href="\/runs\/r1\/screenshots\/a\.png" data-shot="0" data-title="" aria-current="true">/);
  assert.equal(page.match(/<output data-frame aria-live="polite">1 \/ 1<\/output>/g)?.length, 2);
  assert.match(page, /<a class="stage" href="\/runs\/r1\/screenshots\/a\.png" data-shot-open data-swipe>/);
});

test('a run page with no saved captures says so quietly; without the field it keeps the empty panels', () => {
  const none = render(view('/runs/r1', { screenshots: [] }));
  assert.match(none, /<p class="muted shots-none">Nu s-au salvat capturi pentru această rulare\.<\/p>/);
  assert.doesNotMatch(none.split('<script>')[0], /<img|<dialog id="shot-viewer"|data-carousel/);
  assert.doesNotMatch(render(view('/runs/r1')), /<img|<video/);
});

// The Tools case: login, page, three asserts and the report record, the last four on the same capture.
const toolsSteps = [
  { name: 'beforeAll app.pairLogin', status: 'passed' },
  { name: 'gotoUrl', status: 'passed', input: 'https://app-test.example/settings/tools' },
  { name: 'assert', status: 'passed', input: 'The "Tools" settings page has loaded cleanly.', files: ['tools.png'] },
  { name: 'assert', status: 'passed', input: 'All visible sections and toggles render cleanly.', files: ['tools.png'] },
  { name: 'assert', status: 'passed', input: 'There is no error message.', files: ['tools.png'] },
  { name: 'afterAll recordToReport', status: 'passed', input: JSON.stringify({ title: 'settings-07-tools finished', options: { content: 'Checks the page.' } }, null, 2), files: ['tools.png'] },
];

test('six steps on one capture: the counts differ, the gallery shows the file once and later steps link back to it', () => {
  const page = render(view('/runs/r1', { steps: toolsSteps, screenshots: [{ file: 'tools.png' }] }));
  const markup = page.split('<script>')[0];
  assert.match(markup, /<nav class="jump">[^]*?<\/svg>6 pași · 1 captură<\/a>/);
  assert.equal(/<ol class="shots"[^]*?<\/ol>/.exec(markup)?.[0].match(/<li>/g)?.length, 1);
  assert.match(markup, /data-shot="0" data-title="Verifică: The &#34;Tools&#34; settings page has loaded cleanly\." data-steps="#1 · pașii 3, 4, 5, 6" aria-current="true">/);
  assert.match(markup, /<span class="shot-cap">#1 · pașii 3, 4, 5, 6<\/span>/);
  assert.equal(markup.match(/<p class="shot-text" data-shot-text>#1 · pașii 3, 4, 5, 6<\/p>/g)?.length, 2, 'visible under the bar though one capture hides the strip');
  assert.match(markup, /<strong data-shot-title>Verifică: The &#34;Tools&#34; settings page has loaded cleanly\.<\/strong>/);

  const step = (n: number) => new RegExp(`<li id="step-${n}"[^]*?</li>`).exec(markup)?.[0] ?? '';
  assert.match(step(3), /<div class="step-shots"><a href="\/runs\/r1\/screenshots\/tools\.png" data-enlarge="0" data-title="Verifică: [^"]*">\s*<img /);
  for (const n of [4, 5, 6]) {
    assert.match(step(n), /<a class="same-shot" href="\/runs\/r1\/screenshots\/tools\.png" data-enlarge="0" data-title="[^"]+">\s*Aceeași captură #1<\/a>/, `step ${n}`);
    assert.doesNotMatch(step(n), /<img /, `step ${n} has no second thumbnail`);
  }
  assert.equal(markup.split('id="pasi"')[1].match(/<img /g)?.length, 1, 'one thumbnail in all the steps');
  assert.match(step(2), /<span class="strong">Deschide https:\/\/app-test\.example\/settings\/tools<code class="path">gotoUrl<\/code>/);
  assert.match(step(6), /<span class="strong">settings-07-tools finished<code class="path">afterAll recordToReport<\/code>/);
  assert.match(step(1), /<span class="strong">beforeAll app\.pairLogin<progress/, 'no input keeps the step name alone');
});

test('a workflow step reads its action from the JSON input; long text wraps under the bar; broken JSON keeps the name', () => {
  const say = 'Lasă doar primele trei coloane esențiale pe accounting/periods și sortează descrescător după data de început, te rog.';
  const steps = [
    { name: 'app.flowStep', status: 'passed', input: JSON.stringify({ index: 0, raw: { search: 'Zorbix' } }, null, 2), files: ['a.png'] },
    { name: 'app.flowStep', status: 'passed', input: JSON.stringify({ index: 10, raw: { say } }, null, 2), files: ['b.png'] },
    { name: 'app.flowStep', status: 'passed', input: JSON.stringify({ index: 11, raw: { see: { cube: 'accounting/periods', headers: ['Number', 'Kind'], sortBy: 'startDate' } } }, null, 2) },
    { name: 'app.flowStep', status: 'passed', input: '{"index": 12, "raw": {"search": "Zor' },
  ];
  const page = render(view('/runs/r1', { steps, screenshots: [{ file: 'a.png' }, { file: 'b.png' }] })).split('<script>')[0];
  const titles = [...page.matchAll(/<span class="strong">([^<]*)<code class="path">app\.flowStep<\/code>/g)].map(([, title]) => title);
  assert.equal(titles[0], 'Caută „Zorbix”');
  assert.equal(titles[2], 'Verifică ecranul: accounting/periods · headers: Number, Kind · sortBy: startDate');
  assert.equal(titles.length, 3, 'the broken input falls back to the bare name');
  assert.match(page, /<li id="step-4">[^]*?<span class="strong">app\.flowStep<progress/);
  for (const title of titles) assert.doesNotMatch(title, /[{}]|&#34;raw/);

  const full = `Scrie în chat: „${say}”`;
  assert.ok([...titles[1]].length <= 80 && titles[1].endsWith('…') && full.startsWith(titles[1].slice(0, -1)), titles[1]);
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.ok(page.includes(`data-shot="1" data-title="${titles[1]}" data-text="${full}" data-steps="#2 · pasul 2">`), 'the strip keeps the full text for the bar');
  assert.match(page, new RegExp(`data-enlarge="1" data-title="${literal(titles[1])}" data-text="${literal(full)}">`));
  assert.match(page, /<strong data-shot-title>Caută „Zorbix”<\/strong>/);
  assert.equal(page.match(/<p class="shot-text" data-shot-text>#1 · pasul 1<\/p>/g)?.length, 2, 'a short title adds no text, under the bar and in the viewer');
  assert.match(page, /<dialog id="shot-viewer"[^]*?<div class="shot-bar">[^]*?<\/div>\s*<p class="shot-text" data-shot-text>/);
});

test('a failed app.flowOpen says the setup failed before the scenario steps, in the callout and on the step', () => {
  const steps = [
    { name: 'app.flowOpen', status: 'failed', input: '{"name": "catalog/t002-customers-search"}', error: 'model is not haiku' },
    { name: 'app.flowStep', status: 'skipped' },
  ];
  const page = render(view('/runs/r1', { runs: [run({ status: 'failed', steps })], steps })).split('<script>')[0];
  const note = 'Pregătirea a eșuat înainte de pașii scenariului.';
  assert.match(page.split('class="callout bad run-error"')[1].split('</div>')[0], new RegExp(`<p class="strong">${note}</p>`));
  assert.match(page, new RegExp(`<li id="step-1" class="first-failed">[^]*?<div class="step-body">\\s*<p class="strong">${note}</p>`));
  assert.equal(page.split(note).length - 1, 2);
  const passed = render(view('/runs/r1', { steps: [{ ...steps[0], status: 'passed', error: undefined }] }));
  assert.doesNotMatch(passed, /Pregătirea a eșuat/);
});

test('the browser launch bar chooses the DB checks, on by default; evaluations and history-only pages have no choice', () => {
  const page = render(view('/cases'));
  const bar = /<fieldset class="launch-fields"[^]*?<\/fieldset>/.exec(page)?.[0] ?? '';
  assert.match(bar, /<label class="field"><span>Verificări DB<\/span><select name="verifyDb"><option value="true" selected>Cu verificări DB<\/option><option value="false">Fără verificări DB<\/option><\/select><\/label>/);
  assert.equal(page.match(/name="verifyDb"/g)?.length, 1, 'one choice for the batch and the quick runs; Reia acum sends none');
  assert.doesNotMatch(render(view('/cases?kind=eval')), /name="verifyDb"/);
  assert.doesNotMatch(render(view('/cases', { targets: [] })).split('<script>')[0], /verifyDb/);
});

test('the re-run dialog preselects the run DB checks, on for an older run; Reia acum leaves them to the server', () => {
  const choice = (over: Partial<Run>) => {
    const parent = run(over);
    return /<select name="verifyDb">[^]*?<\/select>/.exec(renderRerun(view('/runs/r1', { runs: [parent] }), parent))?.[0] ?? '';
  };
  assert.match(choice({ verifyDb: false }), /<option value="true">Cu verificări DB<\/option><option value="false" selected>Fără verificări DB/);
  assert.match(choice({ verifyDb: true }), /<option value="true" selected>Cu verificări DB<\/option><option value="false">/);
  assert.match(choice({}), /<option value="true" selected>/, 'a run from before verifyDb checked the database');
  const evaluation = run({ casePath: 'cases/eval/chat/ask.yaml' });
  assert.doesNotMatch(renderRerun(view('/runs/r1', { runs: [evaluation] }), evaluation), /verifyDb/);
  const direct = /<form method="post" action="\/runs\/r1\/rerun" class="direct">[^]*?<\/form>/.exec(render(view('/runs', { runs: [run({ verifyDb: false })] })))?.[0] ?? '';
  assert.match(direct, />Reia acum</);
  assert.doesNotMatch(direct, /verifyDb/, 'the server takes the parent mode');
});

test('the runs list and a run page name the DB mode; a run without DB steps never claims a check', () => {
  const runs = [run({ id: 'off', verifyDb: false }), run({ id: 'on', verifyDb: true }), run({ id: 'old' })];
  const list = render(view('/runs', { runs }));
  const cell = (id: string) => new RegExp(`<tr data-href="/runs/${id}">[^]*?<td data-label="Model / Țintă">([^]*?)</td>`).exec(list)?.[1] ?? '';
  assert.match(cell('off'), /<div class="used">Fără verificări DB<\/div>/);
  assert.match(cell('on'), /<div class="used">Cu verificări DB<\/div>/);
  assert.match(cell('old'), /<div class="used">Cu verificări DB<\/div>/);
  const evals = render(view('/runs?kind=eval', { runs: [run({ casePath: 'cases/eval/chat/ask.yaml' })] }));
  assert.match(evals, /<tr data-href="\/runs\/r1">/);
  assert.doesNotMatch(evals, /verificări DB/);

  const detail = (over: Partial<Run>, steps: NonNullable<View['steps']> = []) => render(view('/runs/r1', { runs: [run(over)], steps })).split('<script>')[0];
  const checks = (page: string) => /<dt>Verificări DB<\/dt><dd>([^<]*)<\/dd>/.exec(page)?.[1];
  const row = { name: 'app.dbRowExists', status: 'passed', input: JSON.stringify({ cube: 'crm/organizations', match: { name: 'Zorbix' } }, null, 2) };
  const on = detail({ verifyDb: true }, [row]);
  assert.match(on, /<p class="eyebrow">[^]*?Test în browser · Cu verificări DB<\/p>/);
  assert.equal(checks(on), 'Pornite · 1 pas DB');
  assert.equal(checks(detail({}, [{ name: 'Save', status: 'passed' }])), 'Pornite · niciun pas DB în rulare');
  assert.equal(checks(detail({ status: 'queued', startedAt: undefined, endedAt: undefined, durationMs: undefined })), 'Pornite', 'no steps yet says nothing about them');
  assert.equal(checks(detail({ verifyDb: false }, [{ name: 'Save', status: 'passed' }])), 'Oprite');
  assert.equal(checks(detail({ casePath: 'cases/eval/chat/ask.yaml' })), undefined);
});

test('DB steps get Romanian names; with the checks off a skipped one says so on the step, a skip after a failure stays Sărit', () => {
  const steps = [
    { name: 'app.dbRowExists', status: 'skipped', input: JSON.stringify({ cube: 'crm/organizations', match: { name: 'Zorbix' }, newOnly: true }, null, 2) },
    { name: 'app.dbRowAbsent', status: 'skipped', input: JSON.stringify({ cube: 'crm/contacts', match: { email: 'a@b.ro' } }, null, 2) },
    { name: 'app.dbFieldEmpty', status: 'skipped', input: JSON.stringify({ cube: 'crm/contacts', match: { email: 'a@b.ro' }, field: 'organizationId' }, null, 2) },
    { name: 'app.flowStep', status: 'skipped', input: JSON.stringify({ index: 5, raw: { check: 'chat-proforma/organization' } }, null, 2) },
    { name: 'app.flowStep', status: 'passed', input: JSON.stringify({ index: 6, raw: { see: 'Proforma' } }, null, 2) },
    { name: 'app.flowCheck', status: 'skipped', input: 'check the screen' },
  ];
  const page = render(view('/runs/r1', { runs: [run({ verifyDb: false })], steps })).split('<script>')[0];
  const step = (n: number) => new RegExp(`<li id="step-${n}"[^]*?</li>`).exec(page)?.[0] ?? '';
  const title = (n: number) => /<span class="strong">([^<]*)/.exec(step(n))?.[1];
  assert.equal(title(1), 'Verifică în DB că există: crm/organizations · name: Zorbix');
  assert.equal(title(2), 'Verifică în DB că lipsește: crm/contacts · email: a@b.ro');
  assert.equal(title(3), 'Verifică în DB câmpul gol: crm/contacts · organizationId · email: a@b.ro');
  assert.equal(title(4), 'Verifică în DB: chat-proforma/organization');
  const note = '<p class="muted">Verificare DB nerulată: rularea a pornit fără verificări DB.</p>';
  for (const n of [1, 2, 3, 4]) {
    assert.match(step(n), /<span class="badge s-other">[^]*?Sărit · fără DB<\/span>/, `step ${n}`);
    assert.ok(step(n).includes(note), `step ${n}`);
  }
  assert.match(step(5), /Reușit/);
  assert.match(step(6), /<span class="badge s-other">[^]*?Sărit<\/span>/);
  assert.ok(!step(5).includes(note) && !step(6).includes(note), 'only DB steps');
  assert.equal(/<dt>Verificări DB<\/dt><dd>([^<]*)<\/dd>/.exec(page)?.[1], 'Oprite · 4 pași DB săriți');
  assert.match(page, /<p class="eyebrow">[^]*?Test în browser · Fără verificări DB<\/p>/);

  const failedFirst = render(view('/runs/r1', { runs: [run({ verifyDb: true, status: 'failed' })], steps })).split('<script>')[0];
  assert.doesNotMatch(failedFirst, /fără DB|nerulată/, 'checks on: a skipped DB step only did not run');
  assert.match(failedFirst, /Verifică în DB că există: crm\/organizations/);
  const bare = render(view('/runs', { runs: [run({ status: 'failed', steps: [{ name: 'app.dbRowExists', status: 'failed', error: 'no row in crm/organizations' }] })] }));
  assert.match(bare, /<span class="strong">Verifică în DB că există<\/span> · no row in crm\/organizations/, 'the list names a DB step without its input too');
});

test('a app.browser step is titled by its action and target name, never by the value it types or expects', () => {
  const long = 'Nume foarte lung de buton care trece cu mult peste limita de optzeci de caractere a barei';
  const inputs = [
    { action: 'open', cube: 'crm/organizations' },
    { action: 'click', role: 'button', name: 'Create' },
    { action: 'fill', role: 'textbox', name: 'Name', value: 'Valoare tastată QA' },
    { action: 'press', role: 'textbox', name: 'Name', key: 'Enter' },
    { action: 'text', text: 'E2E QA Org' },
    { action: 'value', role: 'textbox', name: 'Name', value: 'Valoare așteptată QA' },
    { action: 'visible', role: 'heading', name: 'Organizations' },
    { action: 'hidden', role: 'dialog', name: 'New organization' },
    { action: 'scroll', role: 'row', name: 'E2E QA Org' },
    { action: 'openRow', cell: 'E2E QA Org' },
    { action: 'click', role: 'button', name: long },
  ];
  const steps = inputs.map(input => ({ name: 'app.browser', status: 'passed', input: JSON.stringify(input, null, 2) }));
  const page = render(view('/runs/r1', { steps })).split('<script>')[0];
  const titles = [...page.matchAll(/<span class="strong">([^<]*)<code class="path">app\.browser<\/code>/g)].map(([, title]) => title);
  assert.deepEqual(titles.slice(0, -1), ['Deschide crm/organizations', 'Apasă „Create”', 'Completează „Name”', 'Apasă Enter în „Name”',
    'Verifică textul „E2E QA Org”', 'Verifică valoarea din „Name”', 'Verifică că apare „Organizations”',
    'Verifică că lipsește „New organization”', 'Derulează la „E2E QA Org”', 'Deschide rândul „E2E QA Org”']);
  const cut = titles.at(-1) ?? '';
  assert.ok([...cut].length <= 80 && cut.endsWith('…') && `Apasă „${long}”`.startsWith(cut.slice(0, -1)), cut);
  for (const title of titles) assert.doesNotMatch(title, /Valoare|[{}]/);
});

test('the browser steps and database checks of any pack get the same titles and count, under their own names', () => {
  const steps = [
    { name: 'beforeAll demo.browser', status: 'passed', input: JSON.stringify({ action: 'open', cube: 'crm/organizations' }) },
    { name: 'demo.browser', status: 'passed', input: JSON.stringify({ action: 'fill', name: 'Name', value: 'Typed' }) },
    { name: 'demo.dbRowExists', status: 'passed', input: JSON.stringify({ cube: 'crm/organizations', match: { name: 'Zorbix' } }) },
    { name: 'demo.dbRowAbsent', status: 'passed', input: JSON.stringify({ cube: 'crm/contacts', match: { name: 'Ada' } }) },
    { name: 'demo.reload', status: 'passed' },
  ];
  const page = render(view('/runs/r1', { runs: [run({ verifyDb: true })], steps })).split('<script>')[0];
  const titles = [...page.matchAll(/<span class="step-n">\d+<\/span>\s*<span class="strong">([^<]*)(?:<code class="path">([^<]*))?/g)].map(([, ...said]) => said);
  assert.deepEqual(titles, [
    ['Deschide crm/organizations', 'beforeAll demo.browser'], ['Completează „Name”', 'demo.browser'],
    ['Verifică în DB că există: crm/organizations · name: Zorbix', 'demo.dbRowExists'], ['Verifică în DB că lipsește: crm/contacts · name: Ada', 'demo.dbRowAbsent'],
    ['demo.reload', undefined],
  ]);
  assert.equal(/<dt>Verificări DB<\/dt><dd>([^<]*)<\/dd>/.exec(page)?.[1], 'Pornite · 2 pași DB');
});

test('a Playwright step shows its result in the open; a Midscene step keeps it folded with the reasoning of the model', () => {
  const page = (output: string, over: Partial<Run> = { engine: 'playwright' }, thought?: string) =>
    render(view('/runs/r1', { runs: [run(over)], steps: [{ name: 'demo.reload', status: 'passed', output, thought }] })).split('<script>')[0];
  const plain = page('{"summary":"Reloaded <b>"}');
  assert.match(plain, /<p class="step-output">Reloaded &#60;b&#62;<\/p>/);
  assert.doesNotMatch(plain, /Rezultat/);
  assert.match(page('plain text'), /<p class="step-output">plain text<\/p>/);
  assert.match(page('{"summary":"Signed in","data":{"commit":"abc1234"}}'), /<details open><summary>Rezultat<\/summary><pre>[^<]*abc1234[^<]*<\/pre><\/details>/);
  for (const folded of [page('{"summary":"Reloaded"}', {}), page('{"summary":"Reloaded"}', undefined, 'because')]) {
    assert.match(folded, /<details><summary>Rezultat și explicații AI<\/summary>/);
    assert.doesNotMatch(folded, /class="step-output"/);
  }
});

test('the poster of the first film leaves with it and comes back with it', () => {
  const script = /<script>([^]*)<\/script>/.exec(render(view('/runs/r1')))?.[1] ?? '';
  const choose = (dataset: { poster?: string }) => {
    const video = { src: '', poster: dataset.poster, dataset, removeAttribute: (name: string) => { if (name === 'poster') video.poster = undefined; } };
    const link = { href: '' };
    const mp4 = { href: '' };
    let change: (event: unknown) => void = () => {};
    const document = {
      addEventListener: (type: string, listener: (event: unknown) => void) => { if (type === 'change') change = listener; },
      querySelectorAll: () => [], getElementById: () => null,
      querySelector: (selector: string) => ({ '#video video': video, '[data-video-download]': link, '[data-video-download-mp4]': mp4 })[selector] ?? null,
    };
    runInNewContext(script, { document, setInterval: () => 0 });
    return (selectedIndex: number) => {
      change({ target: { value: `/film-${selectedIndex}.webm`, selectedIndex, matches: (selector: string) => selector === '[data-video-select]' } });
      return [video.src, link.href, mp4.href, video.poster];
    };
  };
  const withPoster = choose({ poster: '/shot.jpeg' });
  assert.deepEqual(withPoster(1), ['/film-1.webm', '/film-1.webm', '/film-1.mp4', undefined]);
  assert.deepEqual(withPoster(0), ['/film-0.webm', '/film-0.webm', '/film-0.mp4', '/shot.jpeg']);
  assert.deepEqual(choose({})(0), ['/film-0.webm', '/film-0.webm', '/film-0.mp4', undefined]);
});

test('a flow step whose raw checks the DB and also acts is a UI step: no DB title, count or skip note', () => {
  const mixed = { name: 'app.flowStep', status: 'passed', input: JSON.stringify({ index: 3, raw: { check: 'chat-proforma/organization', see: 'Proforma' } }, null, 2) };
  const page = render(view('/runs/r1', { runs: [run({ verifyDb: true })], steps: [mixed] })).split('<script>')[0];
  assert.match(page, /<span class="strong">Verifică ecranul: Proforma<code class="path">app\.flowStep<\/code>/);
  assert.doesNotMatch(page, /Verifică în DB/);
  assert.equal(/<dt>Verificări DB<\/dt><dd>([^<]*)<\/dd>/.exec(page)?.[1], 'Pornite · niciun pas DB în rulare');
  const off = render(view('/runs/r1', { runs: [run({ verifyDb: false })], steps: [{ ...mixed, status: 'skipped' }] })).split('<script>')[0];
  assert.doesNotMatch(off, /fără DB|nerulată/);
  assert.equal(/<dt>Verificări DB<\/dt><dd>([^<]*)<\/dd>/.exec(off)?.[1], 'Oprite');
});

test('a live recording row in the runs list says Creare live instead of an unavailable model', () => {
  const list = render(view('/runs', { runs: [run({ id: 'rec', recording: true, model: undefined }), run({ id: 'none', model: undefined })] }));
  const cell = (id: string) => new RegExp(`<tr data-href="/runs/${id}">[^]*?<td data-label="Model / Țintă">([^]*?)</td>`).exec(list)?.[1] ?? '';
  assert.match(cell('rec'), /Creare live/);
  assert.doesNotMatch(cell('rec'), /Model indisponibil/);
  assert.match(cell('none'), /Model indisponibil/);
});

test('Tools on a timeline: one frame for steps 3-6 gives one gallery item, the later steps link back to it', () => {
  const page = render(view('/runs/r1', { steps: toolsSteps, screenshots: [{ file: 'tools.png' }],
    frames: [{ file: 'tools.png', stepIndices: [2, 3, 4, 5] }] })).split('<script>')[0];
  assert.equal(/<ol class="shots"[^]*?<\/ol>/.exec(page)?.[0].match(/<li>/g)?.length, 1);
  assert.match(page, /data-shot="0" data-title="Verifică: [^"]+" data-steps="#1 · pașii 3, 4, 5, 6" aria-current="true">/);
  const step = (n: number) => new RegExp(`<li id="step-${n}"[^]*?</li>`).exec(page)?.[0] ?? '';
  assert.match(step(3), /<div class="step-shots"><a href="\/runs\/r1\/screenshots\/tools\.png" data-enlarge="0" [^>]*>\s*<img /);
  for (const n of [4, 5, 6]) assert.match(step(n), /class="same-shot" [^>]*data-enlarge="0"[^>]*>\s*Aceeași captură #1<\/a>/, `step ${n}`);
  assert.match(page, /<dt>Poze distincte<\/dt><dd>1<\/dd><\/div><div><dt>Cadre în cronologie<\/dt><dd>1<\/dd>/);
});

// T002: six files, seven frames 1 2 3 4 5 6 4; steps 8-10 on the return to image 4, the last one failed.
test('T002 on a timeline: a return to an image is its own item and the steps and the error open that later occurrence', () => {
  const at = (k: number) => Date.parse('2026-12-16T10:00:10.000Z') + k * 1000;
  const order = [1, 2, 3, 4, 5, 6, 4];
  const frames = order.map((n, k) => ({ file: `${n}.png`, capturedAt: at(k), stepIndices: k === 6 ? [7, 8, 9] : k === 5 ? [5, 6] : [k] }));
  const fileOf = (i: number) => frames.find(frame => frame.stepIndices.includes(i))!.file;
  const raw = (i: number) => (i === 0 ? { thread: 'Clienți noi' } : i === 9 ? { 'see-chat': 'totalul 120' } : { see: `ecran ${i + 1}` });
  const steps = Array.from({ length: 10 }, (_, i) => ({ name: 'app.flowStep', status: i === 9 ? 'failed' : 'passed',
    input: JSON.stringify({ index: i, raw: raw(i) }, null, 2), files: [fileOf(i)], ...(i === 9 ? { error: 'Totalul lipsește' } : {}) }));
  const screenshots = [1, 2, 3, 4, 5, 6].map(n => ({ file: `${n}.png`, capturedAt: at(n - 1) }));
  const page = render(view('/runs/r1', { runs: [run({ status: 'failed' })], steps, screenshots, frames })).split('<script>')[0];

  assert.match(page, /<h2 id="shots-title">Galerie foto \(7\)<\/h2>/);
  assert.equal(/<ol class="shots"[^]*?<\/ol>/.exec(page)?.[0].match(/<li>/g)?.length, 7);
  const item = (k: number) => new RegExp(`<a href="/runs/r1/screenshots/4\\.png" data-shot="${k}" [^>]*>[^]*?<time datetime="${new Date(at(k)).toISOString()}">`);
  assert.match(page, item(3), 'image 4 first, at its own time');
  assert.match(page, item(6), 'image 4 again as the 7th item, at its own later time');
  assert.match(page, /7 cadre din 6 imagini distincte/);
  assert.match(page, /data-shot="6" data-title="Verifică ecranul: ecran 8" data-steps="#7 · pașii 8, 9, 10 · revenire la #4">/);

  const step = (n: number) => new RegExp(`<li id="step-${n}"[^]*?</li>`).exec(page)?.[0] ?? '';
  assert.match(step(4), /data-enlarge="3"/);
  assert.match(step(8), /<a href="\/runs\/r1\/screenshots\/4\.png" data-enlarge="6" [^>]*>\s*<img /);
  for (const n of [9, 10]) assert.match(step(n), /class="same-shot" [^>]*data-enlarge="6"[^>]*>\s*Aceeași captură #7<\/a>/, `step ${n}`);
  for (const n of [8, 9, 10]) assert.doesNotMatch(step(n), /data-enlarge="3"/, `step ${n} never opens the first occurrence`);
  assert.match(step(1), /<span class="strong">Scrie în chat: „Clienți noi”<code class="path">app\.flowStep<\/code>/);

  assert.match(page, /Primul pas picat: <a href="#step-10">Verifică în chat: totalul 120<\/a><code class="path">app\.flowStep<\/code><\/h2>/);
  assert.match(page, /<button type="button" data-enlarge="6">Vezi captura erorii<\/button>/);
  assert.match(page, /<dt>Poze distincte<\/dt><dd>6<\/dd><\/div><div><dt>Cadre în cronologie<\/dt><dd>7<\/dd>/);
  assert.match(page, /<nav class="jump">[^]*?<\/svg>10 pași · 6 capturi<\/a>/, 'the jump bar keeps counting files');
});

test('an e2e preparation failure names the dependency scenario and its operation; the app chat model stays apart from Midscene', () => {
  const casePath = 'cases/e2e/catalog/t864-chat-e2e-ceo-summary.yaml';
  const steps = [
    { name: 'beforeAll app.pairLogin', status: 'passed' },
    { name: 'app.flowOpen', status: 'failed', input: '{"name": "catalog/t864-chat-e2e-ceo-summary"}', error: 'dependency failed' },
  ];
  const page = (over: Partial<View> = {}, model?: string) => render(view('/runs/r1', {
    runs: [run({ casePath, status: 'failed', model: 'claude-haiku-5-5', actualModel: model, steps })], steps,
    screenshots: [{ file: 'a.png' }], frames: [{ file: 'a.png', stepIndices: [1] }], ...over,
  })).split('<script>')[0];
  const t864 = page({ flowEvidence: { scenario: 'T862', operation: 'thread', model: 'Muse Spark 1.3 Contributor' } });
  assert.match(t864, /<p class="strong">A eșuat pregătirea în T862, pasul thread\.<\/p>/);
  assert.match(t864, /<dt>Chat aplicație, model selectat<\/dt><dd>Muse Spark 1\.3 Contributor<\/dd>/);
  assert.match(t864, /<dt>Model Midscene cerut<\/dt><dd>claude-haiku-5-5<\/dd>/);
  assert.doesNotMatch(t864, /Model Midscene folosit|Model cerut|Model folosit/);
  assert.doesNotMatch(t864, /Vezi captura erorii/);
  assert.match(t864, /<button type="button" data-enlarge="0">Vezi captura de după curățare<\/button>/);
  assert.match(t864, /Captura e făcută după curățare, deci poate fi mai târzie decât eroarea\./);
  assert.match(page({}, 'claude-haiku-5-5'), /<dt>Model Midscene folosit<\/dt><dd>claude-haiku-5-5<\/dd>/);

  const own = page({ flowEvidence: { scenario: 'T864', operation: 'see-chat' } });
  assert.match(own, /A eșuat la pasul see-chat\./);
  assert.doesNotMatch(own, /pregătirea în|Chat aplicație/);
  assert.doesNotMatch(page({ flowEvidence: { model: 'Muse Spark 1.3 Contributor' } }), /A eșuat (?:la|pregătirea)/, 'nothing invented');

  const smoke = [{ name: 'app.flowSmoke', status: 'failed', error: 'smoke failed' }];
  const smoked = page({ steps: smoke, frames: [{ file: 'a.png', stepIndices: [0] }] });
  assert.doesNotMatch(smoked, /Vezi captura erorii/);
  assert.match(smoked, /data-enlarge="0">Vezi captura de după curățare</);
});

test('an evaluation without media shows a server-side panel with its identifiers and verdict, no empty gallery', () => {
  const evaluation = run({ id: 'ev1', casePath: 'cases/eval/chat/ask.yaml', status: 'failed', error: 'Răspunsul nu conține factura', midsceneId: 'mid-7' });
  const page = render(view('/runs/ev1', { runs: [evaluation], screenshots: [], steps: [] })).split('<script>')[0];
  const panel = /<article class="panel" id="capturi">[^]*?<\/article>/.exec(page)?.[0] ?? '';
  assert.match(panel, /<h2>Evaluare pe server, fără interacțiune în browser<\/h2>/);
  assert.match(panel, /<dt>Caz<\/dt><dd>cases\/eval\/chat\/ask\.yaml<\/dd>/);
  assert.match(panel, /<dt>ID rulare<\/dt><dd>ev1<\/dd>/);
  assert.match(panel, /<dt>ID Midscene<\/dt><dd>mid-7<\/dd>/);
  assert.match(panel, /<dt>Verdict<\/dt><dd><span class="badge s-failed">[^]*?Picată<\/span> <span class="clip" title="Răspunsul nu conține factura">/);
  assert.doesNotMatch(page, /Galerie foto|data-carousel|shot-viewer|videoul/i);
  assert.doesNotMatch(render(view('/runs/ev1', { runs: [{ ...evaluation, midsceneId: undefined }], screenshots: [] })), /ID Midscene<\/dt><dd>mid/);
  assert.match(render(view('/runs/ev1', { runs: [evaluation], screenshots: [{ file: 'a.png' }] })), /Galerie foto \(1\)/, 'captures, if any, still show');
});

// The page script on a stub of the gallery: three thumbnails in a strip, the big image and the viewer's, the rows.
const carousel = () => {
  const script = /<script>([^]*)<\/script>/.exec(render(view('/runs/r1')))?.[1] ?? '';
  let now = 10_000;
  const at = (map: Record<string, unknown>) => (selector: string) => selector.split(', ').map((one) => map[one]).find(Boolean) ?? null;
  const strip = { scrollLeft: 0, clientWidth: 260 };
  const region = { closest: at({}) } as { closest: (selector: string) => unknown };
  region.closest = at({ '[data-carousel]': region });
  const links = [0, 1, 2].map((index) => {
    const attributes = new Map<string, string>(index === 0 ? [['aria-current', 'true']] : []);
    const link = {
      href: `/shots/${index}.png`,
      dataset: { shot: String(index), title: index === 1 ? 'Salvează' : '', ...(index === 1 && { text: 'Salvează formularul cu toate câmpurile', steps: '#2 · pasul 4' }) } as Record<string, string>,
      attributes,
      parentElement: { offsetLeft: index * 128, offsetWidth: 120 },
      querySelector: () => ({ alt: `Captura ${index + 1} din 3` }),
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      closest: at({}),
    };
    link.closest = at({ 'a[data-shot]': link, '.shots': strip, '[data-carousel]': region });
    return link;
  });
  const stage = { dataset: { shotOpen: '' }, closest: at({}) };
  stage.closest = at({ '[data-shot-open]': stage, '[data-swipe]': stage, '[data-carousel]': region });
  const viewerImage = { closest: at({}) };
  viewerImage.closest = at({ '[data-swipe]': viewerImage });
  const outside = { closest: at({}) };
  const enlarge = { dataset: { enlarge: '2', title: 'Pasul picat', text: 'Pasul picat, textul întreg' }, closest: at({}) };
  enlarge.closest = at({ '[data-enlarge]': enlarge });
  const images = [{ src: '', alt: '' }, { src: '', alt: '' }];
  const anchors = [{ href: '' }, { href: '' }, { href: '' }];
  const titles = [{ textContent: '' }, { textContent: '' }];
  const texts = [{ textContent: '' }, { textContent: '' }];
  const frames = [{ textContent: '1 / 3' }, { textContent: '1 / 3' }];
  const viewer = { open: false, showModal() { viewer.open = true; } };
  // The one film, before its metadata; its play() is refused, as an autoplay policy would.
  const film = {
    readyState: 0, currentTime: -1, plays: 0, waiting: [] as (() => void)[],
    addEventListener: (type: string, listener: () => void) => { if (type === 'loadedmetadata') film.waiting.push(listener); },
    play: () => { film.plays++; return Promise.reject(Error('NotAllowedError')); },
  };
  const seekLink = (sec: number) => {
    const link = { dataset: { seek: String(sec) }, closest: at({}) };
    link.closest = at({ '[data-seek]': link });
    return link;
  };
  const visualViewport = { scale: 1 };
  const listeners = new Map<string, (event: unknown) => void>();
  const all: Record<string, unknown[]> = {
    'a[data-shot]': links, '[data-shot-img]': images, '[data-shot-title]': titles, '[data-shot-text]': texts, '[data-frame]': frames,
    '[data-shot-open], [data-shot-original], [data-shot-download]': anchors,
  };
  const document = {
    defaultView: { visualViewport, addEventListener: () => {} },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    querySelectorAll: (selector: string) => all[selector] ?? [],
    querySelector: (selector: string) => (selector === '#video video' ? film : null),
    getElementById: (id: string) => (id === 'shot-viewer' ? viewer : null),
  };
  runInNewContext(script, { document, setInterval: () => 0, Date: { now: () => now } });
  let prevented = false;
  const fire = (type: string, event: object) => {
    prevented = false;
    listeners.get(type)?.({ detail: 1, preventDefault: () => { prevented = true; }, ...event });
    return prevented;
  };
  const point = (x: number, y: number) => ({ clientX: x, clientY: y });
  const swipe = (target: object, dx: number, dy: number, fingers = 1) => {
    fire('touchstart', { target, touches: Array.from({ length: fingers }, () => point(200, 300)) });
    fire('touchend', { target, touches: [], changedTouches: [point(200 + dx, 300 + dy)] });
  };
  const key = (target: object, key: string, extra = {}) => fire('keydown', { target, key, ...extra });
  const current = () => links.findIndex((link) => link.attributes.get('aria-current') === 'true');
  return {
    strip, links, stage, viewerImage, outside, enlarge, region, images, anchors, titles, texts, frames, viewer, visualViewport,
    film, seekLink, fire, swipe, key, current, later: () => { now += 1000; },
  };
};

test('a seek link starts the film at its second, zero included, once the metadata is known; a refused play stays quiet', async () => {
  const c = carousel();
  assert.equal(c.fire('click', { target: c.seekLink(0) }), false, 'the #video anchor still scrolls to the film');
  assert.equal(c.film.currentTime, -1, 'no seek before the metadata');
  assert.equal(c.film.plays, 1);
  c.film.waiting.forEach((listener) => listener());
  assert.equal(c.film.currentTime, 0, 'second zero once loadedmetadata fires');
  c.film.readyState = 1;
  c.fire('click', { target: c.seekLink(24) });
  assert.equal(c.film.currentTime, 24, 'a loaded film seeks at once');
  assert.equal(c.film.waiting.length, 1);
  assert.equal(c.film.plays, 2);
  c.fire('click', { target: c.outside });
  assert.equal(c.film.plays, 2, 'other clicks leave the film alone');
  await new Promise((resolve) => setImmediate(resolve));
});

test('the carousel: a thumbnail changes the big image without opening the viewer and scrolls only the strip', () => {
  const c = carousel();
  assert.equal(c.strip.scrollLeft, 0, 'nothing moves at start');
  assert.ok(c.fire('click', { target: c.links[2] }), 'the plain link to the file does not open');
  assert.equal(c.current(), 2);
  assert.deepEqual(c.frames.map((frame) => frame.textContent), ['3 / 3', '3 / 3']);
  assert.deepEqual(c.images, [{ src: '/shots/2.png', alt: 'Captura 3 din 3' }, { src: '/shots/2.png', alt: 'Captura 3 din 3' }]);
  assert.deepEqual(c.anchors.map((anchor) => anchor.href), ['/shots/2.png', '/shots/2.png', '/shots/2.png']);
  assert.deepEqual(c.titles.map((title) => title.textContent), ['Captura 3 din 3', 'Captura 3 din 3']);
  assert.equal(c.links.filter((link) => link.attributes.has('aria-current')).length, 1, 'one selected thumbnail');
  assert.equal(c.strip.scrollLeft, 256 - (260 - 120) / 2, 'the strip centres the thumbnail');
  assert.equal(c.viewer.open, false);

  assert.deepEqual(c.texts.map((text) => text.textContent), ['', '']);
  c.fire('click', { target: c.links[1] });
  assert.deepEqual(c.titles.map((title) => title.textContent), ['Salvează', 'Salvează'], 'the step title');
  assert.deepEqual(c.texts.map((text) => text.textContent), Array(2).fill('#2 · pasul 4 · Salvează formularul cu toate câmpurile'), 'its steps and full text under the bar');
  c.fire('click', { target: c.stage });
  assert.equal(c.viewer.open, true, 'a tap on the big image opens the viewer on the same capture');
  assert.equal(c.current(), 1);
});

test('the carousel: the arrows work only in the gallery or the open viewer, and leave Alt+← to the browser', () => {
  const c = carousel();
  assert.equal(c.key(c.outside, 'ArrowRight'), false, 'no capture outside the gallery');
  assert.equal(c.current(), 0);
  assert.equal(c.key(c.region, 'ArrowLeft'), true);
  assert.equal(c.current(), 2, 'wraps around');
  assert.equal(c.key(c.links[2], 'ArrowRight'), true, 'from a thumbnail too');
  assert.equal(c.current(), 0);
  assert.equal(c.key(c.region, 'ArrowRight', { altKey: true }), false);
  assert.equal(c.key(c.region, 'Enter'), false);
  assert.equal(c.current(), 0);
  c.fire('click', { target: c.enlarge });
  assert.equal(c.viewer.open, true, 'a step button opens the viewer');
  assert.equal(c.current(), 2);
  assert.deepEqual(c.titles.map((title) => title.textContent), ['Pasul picat', 'Pasul picat']);
  assert.deepEqual(c.texts.map((text) => text.textContent), ['Pasul picat, textul întreg', 'Pasul picat, textul întreg'], 'a step link brings its own text');
  assert.equal(c.key(c.outside, 'ArrowRight'), true, 'in the open viewer');
  assert.equal(c.current(), 0);
  c.key(c.outside, 'ArrowRight');
  assert.deepEqual(c.texts.map((text) => text.textContent), Array(2).fill('#2 · pasul 4 · Salvează formularul cu toate câmpurile'), 'the arrows bring the capture\'s own');
});

test('the carousel: a sideways swipe changes the capture and never opens the viewer; vertical, two-finger and zoomed ones do nothing', () => {
  const c = carousel();
  c.swipe(c.stage, -80, 10);
  assert.equal(c.current(), 1, 'left goes forward');
  c.fire('click', { target: c.stage });
  assert.equal(c.viewer.open, false, 'the click that ends a swipe is ignored');
  c.swipe(c.stage, 80, -10);
  assert.equal(c.current(), 0, 'right goes back');

  c.swipe(c.stage, 50, 120);
  c.swipe(c.stage, 20, 0);
  c.swipe(c.stage, -120, 0, 2);
  c.swipe(c.outside, -120, 0);
  c.visualViewport.scale = 2;
  c.swipe(c.stage, -120, 0);
  c.visualViewport.scale = 1;
  assert.equal(c.current(), 0, 'scroll, short move, pinch, swipe elsewhere, zoomed page');

  c.later();
  c.fire('click', { target: c.stage });
  assert.equal(c.viewer.open, true, 'a later tap opens the viewer');
  c.swipe(c.viewerImage, -80, 0);
  assert.equal(c.current(), 1, 'the viewer swipes too');
  c.viewer.open = false;
  c.fire('click', { target: c.enlarge });
  assert.equal(c.viewer.open, true, 'a step button right after a swipe still opens');
  assert.equal(c.current(), 2);
});

test('no iframe and no external resource on any page', () => {
  for (const path of ['/runs', '/cases', '/runs/r1', '/elsewhere']) {
    const page = render(view(path));
    assert.doesNotMatch(page, /<iframe/i, path);
    assert.doesNotMatch(page, /(src|href|action)="(https?:)?\/\//i, path);
    assert.doesNotMatch(page, /@import|url\(/i, path);
  }
});

test('hostile values in every field come out escaped', () => {
  const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
  const hostile = run({
    id: `r"><svg onload=alert(3)>`,
    title: evil,
    casePath: evil,
    status: 'failed',
    model: evil,
    actualModel: evil,
    target: evil,
    parentId: evil,
    hash: evil,
    midsceneId: evil,
    report: evil,
    error: evil,
    warnings: [evil],
    steps: [{ name: evil, status: evil, error: evil }],
    commit: evil,
    batchId: evil,
  });
  const base = view('/runs', {
    runs: [hostile],
    cases: [{ path: evil, title: evil, tags: [evil], hash: 'other', error: evil }],
    models: [evil],
    targets: [evil],
    csrf: evil,
    message: evil,
    screenshots: [{ file: evil, capturedAt: Number.NaN }],
    frames: [{ file: evil, capturedAt: Number.NaN, stepIndices: [] }],
    flowEvidence: { scenario: evil, operation: evil, model: evil },
    analyses: [{ body: evil, author: evil, createdAt: evil, videoSec: 0 }, { body: evil, author: evil, createdAt: evil }],
  });
  const q = encodeURIComponent(evil);
  for (const path of [
    '/',
    '/runs',
    `/runs?case=${q}&model=${q}&target=${q}&status=${q}`,
    `/cases?q=${q}&tag=${q}`,
    `/runs/${encodeURIComponent(hostile.id)}`,
  ]) {
    const page = render({ ...base, url: new URL(path, 'http://console.test') });
    assert.equal(page.match(/<script/g)?.length, 1, `${path}: only the console's own script`);
    assert.doesNotMatch(page, /<svg onload|<img src=x/, path);
    assert.equal(page.match(/<img /g)?.length ?? 0, path.startsWith('/runs/') ? 3 : 0, `${path}: only the gallery's own images`);
    assert.ok(!page.includes(evil), path);
    assert.match(page, /&#60;script&#62;alert\(1\)/, path);
  }
});

test('dashboard shows latest zone health, failure links and media without rendering rerun forms', () => {
  const runs = [run({ status: 'failed', steps: [{ name: 'Login', status: 'failed' }] })];
  const media = new Map([['r1', { screenshotCount: 3, firstScreenshot: 'first.png', hasVideo: true }]]);
  for (const path of ['/', '/dashboard']) {
    const page = render(view(path, { runs, media }));
    assert.match(page, /<h1>Dashboard<\/h1>/);
    assert.equal(page.match(/class="panel kpi"/g)?.length, 6);
    assert.match(page, /class="panel kpi" href="\/runs\?video=1"><span>🎬 Cu video<\/span><strong>1</);
    assert.match(page, /class="panel kpi" href="\/runs\?photo=1"><span>📷 Cu foto<\/span><strong>1</);
    assert.match(page, /href="\/runs\/r1#capturi"/);
    assert.match(page, /href="\/cases\?zone=Negrupate"/);
    assert.match(page, /href="\/runs\/r1#step-1"/);
    assert.match(page, /href="\/runs\/r1#video"/);
    assert.match(page, /width="96" height="60" loading="lazy" src="\/runs\/r1\/screenshots\/first.png"/);
    assert.doesNotMatch(page, /<dialog id="rerun-|innerHTML|onclick=/);
  }
});

// Two browser tests (one native, one cases/e2e/ chat port that lands in Arhivă) and two evaluations in Chat,
// one of them moved by hand into Chat / Mutate.
const kinds = [
  { path: 'cases/01-org.yaml', title: 'Organizație', tags: ['crm'], hash: 'h1' },
  { path: 'cases/e2e/chat/ask.yaml', title: 'Chat în browser', tags: ['zona:Chat', 'chat'], hash: 'h2' },
  { path: 'cases/eval/crm/invoice.yaml', title: 'Evaluare factură', tags: ['zona:Evaluri', 'grup:crm'], hash: 'h3' },
  { path: 'cases/eval/chat/moved.yaml', title: 'Evaluare mutată', tags: ['zona:Evaluri'], hash: 'h4', placement: { zone: 'Chat', group: 'Mutate' } },
];
const kindRuns = [
  run({ id: 'web', casePath: kinds[0].path, status: 'failed' }),
  run({ id: 'chat', casePath: kinds[1].path }),
  run({ id: 'ev', casePath: kinds[2].path, status: 'failed' }),
  run({ id: 'moved', casePath: kinds[3].path, status: 'failed' }),
];
const boxes = (page: string) => [...page.matchAll(/form="batch" name="casePath" value="([^"]+)"/g)].map(([, path]) => path);
const tree = (page: string) => page.split('id="desktop-nav"')[1].split('<h2>Scurtături')[0];

test('every sidebar counts scenarios, including unrun cases, and links to their saved categories', () => {
  const cases = kinds.map(entry => ({ ...entry, placement: { zone: 'Salvate', group: 'Lot' } }));
  const runs = Array.from({ length: 12 }, (_, i) => run({ id: String(i), casePath: cases[0].path }));
  for (const path of ['/', '/settings', '/runs', '/runs?archive=1', '/runs/0', '/cases']) {
    const page = render(view(path, { cases, runs, archive: path.includes('archive=1') }));
    assert.equal(page.match(/Categorii <span>· scenarii<\/span>/g)?.length, 2, path);
    assert.equal(page.match(/href="\/cases\?zone=Salvate&#38;group=Lot"(?: aria-current="page")?><span>Lot<\/span><b>2<\/b>/g)?.length, 2, path);
    assert.doesNotMatch(tree(page), /href="\/runs\?zone=/);
  }
  for (const path of ['/runs/0', '/cases?case=' + encodeURIComponent(cases[0].path)]) {
    const page = render(view(path, { cases, runs }));
    assert.equal(page.match(/data-category="Salvate" open/g)?.length, 2);
    assert.equal(page.match(/group=Lot" aria-current="page"/g)?.length, 2);
  }
  const restored = render(view('/cases?useless=1&kind=eval', { cases, runs, useless: new Set([cases[2].path]) }));
  assert.match(tree(restored), /href="\/cases\?zone=Salvate&#38;group=Lot&#38;kind=eval&#38;useless=1"><span>Lot<\/span><b>1<\/b>/);
});

test('scenario rows link title and complete history, with actual reviewers and the latest declared correction', () => {
  const entry = kinds[0];
  const summary = { total: 7, archived: 6, reviewers: ['actual-reviewer'],
    latest: { hash: 'h1', author: '<QA>', body: 'Corecție <script>text</script>', createdAt: '2026-12-17T09:00:00.000Z' } };
  const data = { cases: kinds, runs: kindRuns, autoReviewModels: ['configured-reviewer'], scenarioSummaries: new Map([[entry.path, summary]]) };
  const page = render(view('/cases', data));
  const row = page.split(`data-path="${entry.path}"`)[1].split('</tr>')[0];
  assert.match(page, /<h1>Scenarii<\/h1>/);
  assert.match(row, /<a class="strong" href="\/cases\?case=cases%2F01-org.yaml">Organizație<\/a>/);
  assert.match(row, /href="\/cases\?case=cases%2F01-org.yaml">Istoric 7<\/a>/);
  assert.match(row, /Opinii primite: Actual Reviewer/);
  assert.match(row, /configured-reviewer/);
  assert.match(row, /Corecție &#60;script&#62;text&#60;\/script&#62;/);
  assert.match(row, /Autor declarat: &#60;QA&#62;/);
  assert.match(row, /<time datetime="2026-12-17T09:00:00.000Z">/);
  const stamp = (html: string) => /id="cases-live" data-live="([^"]+)"/.exec(html)![1];
  for (const change of [{ total: 8 }, { reviewers: ['another-reviewer'] }, { latest: { ...summary.latest, body: 'Actualizat' } }]) {
    assert.notEqual(stamp(page), stamp(render(view('/cases', { ...data, scenarioSummaries: new Map([[entry.path, { ...summary, ...change }]]) }))));
  }
  const evals = render(view('/cases?kind=eval', data));
  assert.match(evals, /href="\/cases\?case=cases%2Feval%2Fcrm%2Finvoice.yaml&#38;kind=eval">Istoric 0<\/a>/);
  assert.match(render(view('/runs/ev', { cases: kinds, runs: kindRuns })), /href="\/cases\?case=cases%2Feval%2Fcrm%2Finvoice.yaml&#38;kind=eval">Scenariu<\/a>/);
});

test('a selected scenario renders its complete history instead of the launch catalog', () => {
  for (const entry of [kinds[0], kinds[3]]) {
    const scenario = { casePath: entry.path, corrections: [], runs: [
      { ...run({ id: 'scenario-run', casePath: entry.path }), archived: true, analyses: [] },
    ] };
    const page = render(view('/cases?case=' + encodeURIComponent(entry.path), { cases: kinds, scenario }));
    assert.match(page, /id="scenario-live"/);
    assert.match(page, /href="\/runs\/scenario-run"/);
    assert.match(page, /Arhivată/);
    assert.doesNotMatch(page, /id="cases-live"|id="batch"/);
    assert.equal(page.match(/href="\/cases\?zone=[^"]+" aria-current="page"><span>/g)?.length, 2);
    const catalog = render(view(entry.path.includes('/eval/') ? '/cases?kind=eval' : '/cases', {
      cases: kinds, runs: [], scenarioSummaries: new Map([[entry.path, { total: 1, archived: 1, reviewers: [] }]]),
    }));
    const row = catalog.split(`data-path="${entry.path}"`)[1].split('</tr>')[0];
    const href = '/cases?case=' + encodeURIComponent(entry.path) + (entry.path.includes('/eval/') ? '&#38;kind=eval' : '');
    assert.ok(row.includes(`<a href="${href}">Doar în arhivă · 1</a>`));
    assert.doesNotMatch(row, /Niciodată/);
  }
});

test('Chromium: scenario titles and history links share one page, with catalog counts and live summaries', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  const entry = kinds[0];
  const summary = { total: 2, archived: 1, reviewers: ['actual-reviewer'],
    latest: { hash: entry.hash, author: 'Autor test', body: 'Corecție ' + 'x'.repeat(160), createdAt: '2026-12-17T09:00:00Z' } };
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://console.test' || route.request().method() !== 'GET') return route.abort();
    const selected = kinds.find(entry => entry.path === url.searchParams.get('case'));
    const data = view(url.href, { cases: kinds, runs: kindRuns, scenarioSummaries: new Map([[entry.path, summary]]),
      ...(selected ? { scenario: { casePath: selected.path, corrections: [], runs: kindRuns.filter(run => run.casePath === selected.path).map(run => ({ ...run, archived: false, analyses: [] })) } } : {}) });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(data) });
  });
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('http://console.test/cases');
    const row = page.locator(`tr[data-path="${entry.path}"]`);
    assert.equal(await row.locator('.row-tools a').innerText(), 'Istoric 2');
    assert.match(await row.locator('.scenario-summary').first().innerText(), /Actual Reviewer/);
    assert.equal(await row.locator('a.strong').getAttribute('href'), await row.locator('.row-tools a').getAttribute('href'));
    assert.equal(await row.getByRole('checkbox', { name: 'Selectează ' + entry.title }).count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${width}px catalog`);
    await row.locator('a.strong').focus();
    await page.keyboard.press('Enter');
    await page.locator('#scenario-live').waitFor();
    assert.equal(await page.locator('h1').innerText(), entry.title);
    assert.equal(await page.locator('#cases-live').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${width}px scenario`);
    await page.locator('#scenario-live a[href="/runs/web"]').click();
    await page.locator('#run-live').waitFor();
    const nav = page.locator(width <= 760 ? '#mobile-nav' : '#desktop-nav');
    if (width <= 760) await page.getByRole('button', { name: 'Deschide meniul' }).click();
    const category = nav.locator('[data-category="Negrupate"] summary a');
    assert.equal(await category.locator('span').innerText(), 'Negrupate');
    assert.equal(await category.locator('b').innerText(), '1');
    assert.equal(await category.getAttribute('aria-current'), 'page');
    await category.click();
    await page.waitForURL('**/cases?zone=Negrupate');
    await row.locator('.row-tools a').click();
    await page.locator('#scenario-live').waitFor();
  }
  await page.goto('http://console.test/cases');
  summary.total = 3;
  summary.latest.body = 'Corecție nouă';
  await page.clock.fastForward(5100);
  await page.getByRole('link', { name: 'Istoric 3', exact: true }).waitFor();
  assert.match(await page.locator('.scenario-correction').innerText(), /Corecție nouă/);
  await page.goto('http://console.test/cases?kind=eval');
  await page.locator(`tr[data-path="${kinds[2].path}"] a.strong`).click();
  await page.waitForURL('**/cases?case=*&kind=eval');
  assert.equal(await page.locator('#scenario-live h1').innerText(), kinds[2].title);
  assert.deepEqual(errors, []);
});

test('/cases and /runs open on browser tests, the archived cases/e2e/ chat port included, and count each tab', () => {
  const cases = render(view('/cases', { cases: kinds, runs: kindRuns }));
  assert.match(cases, /<a class="chip" href="\/cases" aria-current="page">Teste în browser <b>1<\/b><\/a>/);
  assert.match(cases, /<a class="chip" href="\/cases\?kind=eval">Evaluri <b>2<\/b><\/a>/);
  assert.deepEqual(boxes(cases), ['cases/01-org.yaml']);
  const archived = render(view(ARCHIVE_ZONE, { cases: kinds, runs: kindRuns }));
  assert.match(archived, /aria-current="page">Teste în browser/);
  assert.deepEqual(boxes(archived), ['cases/e2e/chat/ask.yaml']);
  assert.doesNotMatch(tree(cases), /data-category="Evaluri"|Mutate/);
  assert.match(tree(cases), /href="\/cases\?zone=Arhiv%C4%83"><span>Arhivă<\/span><b>1<\/b>/);
  const runs = render(view('/runs', { cases: kinds, runs: kindRuns }));
  assert.match(runs, /<a class="chip" href="\/runs" aria-current="page">Teste în browser <b>2<\/b><\/a>/);
  assert.match(runs, /<a class="chip" href="\/runs\?kind=eval">Evaluri <b>2<\/b><\/a>/);
  assert.match(runs, /data-href="\/runs\/web"/);
  assert.match(runs, /data-href="\/runs\/chat"/);
  assert.doesNotMatch(runs, /data-href="\/runs\/(ev|moved)"|Ascunde evaluri/);
  assert.match(runs, /<b>1<\/b> Picate/);
  const hidden = render(view('/runs?hideEvals=1', { cases: kinds, runs: kindRuns }));
  assert.match(hidden, /aria-current="page">Teste în browser/);
  assert.doesNotMatch(hidden, /data-href="\/runs\/(ev|moved)"/);
});

test('?kind=eval shows only evaluations, a hand-moved one included, and its tree, filters and pages keep kind=eval', () => {
  const cases = render(view('/cases?kind=eval&video=1', { cases: kinds, runs: kindRuns, media: new Map([['moved', { hasVideo: true, screenshotCount: 0 }]]) }));
  assert.match(cases, /<a class="chip" href="\/cases\?video=1">Teste în browser <b>1<\/b><\/a>/, 'the archived e2e port is not counted');
  assert.match(cases, /<a class="chip" href="\/cases\?kind=eval&#38;video=1" aria-current="page">Evaluri <b>2<\/b><\/a>/);
  assert.deepEqual(boxes(cases), ['cases/eval/chat/moved.yaml'], 'select-all ticks only what this tab shows');
  assert.match(cases, /Selectează toate cazurile afișate/);
  assert.match(cases, /<input type="hidden" name="kind" value="eval">/);
  assert.match(cases, /href="\/cases\?kind=eval" aria-current="true">Cu video/);
  assert.match(cases, /<a href="\/cases\?kind=eval">Resetează<\/a>/);
  assert.match(tree(cases), /href="\/cases\?zone=Chat&#38;group=Mutate(?:&#38;kind=eval)?"><span>Mutate<\/span><b>1<\/b>/);
  assert.match(tree(cases), /href="\/cases\?zone=Chat&#38;group=CRM(?:&#38;kind=eval)?"><span>CRM<\/span><b>1<\/b>/);
  assert.match(tree(cases), /href="\/cases\?zone=Chat(?:&#38;kind=eval)?"><span>Chat<\/span><b>2<\/b>/);
  const both = ['cases/eval/chat/moved.yaml', 'cases/eval/crm/invoice.yaml'];
  assert.deepEqual(sorted(boxes(render(view('/cases?zone=Chat&kind=eval', { cases: kinds, runs: kindRuns })))), both);
  assert.deepEqual(sorted(boxes(render(view('/cases?zone=Chat', { cases: kinds, runs: kindRuns })))), both, 'zone=Chat opens the evaluations');

  const many = Array.from({ length: 55 }, (_, i) => run({ id: 'e' + i, casePath: kinds[2].path, queuedAt: `2026-12-15T10:${String(i).padStart(2, '0')}:00.000Z` }));
  const runs = render(view('/runs?kind=eval', { cases: kinds, runs: [...kindRuns, ...many] }));
  assert.match(runs, /<a class="chip" href="\/runs\?kind=eval" aria-current="page">Evaluri <b>57<\/b><\/a>/);
  assert.match(runs, /<span>57 de rulări<\/span>/);
  assert.match(runs, /href="\/runs\?kind=eval&#38;page=2">Înainte/);
  assert.match(runs, /href="\/runs\?kind=eval&#38;status=failed"><b>2<\/b> Picate/);
  assert.match(runs, /<input type="hidden" name="kind" value="eval">/);
  assert.match(tree(runs), /href="\/cases\?zone=Chat&#38;group=Mutate(?:&#38;kind=eval)?"><span>Mutate<\/span><b>1<\/b>/);
  assert.doesNotMatch(runs, /data-href="\/runs\/(web|chat)"/);
});

test('old ?zone=Evaluri links open the evaluations tab on Chat and ?case= shows that case on its own tab', () => {
  const legacy = render(view('/runs?zone=Evaluri', { cases: kinds, runs: kindRuns }));
  assert.match(legacy, /aria-current="page">Evaluri/);
  assert.match(legacy, /data-href="\/runs\/ev"/);
  assert.match(legacy, /data-href="\/runs\/moved"/, 'Evaluri is an alias of Chat');
  assert.doesNotMatch(legacy, /data-href="\/runs\/(web|chat)"/);
  assert.match(legacy, /<a class="chip" href="\/runs\?kind=eval">Evaluri ×<\/a>/, 'dropping the zone stays on the tab');
  assert.deepEqual(sorted(boxes(render(view('/cases?zone=Evaluri', { cases: kinds, runs: kindRuns })))), ['cases/eval/chat/moved.yaml', 'cases/eval/crm/invoice.yaml']);
  const history = render(view('/runs?case=cases%2Feval%2Fcrm%2Finvoice.yaml', { cases: kinds, runs: kindRuns }));
  assert.match(history, /aria-current="page">Evaluri/);
  assert.match(history, /data-href="\/runs\/ev"/);
  assert.doesNotMatch(history, /data-href="\/runs\/(web|chat|moved)"/);
  assert.match(history, /<a class="chip" href="\/runs\?kind=eval">cases\/eval\/crm\/invoice.yaml ×<\/a>/);
});

test('a run page names its kind and the dashboard keeps evaluations out of the browser rate and failures', () => {
  assert.match(render(view('/runs/ev', { cases: kinds, runs: kindRuns })), /· Evaluare<\/p>/);
  assert.match(render(view('/runs/chat', { cases: kinds, runs: kindRuns })), /· Test în browser · Cu verificări DB<\/p>/);
  const page = render(view('/', { cases: kinds, runs: kindRuns }));
  assert.match(page, /Pass rate<\/span><strong>50%/);
  assert.match(page, /href="\/runs"><span>Rulări<\/span><strong>2<\/strong>/);
  assert.match(page, /href="\/runs\?kind=eval"><span>Evaluri<\/span><strong>2<\/strong><div>0 reușite · 2 picate<\/div>/);
  assert.match(page, /href="\/cases"><span>Cazuri<\/span><strong>1<\/strong>/, 'the archived e2e port is not an active case');
  const healthRows = page.split('Sănătate pe categorii')[1].split('</section>')[0];
  assert.match(healthRows, /href="\/cases\?zone=Negrupate"/);
  assert.doesNotMatch(healthRows, /Arhiv/, 'only active categories');
  const failures = page.split('Ultimele rulări picate')[1].split('</section>')[0];
  assert.match(failures, /href="\/runs\/web"/);
  assert.doesNotMatch(failures, /\/runs\/(ev|moved)/);
  assert.match(page, /<h2>Sănătate pe categorii<\/h2><a href="\/cases\?kind=eval">Evaluri<\/a>/);
  assert.doesNotMatch(page, /href="\/cases\?zone=Evaluri"/);
});

const archiveLive = (page: string) => /<div id="archive-live" data-live="(\w+)">([^]*?)\n<\/div>/.exec(page);

test('the archive button shows only with a batch key and finished runs; its dialog posts csrf and archiveKey alone', () => {
  const page = render(view('/runs?status=failed', { archiveKey: 'k1', archiveCount: 7 }));
  const [, stamp, region] = archiveLive(page)!;
  assert.match(region, /<button type="button" data-open="archive-runs">Arhivează rulările<\/button>/);
  const form = /<dialog id="archive-runs"[^]*?<\/dialog>/.exec(region)![0];
  assert.match(form, /<form method="post" action="\/runs\/archive">/);
  assert.deepEqual([...form.matchAll(/ name="([^"]+)"(?: value="([^"]*)")?/g)].map(([, name, value]) => [name, value]),
    [['csrf', 'tok'], ['archiveKey', 'k1']]);
  assert.match(form, /Arhivezi 7 rulări terminate\?/);
  assert.match(form, /teste în browser și evaluări, indiferent de filtrele alese/);
  assert.match(form, /Video-urile, capturile și rapoartele rămân\. Rulările în coadă, active sau blocate rămân în listă\./);
  assert.match(form, /<button type="submit" class="primary">Arhivează 7 rulări<\/button>/);
  // The number and the key change the region's digest, so a live refresh never leaves an old key under a new number.
  assert.notEqual(archiveLive(render(view('/runs', { archiveKey: 'k1', archiveCount: 8 })))![1], stamp);
  assert.notEqual(archiveLive(render(view('/runs', { archiveKey: 'k2', archiveCount: 7 })))![1], stamp);

  for (const over of [{}, { archiveCount: 7 }, { archiveKey: 'k1' }, { archiveKey: 'k1', archiveCount: 0 }]) {
    const none = render(view('/runs', over));
    assert.ok(archiveLive(none), 'the empty region stays for the live refresh');
    assert.doesNotMatch(none, /Arhivează rulările|\/runs\/archive/);
  }
});

test('the cancel button shows only while a batch is active; each batch has its own submit', () => {
  const activeBatches = [
    { id: 'b1', title: 'Factura', queuedAt: '2026-12-19T09:00:00.000Z', queued: 49, running: 1 },
    { id: 'b2', title: 'Portal', queuedAt: '2026-12-19T09:10:00.000Z', queued: 1, running: 0 },
  ];
  const page = render(view('/runs', { activeBatches }));
  assert.match(page, /<button type="button" data-open="cancel-runs">Anulează rulările<\/button>/);
  const form = /<dialog id="cancel-runs"[^]*?<\/dialog>/.exec(page)![0];
  assert.match(form, /<form method="post" action="\/runs\/cancel">/);
  assert.deepEqual([...form.matchAll(/ name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]),
    [['csrf', 'tok'], ['batchId', 'b1'], ['batchId', 'b2']]);
  assert.match(form, /49 în coadă, 1 în lucru/);
  assert.match(form, /Anulează 50 de rulări<\/button>/);
  assert.match(form, /Portal, pornit/);

  const none = render(view('/runs', { activeBatches: [] }));
  assert.match(none, /id="cancel-live"/, 'the empty region stays for the live refresh');
  assert.doesNotMatch(none, /Anulează rulările|\/runs\/cancel/);
});

test('the archive keeps archive=1 in its history controls while categories open scenarios', () => {
  const many = Array.from({ length: 55 }, (_, i) => run({ id: 'e' + i, casePath: kinds[2].path, queuedAt: `2026-12-15T10:${String(i).padStart(2, '0')}:00.000Z` }));
  // The server sends the archived history; the fixture's runs stand for it.
  const runs = [...kindRuns, ...many];
  const history = snapshotHistory(runs, undefined, { kind: 'eval' }, kinds);
  const page = render(view('/runs?archive=1&kind=eval', { archive: true, archiveKey: 'k1', archiveCount: 3, cases: kinds, runs, history }));
  assert.match(page, /<title>Arhivă · TestPigeon<\/title>/);
  assert.match(page, /<h1>Arhivă<\/h1>/);
  assert.match(page, /<a class="button" href="\/runs\?kind=eval">← Rulări curente<\/a>/);
  assert.match(page, /<input type="hidden" name="archive" value="1">/);
  assert.match(page, /<a href="\/runs\?archive=1&#38;kind=eval">Resetează<\/a>/);
  assert.match(page, /href="\/runs\?archive=1&#38;kind=eval&#38;page=2">Înainte/);
  assert.match(page, /href="\/runs\?archive=1&#38;kind=eval&#38;status=failed"><b>2<\/b> Picate/);
  assert.match(page, /href="\/runs\?archive=1&#38;kind=eval&#38;video=1">Cu video/);
  assert.match(page, /<a class="chip" href="\/runs\?archive=1">Teste în browser/);
  assert.match(page, /<a class="chip" href="\/runs\?archive=1&#38;kind=eval" aria-current="page">Evaluri/);
  assert.match(tree(page), /href="\/cases\?zone=Chat&#38;group=Mutate(?:&#38;kind=eval)?"><span>Mutate/);
  assert.doesNotMatch(page, /id="archive-live"|Arhivează rulările|\/runs\/archive/);
  assert.equal(page.match(/<a href="\/runs\?archive=1&#38;kind=eval" aria-current="page"><svg[^]*?<\/svg>Arhivă rulări<\/a>/g)?.length, 2, 'desktop and mobile');
  assert.match(page, /<a href="\/runs\?kind=eval"><svg[^]*?<\/svg>Rulări<b/);

  const empty = render(view('/runs?archive=1', { archive: true, runs: [] }));
  assert.match(empty, /<h2>Nicio rulare arhivată<\/h2>/);
  assert.doesNotMatch(empty, /Nicio rulare pentru filtrele alese|Mergi la Cazuri/);
});

test('the sidebar links Arhivă rulări on its kind tab, desktop and mobile; current pages leave it unmarked', () => {
  const browser = render(view('/runs'));
  assert.equal(browser.match(/<a href="\/runs\?archive=1"><svg[^]*?<\/svg>Arhivă rulări<\/a>/g)?.length, 2);
  assert.match(browser, /<title>Rulări · TestPigeon<\/title>/);
  const evals = render(view('/runs?kind=eval', { cases: kinds, runs: kindRuns }));
  assert.equal(evals.match(/<a href="\/runs\?archive=1&#38;kind=eval"><svg[^]*?<\/svg>Arhivă rulări<\/a>/g)?.length, 2);
  assert.doesNotMatch(tree(evals), /zone=[^"]*archive=1/);
});

test('an archived run page says Arhivată, leads back to the archive on its tab and keeps media, report and re-run', () => {
  const page = render(view('/runs/ev', { archive: true, cases: kinds, runs: kindRuns, screenshots: [{ file: 'a.png' }] }));
  assert.match(page, /<span class="tag">Arhivată<\/span>/);
  assert.match(page, /<div class="crumb"><a href="\/runs\?archive=1&#38;kind=eval">Arhivă<\/a> \/ <a href="\/cases\?case=cases%2Feval%2Fcrm%2Finvoice.yaml&#38;kind=eval">Scenariu<\/a> \/ <h1>/);
  assert.match(page, /href="\/runs\/ev\/screenshots\/a.png"/);
  assert.match(page, /href="\/runs\/ev\/report"/);
  assert.match(page, /data-open="rerun-ev"/);
  assert.match(page, /<a href="\/runs\?archive=1&#38;kind=eval" aria-current="page"><svg/);
  const current = render(view('/runs/web', { cases: kinds, runs: kindRuns }));
  assert.match(current, /<div class="crumb"><a href="\/runs">Rulări<\/a> \/ <a href="\/cases\?case=cases%2F01-org.yaml">Scenariu<\/a> \/ <h1>/);
  assert.doesNotMatch(current, /Arhivată/);
});

test('case filters use the latest run, keep the category and support old media links', () => {
  const cases = ['a', 'b', 'c'].map(path => ({ path, title: path, tags: ['zona:E2E', 'grup:crm'], hash: path }));
  const runs = [run({ id: 'old', casePath: 'a', queuedAt: '2026-01-01' }), run({ id: 'a', casePath: 'a' }), run({ id: 'b', casePath: 'b' })];
  const media = new Map([
    ['old', { hasVideo: true, screenshotCount: 1 }],
    ['a', { hasVideo: false, screenshotCount: 2 }],
    ['b', { hasVideo: true, screenshotCount: 0 }],
  ]);
  const page = (query: string) => render(view('/cases?zone=E2E&group=CRM&' + query, { cases, runs, media }));
  const video = page('video=1');
  assert.match(video, /href="\/cases\?zone=E2E&#38;group=CRM" aria-current="true">Cu video/);
  assert.match(video, /href="\/runs\/b#video"/);
  assert.doesNotMatch(video, /data-search="a |data-search="c /);
  assert.match(page('photo=1'), /href="\/runs\/a#capturi"/);
  assert.doesNotMatch(page('photo=1'), /data-search="b |data-search="c /);
  assert.doesNotMatch(page('video=1&photo=1'), /<tr data-search=/);
  for (const query of ['media=1', 'status=media']) assert.equal(page(query).match(/<tr data-search=/g)?.length, 2);
  const onlyPhotos = render(view('/runs', { cases, runs: [runs[1]], media }));
  assert.match(onlyPhotos, /Cu video <b data-count="video">0<\/b>/);
  assert.match(onlyPhotos, /Cu foto <b data-count="photo">1<\/b>/);
});

test('quick launch uses an independent form, shows the effective models and the media link', () => {
  const cases = [...ported, view('/cases').cases[0]];
  const media = new Map([['r1', { screenshotCount: 4, hasVideo: true }]]);
  const page = render(view('/cases', { cases, models: ['sub/gpt-5.6-luna', HAIKU], media }));
  assert.match(page, /<form id="quick-run" method="post" action="\/runs">/);
  assert.match(page, /form="quick-run" data-group-run/);
  assert.match(page, /data-case-run>\s+<svg[^]*?<\/svg>Rulează/);
  assert.ok(page.includes(modelLabel(HAIKU)));
  assert.ok(page.includes(modelLabel('sub/gpt-5.6-luna')));
  assert.match(page, /href="\/runs\/r1#video"><svg[^]*?<\/svg>Video/);
  assert.match(page, /href="\/runs\/r1#capturi"><svg[^]*?<\/svg>4 foto/);
  assert.doesNotMatch(page, /Fără video|Fără foto/);
  const list = render(view('/runs', { media }));
  assert.match(list, /<tr data-href="\/runs\/r1">/);
  assert.match(list, /href="\/runs\/r1#video"/);
  assert.match(list, /href="\/runs\/r1#capturi"/);
  assert.doesNotMatch(list, /<dialog id="rerun-/);
});

test('media is separate from changing run data and selects the last capture inside the failed step', () => {
  const screenshots = [10, 20, 30, 40].map(capturedAt => ({ file: capturedAt + '.png', capturedAt }));
  const videos = [{ file: 'a.webm', size: 12 }, { file: 'b.webm', size: 34 }];
  const failed = run({ status: 'failed', steps: [{ name: 'Save', status: 'failed', startedAt: 20, endedAt: 30 }] });
  const page = render(view('/runs/r1', { runs: [failed], screenshots, videos }));
  assert.match(page, /data-enlarge="2">Vezi captura erorii/);
  assert.match(page, /<video controls preload="metadata" playsinline src="\/runs\/r1\/videos\/a.webm"/);
  assert.match(page, /<a data-video-download-mp4 download href="\/runs\/r1\/videos\/a\.mp4"[^>]*>Descarcă \.mp4<\/a>/);
  assert.match(page, /<a data-video-download download href="\/runs\/r1\/videos\/a\.webm">Descarcă \.webm<\/a>/);
  assert.match(page, /<video [^>]* poster="\/runs\/r1\/screenshots\/10\.png" data-poster="\/runs\/r1\/screenshots\/10\.png"/);
  assert.doesNotMatch(render(view('/runs/r1', { videos })), /<video [^>]*poster=/);
  assert.match(page, /data-video-select>/);
  const labels = (html: string) => [...html.matchAll(/<option value="\/runs\/r1\/videos\/[^"]+">([^<]*)</g)].map(([, label]) => label);
  assert.deepEqual(labels(page), ['Video 1 · Sesiune principală · 0.0 MB', 'Video 2 · Sesiune secundară · 0.0 MB']);
  assert.deepEqual(labels(render(view('/runs/r1', { videos: [...videos, { file: 'c.webm', size: 3 * 1048576 }] }))),
    ['Video 1 · Sesiune principală · 0.0 MB', 'Video 2 · Sesiune secundară 1 · 0.0 MB', 'Video 3 · Sesiune secundară 2 · 3.0 MB']);
  assert.deepEqual(labels(render(view('/runs/r1', { videos: videos.slice(0, 1) }))), []);
  assert.ok(page.indexOf('id="media"') < page.indexOf('id="pasi"'));
  const stamp = (html: string) => /id="media" data-live="([^"]+)"/.exec(html)?.[1];
  assert.ok(stamp(page));
  assert.equal(stamp(page), stamp(render(view('/runs/r1', { runs: [{ ...failed, warnings: ['later'] }], screenshots, videos }))));
  const photos = render(view('/runs/r1', { runs: [run({ status: 'failed' })], screenshots }));
  assert.match(photos, /data-enlarge="3">Vezi ultima captură/);
  assert.match(photos, /href="#capturi"><svg[^]*?<\/svg>4 foto/);
  assert.doesNotMatch(photos, /Fără video|Fără foto/);
  assert.match(page, /href="#video"><svg[^]*?<\/svg>Video/);
  assert.doesNotMatch(render(view('/runs/r1')), /Fără video|Fără foto|href="#(?:video|capturi)"/);
  assert.doesNotMatch(photos, /Replay din capturi|Redă capturile|data-play|data-slider|<video |id="video"|href="#video"/);
});

test('history links only available files and valid models post directly', () => {
  const runs = [run(), run({ id: 'old', model: 'retired' }), run({ id: 'live', status: 'running' })];
  const media = new Map([['old', { hasVideo: true, screenshotCount: 0 }], ['live', { hasVideo: false, screenshotCount: 2 }]]);
  const page = render(view('/runs', { runs, media, version: '0.1.0' }));
  assert.match(page, /TestPigeon v0\.1\.0/);
  assert.doesNotMatch(page, /Fără video|Fără foto/);
  assert.match(page, /<td data-label="Media"><\/td>/);
  assert.match(page, /old#video"><svg[^]*?<\/svg>Video/);
  assert.match(page, /live#capturi"><svg[^]*?<\/svg>2 foto/);
  assert.equal(page.match(/>Reia acum</g)?.length, 2);
  assert.match(page, /data-rerun="\/runs\/old\/rerun">Reia…/);
  assert.doesNotMatch(page, /\/live\/rerun/);
});

const review = (over: Partial<Review> = {}): Review => ({
  id: 1, runId: 'r1', model: 'fable', status: 'confirmed',
  requestedAt: '2026-12-17T08:00:00.000Z', finishedAt: '2026-12-17T08:01:00.000Z', ...over,
});
const stateCell = (page: string, id: string) => new RegExp(`<tr data-href="/runs/${id}">[^]*?<td data-label="Stare">([^]*?)</td>`).exec(page)?.[1] ?? '';
const reviewForms = (page: string) => [...page.matchAll(/<form method="post" action="\/runs\/review"[^]*?<\/form>/g)].map(([form]) => form);
// What a form posts by itself: its hidden fields and its own boxes, as name=value.
const fields = (form: string) => [...form.matchAll(/<input type="(?:hidden|checkbox)" name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => `${name}=${value}`);
const REVIEW_NOTE = 'Validată de AI înseamnă că modelele confirmă verdictul, chiar și când rularea e picată\\. Verificarea nu schimbă verdictul\\.';

test('a finished browser run shows its AI review state and model count; the verdict stays the run status', () => {
  const runs = [
    run({ id: 'n', status: 'failed' }),
    run({ id: 'p', status: 'error', queuedAt: '2026-12-16T10:01:00.000Z' }),
    run({ id: 'v', status: 'failed', queuedAt: '2026-12-16T10:02:00.000Z' }),
    run({ id: 'a', queuedAt: '2026-12-16T10:03:00.000Z' }),
  ];
  const reviews = new Map([
    ['p', [review({ runId: 'p', status: 'running', finishedAt: undefined })]],
    ['v', [review({ id: 2, runId: 'v', model: 'gpt-6-astra' }), review({ runId: 'v' })]],
    ['a', [review({ runId: 'a', status: 'disputed' })]],
  ]);
  const page = render(view('/runs', { runs, reviews }));
  const expected = {
    n: ['s-failed', 'r-none', 'Neverificată'],
    p: ['s-error', 'r-pending', 'În verificare · 1 model'],
    v: ['s-failed', 'r-validated', '✓ Validată de AI · 2 modele'],
    a: ['s-passed', 'r-attention', 'De verificat · 1 model'],
  };
  for (const [id, [verdict, state, text]] of Object.entries(expected)) {
    const cell = stateCell(page, id);
    assert.match(cell, new RegExp(`^<span class="badge ${verdict}">`), `${id}: the verdict comes first, unchanged`);
    assert.match(cell, new RegExp(`<span class="review-live" id="review-${id}" data-live="\\w+"><span class="badge review-badge ${state}" title="${REVIEW_NOTE}"><svg[^]*?</svg>${text}</span>(?:<span class="review-models">[^]*</span>)?</span>$`), id);
  }
  // A new review swaps only its badge: the list keeps its digest, so the ticked boxes stay.
  const later = render(view('/runs', { runs, reviews: new Map([...reviews, ['n', [review({ runId: 'n', status: 'queued' })]]]) }));
  const stamp = (html: string, id: string) => new RegExp(`id="${id}" data-live="(\\w+)"`).exec(html)![1];
  assert.equal(stamp(later, 'runs-live'), stamp(page, 'runs-live'));
  assert.notEqual(stamp(later, 'review-n'), stamp(page, 'review-n'));

  const detail = render(view('/runs/v', { runs, reviews }));
  assert.match(detail, /<p class="eyebrow"><span class="badge s-failed">/);
  assert.match(detail, new RegExp(`<section id="review-live" class="review" data-live="\\w+" aria-label="Verificare AI">\\s*<p><span class="badge review-badge r-validated" title="${REVIEW_NOTE}"><svg[^]*?</svg>✓ Validată de AI · 2 modele</span> <span class="muted">${REVIEW_NOTE}</span></p>`));
  assert.ok(detail.indexOf('id="analysis-live"') < detail.indexOf('id="review-live"'), 'right after the analysis');
  assert.ok(detail.indexOf('id="review-live"') < detail.indexOf('class="jump"'));
});

const modelList = (page: string, id: string) => /<span class="review-models">([^]*?<\/span>)<\/span>/.exec(stateCell(page, id))?.[1] ?? '';
const modelItems = (list: string) => [...list.matchAll(/<span class="m-(\w+)"><a href="([^"]+)">([^<]+)<\/a> · ([^<]+)<\/span>/g)].map(([, cls, href, name, text]) => `${cls}|${href}|${name}|${text}`);

test('the list names two confirming models under the badge, linked to the notes, while the run stays failed', () => {
  const runs = [run({ id: 'v', status: 'failed' })];
  const reviews = new Map([['v', [review({ runId: 'v', body: 'Note lungi', traceId: 'trace-1' }), review({ id: 2, runId: 'v', model: 'gpt-6-astra' })]]]);
  const page = render(view('/runs', { runs, reviews }));
  assert.deepEqual(modelItems(modelList(page, 'v')), ['confirmed|/runs/v#review-live|Fable|Confirmă', 'confirmed|/runs/v#review-live|GPT-6 Astra|Confirmă']);
  assert.match(stateCell(page, 'v'), /^<span class="badge s-failed">/);
  assert.doesNotMatch(stateCell(page, 'v'), /Reușită|s-passed|Note lungi|trace-1/);
});

test('the list shows each model latest status in words, a retry hides the earlier answer', () => {
  const runs = [run({ id: 'm' })];
  const reviews = new Map([['m', [
    review({ id: 1, runId: 'm', model: 'fable', status: 'error' }),
    review({ id: 6, runId: 'm', model: 'fable', status: 'queued', finishedAt: undefined }),
    review({ id: 2, runId: 'm', model: 'gpt-6-astra', status: 'running', finishedAt: undefined }),
    review({ id: 3, runId: 'm', model: 'claude-opus-5-5', status: 'disputed' }),
    review({ id: 4, runId: 'm', model: 'gpt-5.6-sol', status: 'error' }),
    review({ id: 5, runId: 'm', model: 'sub/gpt-5.6-luna', status: 'unclear' }),
  ]]]);
  const items = modelItems(modelList(render(view('/runs', { runs, reviews })), 'm')).map(item => item.replace('|/runs/m#review-live|', ' '));
  assert.deepEqual(items, ['queued Fable|În coadă', 'running GPT-6 Astra|În lucru', 'disputed Claude Opus 5.5|Contestă', `error ${modelLabel('gpt-5.6-sol')}|Eroare`, `unclear ${modelLabel('sub/gpt-5.6-luna')}|Neclar`]);
});

test('a failed or error run lists required models with no row as Lipsește; a passed run never lists configured models', () => {
  const required = ['fable', 'gpt-6-astra', 'claude-opus-5-5'];
  const caseReviews = new Map([['cases/01-org-and-contact.yaml', ['fable']]]);
  for (const status of ['failed', 'error'] as const) {
    const runs = [run({ status, requiredReviewModels: required })];
    const reviews = new Map([['r1', [review(), review({ id: 2, model: 'gpt-6-astra', status: 'running', finishedAt: undefined })]]]);
    const list = modelList(render(view('/runs', { runs, reviews, caseReviews })), 'r1');
    assert.deepEqual(modelItems(list).map(item => item.split('|').slice(2).join(' ')), ['Fable Confirmă', 'GPT-6 Astra În lucru', 'Claude Opus 5.5 Lipsește'], status);
    assert.match(list, /class="m-missing"/);
    assert.doesNotMatch(list, /GLM 5\.3 Flash/, 'the execution model stays in its own column');
  }
  const passed = render(view('/runs', { runs: [run({ requiredReviewModels: required })], caseReviews, autoReviewModels: ['fable'] }));
  assert.doesNotMatch(passed, /class="review-models"|Lipsește/);
});

test('never reviewed, evaluation and active runs get no model list; archived runs keep it', () => {
  const runs = [run({ id: 'never' }), run({ id: 'q', status: 'queued' }), run({ id: 'go', status: 'running' })];
  const reviews = new Map(['q', 'go', 'ev'].map((id): [string, Review[]] => [id, [review({ runId: id })]]));
  assert.doesNotMatch(render(view('/runs', { runs, reviews })), /class="review-models"/);
  assert.doesNotMatch(render(view('/runs?kind=eval', { cases: kinds, runs: kindRuns, reviews })), /class="review-models"/);
  const old = [run({ id: 'old' })];
  const history = snapshotHistory(old, undefined, {}, view('/runs').cases);
  const archived = render(view('/runs?archive=1', { archive: true, runs: old, history, reviews: new Map([['old', [review({ runId: 'old', status: 'disputed' })]]]) }));
  assert.deepEqual(modelItems(modelList(archived, 'old')), ['disputed|/runs/old#review-live|Fable|Contestă']);
});

test('evaluations and unfinished runs get no review badge, box or form; the evaluations tab has no review filter', () => {
  const runs = [run({ id: 'q', status: 'queued' }), run({ id: 'go', status: 'running', queuedAt: '2026-12-16T10:01:00.000Z' })];
  const reviews = new Map(['q', 'go', 'ev'].map((id): [string, Review[]] => [id, [review({ runId: id })]]));
  const list = render(view('/runs', { runs, reviews }));
  assert.equal(list.match(/<td class="check"><\/td>/g)?.length, 2);
  assert.doesNotMatch(list, /class="badge review-badge|name="runId"/);
  for (const id of ['q', 'go']) assert.doesNotMatch(render(view('/runs/' + id, { runs, reviews })), /class="badge review-badge|id="review-live"|\/runs\/review/);
  const evals = render(view('/runs?kind=eval', { cases: kinds, runs: kindRuns, reviews }));
  assert.match(evals, /href="\/runs\/ev"/);
  assert.doesNotMatch(evals, /class="badge review-badge|name="runId"|name="review"|\/runs\/review|<th class="check">/);
  assert.doesNotMatch(render(view('/runs/ev', { cases: kinds, runs: kindRuns, reviews })), /class="badge review-badge|id="review-live"|\/runs\/review/);
});

test('review requests post csrf, repeated runId and model; detail=1 only on a run page, archive=1 in the archive', () => {
  const runs = [run({ id: 'a' }), run({ id: 'b', status: 'failed', queuedAt: '2026-12-16T11:00:00.000Z' })];
  const models = REVIEW_MODELS.map(m => 'model=' + m);
  const list = render(view('/runs', { runs }));
  const [batch, ...others] = reviewForms(list);
  assert.equal(others.length, 0);
  assert.match(list, /<details class="review-request"><summary>Cere verificare AI<\/summary>\s*<form method="post" action="\/runs\/review" id="review-batch">/);
  assert.deepEqual(fields(batch), ['csrf=tok', ...models]);
  assert.doesNotMatch(batch, / checked/, 'no model is ticked for you');
  assert.match(batch, /GPT-6 Astra <small class="muted">doar pașii și erorile<\/small>/);
  assert.match(batch, /> Fable <small class="muted">plus capturile, dacă există<\/small>/);
  assert.match(batch, /Claude Opus 5\.5 <small class="muted">plus capturile, dacă există<\/small>/);
  assert.match(batch, /<button type="submit" class="primary">Cere verificare<\/button>/);
  assert.deepEqual([...list.matchAll(/<input type="checkbox" form="review-batch" name="runId" value="([^"]+)"/g)].map(([, id]) => id), ['b', 'a']);
  assert.deepEqual(fields(reviewForms(render(view('/runs?archive=1', { runs, archive: true })))[0]), ['csrf=tok', 'archive=1', ...models]);

  const detail = reviewForms(render(view('/runs/b', { runs })));
  assert.equal(detail.length, 1);
  assert.doesNotMatch(detail[0], /id="review-batch"/);
  assert.deepEqual(fields(detail[0]), ['csrf=tok', 'runId=b', 'detail=1', ...models]);
  assert.deepEqual(fields(reviewForms(render(view('/runs/b', { runs, archive: true })))[0]), ['csrf=tok', 'runId=b', 'detail=1', 'archive=1', ...models]);
});

test('the list boxes join the batch form from outside every form; no review form sits inside another', () => {
  const runs = [run({ id: 'a' }), run({ id: 'b', queuedAt: '2026-12-16T11:00:00.000Z' })];
  // Open <form> tags before a position: 0 is outside every form, 1 is inside the one just opened.
  const depth = (page: string, at: number) => (page.slice(0, at).match(/<form\b/g)?.length ?? 0) - (page.slice(0, at).match(/<\/form>/g)?.length ?? 0);
  const list = render(view('/runs', { runs }));
  assert.equal(list.match(/class="direct"/g)?.length, 2, 'the rows hold their own re-run forms');
  assert.deepEqual([...list.matchAll(/form="review-batch"/g)].map(({ index }) => depth(list, index)), [0, 0]);
  assert.equal(depth(list, list.indexOf('id="review-batch"')), 1);
  const detail = render(view('/runs/a', { runs }));
  assert.equal(depth(detail, detail.indexOf('action="/runs/review"')), 1);
});

test('the review filter sits with the browser filters, keeps the others and goes away with the tab switch', () => {
  const page = render(view('/runs?model=sub%2Fglm-5.3-flash&status=failed&video=1&q=save&review=pending'));
  assert.match(page, /<label class="field"><span>Verificare AI<\/span><select name="review"><option value="">Oricare<\/option><option value="none">Neverificată<\/option><option value="pending" selected>În verificare<\/option><option value="validated">✓ Validată de AI<\/option><option value="attention">De verificat<\/option><\/select><\/label>/);
  const form = /<form class="filters"[^]*?<\/form>/.exec(page)![0];
  assert.match(form, /<input type="hidden" name="status" value="failed">/);
  assert.match(form, /<input type="hidden" name="video" value="1">/);
  assert.match(form, /<option value="sub\/glm-5.3-flash" selected>/);
  assert.match(form, /name="q" value="save"/);
  assert.match(page, /href="\/runs\?model=sub%2Fglm-5\.3-flash&#38;status=passed&#38;video=1&#38;q=save&#38;review=pending"/);
  assert.match(page, /<a class="chip" href="\/runs\?model=sub%2Fglm-5\.3-flash&#38;status=failed&#38;video=1&#38;q=save&#38;kind=eval">Evaluri/);
});

const settingsForm = (page: string) => /<form method="post" action="\/settings"[^>]*>[^]*?<\/form>/.exec(page)?.[0] ?? '';

test('both menus link Setări; /settings marks it current and the evaluations tab keeps the plain link', () => {
  const runs = render(view('/runs'));
  for (const id of ['desktop-nav', 'mobile-nav']) assert.match(runs.split(`id="${id}"`)[1], /<a href="\/settings"><svg[^]*?<\/svg>Setări<\/a>/, id);
  const page = render(view('/settings'));
  assert.match(page, /<title>Setări · TestPigeon<\/title>/);
  assert.equal(page.match(/<a href="\/settings" aria-current="page"><svg[^]*?<\/svg>Setări<\/a>/g)?.length, 2);
  assert.doesNotMatch(page, /<a href="\/runs" aria-current/);
  assert.match(render(view('/runs?kind=eval', { cases: kinds, runs: kindRuns })), /<a href="\/settings"><svg/);
});

test('/settings shows the saved state: off without models, active with their count', () => {
  for (const autoReviewModels of [undefined, []]) assert.match(render(view('/settings', { autoReviewModels })), /<span class="badge review-badge">Oprit<\/span>/);
  assert.match(render(view('/settings', { autoReviewModels: ['fable'] })), /<span class="badge review-badge r-validated">Activ cu 1 model<\/span>/);
  assert.match(render(view('/settings', { autoReviewModels: ['fable', 'gpt-6-astra'] })), /<span class="badge review-badge r-validated">Activ cu 2 modele<\/span>/);
});

test('the settings form posts global contracts and dynamic reviewers outside every live region', () => {
  const page = render(view('/settings', { autoReviewModels: ['fable', 'claude-opus-5-5'] }));
  const form = settingsForm(page);
  assert.deepEqual(fields(form), ['csrf=tok', 'intent=auto-review', ...REVIEW_MODELS.map(m => 'model=' + m)]);
  assert.deepEqual([...form.matchAll(/value="([^"]+)" checked>/g)].map(([, model]) => model).sort(), ['claude-opus-5-5', 'fable']);
  assert.match(form, /GPT-6 Astra <small class="muted">doar pașii și erorile<\/small>/);
  assert.match(form, /<select name="runModel">/);
  assert.match(form, /<select name="mode"><option value="off">OFF<\/option><option value="on" selected>ON<\/option>/);
  assert.match(form, /FAIL sau ERROR, rulările MCP incluse/);
  assert.match(form, /Video-ul nu se trimite/);
  assert.match(form, /<button type="submit" class="primary" data-save>Salvează<\/button>/);
  assert.match(settingsForm(render(view('/settings'))), /value="off" selected/);
  // The 5 s refresh swaps [data-live] regions: one holding the form would reset unsaved boxes.
  assert.doesNotMatch(page.split('<main id="main">')[1].split('</main>')[0], /data-live/);
  assert.equal(reviewForms(page).length, 0, 'the manual review form stays on the runs pages');
});

test('?saved=1 confirms the save; the page links the runs by review state', () => {
  assert.doesNotMatch(render(view('/settings')), /Setările s-au salvat/);
  const page = render(view('/settings?saved=1'));
  assert.match(page, /<p class="callout flash" role="status">Setările s-au salvat\.<\/p>/);
  assert.match(page, /<a class="chip" href="\/runs\?review=attention">De verificat<\/a>/);
  assert.match(page, /<a class="chip" href="\/runs\?review=pending">În verificare<\/a>/);
  assert.match(page, /<a class="chip" href="\/runs\?review=validated">✓ Validată de AI<\/a>/);
});

test('the browser shortcuts open De verificat, in the archive too; the evaluations tab has none', () => {
  const page = render(view('/runs'));
  for (const id of ['desktop-nav', 'mobile-nav'])
    assert.match(page.split(`id="${id}"`)[1].split('</nav>')[0], /<a href="\/runs\?review=attention"><svg[^]*?<\/svg>De verificat<\/a>/, id);
  assert.match(render(view('/runs?archive=1', { archive: true })), /<a href="\/runs\?archive=1&#38;review=attention"><svg/);
  assert.doesNotMatch(render(view('/runs?kind=eval', { cases: kinds, runs: kindRuns })), /review=attention/);
});

test('a run page shows each model\'s latest opinion with result and time, the trace id folded and older reviews below', () => {
  const reviews = new Map([['r1', [
    review({ id: 3, model: 'claude-opus-5-5', status: 'disputed', body: 'Pasul Save a trecut în film.', traceId: 'tr-opus', finishedAt: '2026-12-17T09:00:00.000Z' }),
    review({ id: 2, body: '<img src=x onerror=alert(1)>', traceId: '"><script>x</script>' }),
    review({ id: 1, model: 'claude-opus-5-5', status: 'error', requestedAt: '2026-12-16T08:00:00.000Z', finishedAt: undefined, traceId: 'tr-old' }),
  ]]]);
  const page = render(view('/runs/r1', { reviews }));
  const panel = /<section id="review-live"[^]*?<\/section>/.exec(page)![0];
  assert.match(panel, />De verificat · 2 modele</);
  const [visible, history] = panel.split('<details><summary>1 verificare anterioară</summary>');
  assert.ok(history, 'older reviews are folded');
  assert.match(visible, /<span class="strong">Claude Opus 5\.5<\/span> · Contestă verdictul · <time datetime="2026-12-17T09:00:00.000Z">/);
  assert.match(visible, /<p class="review-body">Pasul Save a trecut în film\.<\/p>/);
  assert.match(visible, /<span class="strong">Fable<\/span> · Confirmă verdictul · <time datetime="2026-12-17T08:01:00.000Z">/);
  assert.match(history, /<span class="strong">Claude Opus 5\.5<\/span> · Eroare · <time datetime="2026-12-16T08:00:00.000Z">/);
  for (const trace of ['tr-opus', '&#34;&#62;&#60;script&#62;x&#60;/script&#62;', 'tr-old']) {
    assert.match(panel, new RegExp(`<details><summary>ID trace</summary><code>${trace}</code></details>`));
  }
  assert.doesNotMatch(panel.replace(/<details><summary>ID trace<\/summary>[^]*?<\/details>/g, ''), /tr-|script/, 'trace ids show only folded');
  assert.match(panel, /&#60;img src=x onerror=alert\(1\)&#62;/);
  assert.doesNotMatch(page, /<img src=x|<script>x/);
});

test('Chromium: a review box never opens its row, survives a live refresh and posts with the chosen model; fits 375px', async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const runs = [run({ id: 'a' }), run({ id: 'b', status: 'failed', queuedAt: '2026-12-16T11:00:00.000Z' })];
  const reviews = new Map([['b', [review({ runId: 'b', body: 'Verdict corect. '.repeat(20), traceId: 'tr-' + 'y'.repeat(80) })]]]);
  const posted: URLSearchParams[] = [];
  const base = 'http://console.test';
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (req.method() === 'POST') {
      posted.push(new URLSearchParams(req.postData()!));
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(view(url.href, { runs, reviews })) });
  });
  await page.clock.install();
  await page.goto(base + '/runs');
  await page.locator('[form=review-batch][value=a]').check();
  assert.equal(new URL(page.url()).pathname, '/runs', 'the box does not open its run');
  // A focused box pauses the refresh; leave it, then change the list.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  const list = await page.locator('#runs-live').elementHandle();
  runs.push(run({ id: 'c', queuedAt: '2026-12-16T12:00:00.000Z' }));
  await page.clock.fastForward(5100);
  await page.locator('[form=review-batch][value=c]').waitFor();
  assert.equal(await list!.evaluate(node => node.isConnected), false, 'the list was swapped');
  assert.ok(await page.locator('[form=review-batch][value=a]').isChecked(), 'the ticked box survives the refresh');
  await page.locator('.review-request summary').click();
  await page.locator('#review-batch [value=fable]').check();
  const sent = page.waitForResponse(response => response.request().method() === 'POST');
  await page.locator('#review-batch button').click();
  await sent;
  assert.deepEqual(posted.at(-1)!.getAll('runId'), ['a']);
  assert.deepEqual(posted.at(-1)!.getAll('model'), ['fable']);
  assert.equal(posted.at(-1)!.get('csrf'), 'tok');
  for (const path of ['/runs', '/runs/b']) {
    await page.goto(base + path);
    await page.locator('.review-request summary').click();
    if (path === '/runs/b') await page.locator('#review-live summary').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `375px: ${path} has no sideways scroll`);
  }
  assert.deepEqual(errors, []);
});

// In-memory loopback origin. Intercept every request, including POST, before it reaches the network.
test('Chromium: instant filters, isolated quick launch, row actions, direct reruns and gallery across refresh', async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const models = ['sub/gpt-5.6-luna', HAIKU];
  const cases = [...ported, { ...ported[1], path: 'cases/other.yaml', tags: ['threads'] }];
  const failed = run({ status: 'failed', casePath: ported[0].path, steps: [{ name: 'Save', status: 'failed', startedAt: 20, endedAt: 30 }] });
  const screenshots = [10, 25, 40].map(capturedAt => ({ file: capturedAt + '.png', capturedAt }));
  const chat = 'Fă o factură ciornă pentru clientul Zorbix: 4 ore de mentenanță la 120 lei pe oră, scadentă în 30 de zile.';
  const posted: URLSearchParams[] = [];
  const analyses: { body: string; author: string; createdAt: string; videoSec?: number }[] = [];
  const base = 'http://console.test';
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (req.method() === 'POST') {
      posted.push(new URLSearchParams(req.postData()!));
      return route.fulfill({ status: 204 });
    }
    if (/\.(png|webm)$/.test(url.pathname)) return route.fulfill({ status: 204 });
    const media = new Map([[failed.id, { hasVideo: false, screenshotCount: screenshots.length }]]);
    const data = view(url.href, { models, cases, runs: [failed], screenshots, media });
    if (url.pathname === '/runs/r1') {
      data.videos = [{ file: 'a.webm', size: 12 }];
      data.steps = [{ ...failed.steps![0], input: JSON.stringify({ index: 3, raw: { say: chat } }, null, 2) }];
      data.analyses = analyses;
    }
    const body = url.pathname.endsWith('/rerun') ? renderRerun(data, failed) : render(data);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  await page.goto(base + '/');
  const branch = page.locator('#desktop-nav [data-category="Aplicație"]');
  const threads = branch.locator('.children a', { hasText: 'Threaduri' });
  await branch.locator('summary').press('Enter');
  await threads.click();
  await page.waitForURL('**/cases?zone=*&group=Threaduri');
  assert.ok(await branch.locator('.children a[aria-current=page]').isVisible());
  await branch.locator('summary a').click();
  await page.waitForURL('**/cases?zone=Aplica%C8%9Bie');
  assert.equal(await page.locator('select[name=zone],select[name=group]').count(), 0);
  const input = page.locator('[data-search-cases]');
  assert.equal(await page.locator('#cases-count').innerText(), '2 din 3 cazuri');
  await input.fill('thread nou');
  assert.equal(await page.locator('#cases-count').innerText(), '1 din 3 cazuri');
  const tools = page.locator('tr[data-search]:visible .row-tools > *');
  assert.equal(await tools.count(), 5);
  const positions = await tools.evaluateAll(nodes => nodes.map(node => {
    const { top, height } = node.getBoundingClientRect();
    return { top, height };
  }));
  assert.deepEqual(positions, Array(5).fill(positions[0]));
  assert.equal(await page.locator('tr[data-search]:visible').count(), 1);
  assert.equal(await page.locator('[data-count=photo]').innerText(), '1');
  await input.fill('other.yaml');
  assert.equal(await page.locator('[data-count=photo]').innerText(), '0');
  await input.fill('thread nou');
  const photos = page.locator('#filters-live a', { hasText: 'Cu foto' });
  await photos.click();
  await page.waitForURL('**/cases?zone=*&photo=1&q=thread+nou');
  assert.equal(await input.inputValue(), 'thread nou');
  await photos.click();
  await page.waitForURL('**/cases?zone=*&q=thread+nou');
  assert.equal(await page.locator('tr[data-search]:visible').count(), 1);
  const launch = async (selector: string) => {
    const sent = page.waitForResponse(response => response.request().method() === 'POST');
    await page.locator(selector).first().click();
    await sent;
    return posted.at(-1)!;
  };
  const single = await launch('.direct button');
  assert.deepEqual(single.getAll('casePath'), [ported[0].path]);
  assert.equal(single.get('model'), HAIKU);
  assert.equal(single.get('csrf'), 'tok');
  assert.equal(single.get('target'), '');
  assert.equal(single.has('verifyDb'), false, 'Reia acum leaves the DB checks to the server');
  await input.fill('');
  const fresh = await launch('[data-case-run]:visible');
  assert.deepEqual(fresh.getAll('casePath'), ['cases/other.yaml']);
  assert.equal(fresh.get('model'), models[0]);
  assert.equal(fresh.get('verifyDb'), 'true');
  await page.locator('.launch-fields [name=verifyDb]').selectOption('false');
  const group = await launch('[data-group-run]:visible');
  assert.notEqual(group.get('requestId'), fresh.get('requestId'));
  assert.deepEqual(group.getAll('casePath'), [ported[0].path, 'cases/other.yaml']);
  assert.equal(group.get('model'), 'auto');
  assert.equal(group.get('verifyDb'), 'false', 'a quick run takes the launch bar choice');
  await page.locator('[data-select]').first().check();
  assert.equal(await page.locator('[name=casePath]:checked').count(), 2);
  const batch = await launch('#batch .primary');
  assert.deepEqual(batch.getAll('casePath'), [ported[0].path, 'cases/other.yaml']);
  assert.equal(batch.get('model'), 'auto');
  assert.deepEqual(batch.getAll('verifyDb'), ['false']);
  await page.setViewportSize({ width: 375, height: 800 });
  assert.ok(await page.locator('.launch-bar').evaluate(bar => bar.scrollWidth <= bar.clientWidth
    && bar.querySelector('[name=verifyDb]')!.getBoundingClientRect().right <= innerWidth), 'the DB choice fits the phone launch bar');
  await page.setViewportSize({ width: 1440, height: 900 });
  const marked = await launch('[form=triage]');
  assert.deepEqual(marked.getAll('casePath'), [ported[0].path]);
  assert.equal(marked.get('status'), 'useless');
  assert.equal(marked.get('csrf'), 'tok');
  await page.locator('[data-move]').last().click();
  const moved = await launch('[data-destination="Negrupate"]');
  assert.deepEqual(moved.getAll('casePath'), ['cases/other.yaml']);
  assert.equal(moved.get('zone'), 'Negrupate');
  assert.equal(moved.get('csrf'), 'tok');
  await page.keyboard.press('Escape');
  await page.locator('[data-open=move-cases]:not([data-move])').click();
  await page.locator('#move-cases [name=zone]').fill('Noi');
  await page.locator('#move-cases [name=group]').fill('Lot');
  const movedGroup = await launch('#move-cases .primary');
  assert.equal(movedGroup.getAll('casePath').length, 2);
  assert.equal(movedGroup.get('group'), 'Lot');
  await page.keyboard.press('Escape');
  await page.locator('[data-clear]').click();
  assert.equal(await page.locator('[name=casePath]:checked').count(), 0);

  for (let i = 0; i < 15; i++) cases.push({ ...ported[1], path: 'cases/' + i + '.yaml', tags: ['zona:Categoria ' + i] });
  await page.goto(base + '/cases?group=Threaduri');
  await page.locator('[data-move]').first().click();
  assert.ok(await page.locator('.destinations').evaluate(list => {
    list.scrollTop = list.scrollHeight;
    return list.scrollTop > 0 && list.clientHeight <= innerHeight / 3 && list.getBoundingClientRect().bottom < innerHeight;
  }));
  await page.keyboard.press('Escape');

  await page.goto(base + '/runs');
  await page.locator('#kinds-live a', { hasText: 'Evaluri' }).click();
  await page.waitForURL('**/runs?kind=eval');
  assert.equal(await page.locator('tr[data-href]').count(), 0, 'the fixture has no evaluation');
  await page.locator('#kinds-live a', { hasText: 'Teste în browser' }).click();
  await page.waitForURL('**/runs');
  await branch.locator('summary a').click();
  await page.waitForURL('**/cases?zone=Aplica%C8%9Bie');
  assert.ok(await branch.locator('summary a[aria-current=page]').isVisible());
  await threads.click();
  await page.waitForURL('**/cases?zone=*&group=Threaduri');
  await page.goto(base + '/runs?zone=Aplica%C8%9Bie&group=Threaduri');
  await page.locator('#filters-live a', { hasText: 'Cu video' }).click();
  await page.waitForURL('**/runs?zone=*&group=Threaduri&video=1');
  assert.equal(await page.locator('tr[data-href]').count(), 0);
  await page.locator('#filters-live a', { hasText: 'Cu video' }).click();
  await page.waitForURL('**/runs?zone=*&group=Threaduri');
  const direct = await launch('.direct button');
  assert.equal(direct.get('parentId'), 'r1');
  assert.equal(direct.get('model'), HAIKU);
  assert.equal(direct.get('csrf'), 'tok');
  assert.notEqual((await launch('.direct button')).get('requestId'), direct.get('requestId'));
  await page.locator('[data-rerun]').click();
  await page.locator('#rerun-r1[open]').waitFor();
  assert.equal(await page.locator('#rerun-r1 [name=verifyDb]').inputValue(), 'true', 'the dialog starts on the run mode');
  await page.keyboard.press('Escape');
  await page.clock.install();
  failed.error = 'Save failed\n' + 'at /home/FixtureQa/project/save.ts:9\n'.repeat(50);
  await page.goto(base + '/runs/r1');
  assert.ok(await page.locator('#video video').evaluate(video => video.getBoundingClientRect().top < innerHeight / 2));
  assert.equal(await page.locator('.run-error pre').isVisible(), false);
  await page.locator('.run-error summary').click();
  assert.ok(await page.locator('.run-error pre').isVisible());
  await page.locator('.run-error summary').click();
  const detail = await launch('.direct button');
  assert.equal(detail.get('model'), HAIKU);
  assert.equal(detail.get('parentId'), 'r1');
  await page.locator('.callout [data-enlarge]').click();
  const viewerFrame = page.locator('#shot-viewer[open] [data-frame]');
  const inline = page.locator('.carousel [data-frame]');
  const current = () => page.locator('[data-shot][aria-current="true"]').getAttribute('data-shot');
  const scrollY = () => page.evaluate(() => scrollY);
  const swipe = async (selector: string, dx: number, dy: number) => {
    await page.locator(selector).dispatchEvent('touchstart', { touches: [{ identifier: 0, clientX: 200, clientY: 300 }] });
    await page.locator(selector).dispatchEvent('touchend', { touches: [], changedTouches: [{ identifier: 0, clientX: 200 + dx, clientY: 300 + dy }] });
  };
  assert.equal(await viewerFrame.innerText(), '2 / 3');
  await page.keyboard.press('ArrowRight');
  assert.equal(await viewerFrame.innerText(), '3 / 3');
  await page.keyboard.press('ArrowLeft');
  assert.match(await page.locator('[data-shot-original]').getAttribute('href') ?? '', /25.png$/);
  await page.keyboard.press('ArrowRight');
  let y = await scrollY();
  await page.keyboard.press('Escape');
  assert.equal(await inline.innerText(), '3 / 3', 'the carousel stays on the capture the viewer showed');
  assert.equal(await scrollY(), y);
  await page.locator('[data-shot="0"]').click();
  assert.equal(await page.locator('#shot-viewer[open]').count(), 0, 'a thumbnail only changes the big image');
  assert.equal(await inline.innerText(), '1 / 3');
  assert.match(await page.locator('.stage').getAttribute('href') ?? '', /10.png$/);
  y = await scrollY();
  await page.keyboard.press('ArrowRight');
  assert.equal(await inline.innerText(), '2 / 3');
  assert.equal(await current(), '1');
  assert.match(await page.locator('.carousel [data-shot-title]').innerText(), /^Scrie în chat: „Fă o factură ciornă .*…$/);
  assert.equal(await page.locator('.carousel [data-shot-text]').innerText(), `#2 · pasul 1 · Scrie în chat: „${chat}”`);
  assert.equal(await scrollY(), y, 'navigation never moves the page');
  await page.locator('#pasi h2').click();
  await page.keyboard.press('ArrowRight');
  assert.equal(await inline.innerText(), '2 / 3', 'no arrows outside the gallery');
  await swipe('.stage', -100, 10);
  assert.equal(await inline.innerText(), '3 / 3', 'a left swipe goes forward');
  await swipe('.stage', 30, 120);
  assert.equal(await inline.innerText(), '3 / 3', 'a vertical move is a scroll');
  await page.locator('.stage').click();
  assert.equal(await page.locator('#shot-viewer[open]').count(), 0, 'a tap right after a swipe does not open the viewer');
  await page.clock.fastForward(600);
  await page.locator('.stage').click();
  assert.equal(await viewerFrame.innerText(), '3 / 3', 'a tap on the big image opens the viewer on it');
  await swipe('#shot-viewer img', -100, 0);
  assert.equal(await viewerFrame.innerText(), '1 / 3', 'the viewer swipes too');
  await page.keyboard.press('Escape');
  await page.locator('.step-shots a').click();
  assert.equal(await page.locator('#shot-viewer[open] [data-frame]').innerText(), '2 / 3');
  await page.keyboard.press('Escape');
  const original = await page.locator('#media').elementHandle();
  failed.warnings = ['changed during refresh'];
  await page.clock.fastForward(5100);
  await page.getByText('changed during refresh').waitFor();
  assert.equal(await original.evaluate(node => node.isConnected), true);
  await page.locator('[data-shot="2"]').click();
  screenshots.push({ file: '55.png', capturedAt: 55 });
  await page.clock.fastForward(5100);
  await inline.filter({ hasText: '3 / 4' }).waitFor();
  assert.equal(await original.evaluate(node => node.isConnected), false, 'a new capture refreshes the gallery');
  assert.equal(await current(), '2', 'on the same capture');
  await page.keyboard.press('ArrowRight');
  assert.equal(await inline.innerText(), '4 / 4', 'with the focus the arrows need');
  // On phones: one row for arrows, counter and title under the big image and in the viewer; a short gallery.
  const centres = (selector: string) => page.locator(selector).evaluateAll(nodes => nodes.map(node => {
    const { top, bottom } = node.getBoundingClientRect();
    return Math.round((top + bottom) / 2);
  }));
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('[data-shot="1"]').click();
    const row = await centres('.carousel .shot-bar > *');
    assert.deepEqual(row, Array(4).fill(row[0]), `${width}px: one row under the image, long title included`);
    const [barBottom, textTop] = await page.evaluate(() => [
      document.querySelector('.carousel .shot-bar')!.getBoundingClientRect().bottom,
      document.querySelector('.carousel [data-shot-text]')!.getBoundingClientRect().top,
    ]);
    assert.ok(textTop >= barBottom, `${width}px: the full action wraps under the bar`);
    assert.ok(await page.locator('#capturi').evaluate(panel => panel.getBoundingClientRect().height < innerHeight), `${width}px: no long column`);
    await page.locator('[data-shot="0"]').click();
    y = await scrollY();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('.shots')!.scrollLeft > 0);
    assert.equal(await scrollY(), y, `${width}px: the strip scrolls sideways, the page stays`);
    await page.locator('.stage').click();
    const viewerRow = await centres('#shot-viewer .shot-bar > *');
    assert.deepEqual(viewerRow, Array(4).fill(viewerRow[0]), `${width}px: one row in the viewer`);
    await page.keyboard.press('Escape');
  }
  // A long analysis wraps inside a 320px phone at body size; its seek link survives a film that never loads.
  analyses.push({ body: `${chat}\nId: ${'x'.repeat(120)}`, author: 'QA bot', createdAt: '2026-12-17T09:00:00.000Z', videoSec: 24 },
    { body: 'Prima trecere', author: 'QA bot', createdAt: '2026-12-16T09:00:00.000Z' });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(base + '/runs/r1');
  assert.ok(await page.locator('#analysis-live').evaluate(box => box.getBoundingClientRect().right <= innerWidth
    && parseFloat(getComputedStyle(box.querySelector('.analysis-body')!).fontSize) >= 15));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '320px: no sideways scroll');
  await page.getByText('Vezi în film la 0:24').click();
  await page.waitForFunction(() => location.hash === '#video');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-open=drawer]').click();
  await page.locator('#drawer[open]').waitFor();
  const mobileBranch = page.locator('#drawer [data-category="Aplicație"]');
  assert.ok(await mobileBranch.locator('.children a[aria-current=page]').isVisible());
  await mobileBranch.locator('.children a', { hasText: 'Threaduri' }).click();
  await page.waitForURL('**/cases?zone=*&group=Threaduri');
  await page.locator('[data-open=drawer]').click();
  assert.ok(await mobileBranch.locator('.children a[aria-current=page]').isVisible());
  await page.keyboard.press('Escape');
  for (const path of ['/', '/runs', '/cases', '/runs/r1']) {
    await page.goto(base + path);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, path);
  }
  assert.deepEqual(errors, []);
});

test('Chromium: row and run-page actions share one height and row, tables turn into cards before they scroll', async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const title = 'Collapse main sidebar, expand it, and open Getting started';
  const cases = [{ ...ported[0], title }, ported[1]];
  const failed = run({ status: 'failed', casePath: ported[0].path, title, requiredReviewModels: ['fable', 'gpt-6-astra', 'claude-opus-5-5'], steps: [{ name: 'assert', status: 'failed', startedAt: 1, endedAt: 2, error: 'Assertion failed: the sidebar overlaps the main content' }] });
  // r2's case has no available model, so its rows keep only Reia…: a partial group.
  const runs = [failed, run({ id: 'r2', casePath: ported[1].path, title: ported[1].title })];
  const media = new Map([['r1', { hasVideo: true, screenshotCount: 3 }]]);
  // Long model names in the narrow state column: r1 also lists its missing required model.
  const reviews = new Map([
    ['r1', [review(), review({ id: 2, model: 'gpt-6-astra', status: 'disputed' }), review({ id: 3, model: 'sub/gpt-5.6-luna', status: 'running', finishedAt: undefined })]],
    ['r2', [review({ id: 4, runId: 'r2', model: 'claude-opus-5-5', status: 'unclear' }), review({ id: 5, runId: 'r2', model: 'gpt-5.6-sol', status: 'error' })]],
  ]);
  const base = 'http://console.test';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (/\.(png|webm)$/.test(url.pathname)) return route.fulfill({ status: 204 });
    const data = view(url.href, { models: [HAIKU], cases, runs, media, reviews, screenshots: [{ file: 'a.png' }], videos: [{ file: 'a.webm', size: 1 }] });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname.endsWith('/rerun') ? renderRerun(data, failed) : render(data) });
  });
  // Per action group: how many rows its controls take, their heights and the most controls on one row; all must stay in their box.
  const groups = (selector: string) => page.locator(selector).evaluateAll(nodes => nodes.map(node => {
    const boxes = [...node.querySelectorAll('a, button')].map(control => control.getBoundingClientRect());
    const box = (node.closest('td, .head') ?? node).getBoundingClientRect();
    const rows = boxes.map(b => Math.round(b.top));
    return {
      rows: new Set(rows).size, heights: [...new Set(boxes.map(b => Math.round(b.height)))],
      perRow: [...new Set(rows)].map(top => rows.filter(row => row === top).length),
      inside: boxes.every(b => b.left >= box.left - 0.5 && b.right <= box.right + 0.5),
    };
  }));
  for (const width of [1440, 1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const phone = width <= 760;
    const height = phone ? 40 : 36;
    for (const path of ['/runs', '/cases']) {
      await page.goto(base + path);
      const layout = await page.evaluate(() => ({
        sideways: document.documentElement.scrollWidth - innerWidth,
        tables: [...document.querySelectorAll('.table')].map(table => table.scrollWidth - table.clientWidth),
        row: getComputedStyle(document.querySelector('tbody tr')!).display,
        lists: [...document.querySelectorAll('.review-models')].map(list => list.scrollWidth <= list.clientWidth
          && list.getBoundingClientRect().right <= list.closest('td')!.getBoundingClientRect().right + 0.5),
      }));
      if (path === '/runs') assert.deepEqual(layout.lists, [true, true], `${path} ${width}px: both model lists stay in their cell`);
      // Headless fonts are narrower than a real desktop's, so Fable alone fits even in the old 101px cell; the longer names catch it.
      if (path === '/runs' && width === 1280) {
        const lines = await page.locator('#runs-live .review-models > span').evaluateAll(spans => spans.map(span => `${span.textContent} ${Math.round(span.getBoundingClientRect().height)}`));
        assert.ok(lines.includes('Fable · Confirmă 24') && lines.every(line => line.endsWith(' 24')), `${width}px: Fable · Confirmă and every model on one 24px line: ${lines}`);
      }
      assert.equal(layout.sideways, 0, `${path} ${width}px: no sideways scroll`);
      assert.ok(layout.tables.every(extra => extra <= 0), `${path} ${width}px: no table scrolls sideways`);
      assert.equal(layout.row, width >= 1280 ? 'table-row' : 'grid', `${path} ${width}px: a table from 1280px, cards below`);
      const found = await groups(path === '/runs' ? '#runs-live .row-tools' : 'tr[data-search]:visible .row-tools');
      assert.ok(found.length >= 2, `${path} ${width}px: every row has its actions`);
      for (const group of found) {
        assert.deepEqual(group.heights, [height], `${path} ${width}px: one control height`);
        assert.ok(group.inside, `${path} ${width}px: no control leaves its cell or card`);
        assert.ok(group.rows === 1 || (path === '/cases' && phone && group.rows === 2), `${path} ${width}px: one row; case actions wrap once on phones`);
      }
    }
    await page.goto(base + '/cases');
    assert.doesNotMatch(await page.locator('#cases-live td[data-label="Ultima rulare"]').allInnerTexts().then(texts => texts.join('\n')), /–/, `${width}px: no empty media dash`);
    await page.goto(base + '/runs/r1');
    const [head, jump] = [...await groups('.head .row-tools'), ...await groups('.jump')];
    assert.equal(head.rows, width <= 400 ? 2 : 1, `${width}px: run page actions inline, or two by two on small phones`);
    for (const [name, group] of Object.entries({ actions: head, 'media links': jump })) {
      assert.deepEqual(group.heights, [height], `${width}px: run page ${name} share the action height`);
      assert.ok(group.inside && group.perRow.every(n => n === group.perRow[0]), `${width}px: run page ${name} in balanced rows, ${group.perRow}`);
    }
    const report = page.getByRole('link', { name: 'Raport Midscene (tab nou)', exact: true });
    assert.equal(await report.getAttribute('target'), '_blank');
    assert.equal(await page.locator('.head .long').evaluate(long => long.getBoundingClientRect().width > 1), !phone, `${width}px: the short Raport only on phones`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${width}px: run page fits`);
  }
  // Reia… names what it opens and opens the same dialog from the list and from the run page.
  for (const path of ['/runs', '/runs/r1']) {
    await page.goto(base + path);
    const options = page.getByRole('button', { name: 'Reia cu opțiuni' }).first();
    assert.equal(await options.getAttribute('title'), 'Deschide opțiunile reluării');
    assert.equal(await options.getAttribute('aria-haspopup'), 'dialog');
    await options.click();
    await page.getByRole('dialog', { name: 'Reia rularea' }).waitFor();
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});

test('Chromium: one case dialog edits inheritance, ON/OFF and bulk models, preserves polling drafts and fits mobile', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(3000);
  await page.clock.install();
  const models = ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna', HAIKU];
  const cases = [ported[0], ported[1], { ...ported[1], path: 'cases/third.yaml', title: 'Al treilea caz' }];
  const posted: URLSearchParams[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let gets = 0;
  await page.route('**/*', route => {
    if (route.request().method() === 'POST') {
      posted.push(new URLSearchParams(route.request().postData()!));
      return route.fulfill({ status: 204 });
    }
    gets++;
    return route.fulfill({ contentType: 'text/html', body: render(view(route.request().url(), {
      models, cases, autoReviewModels: ['fable'], caseReviews: new Map([[cases[1].path, []]]),
      caseModels: new Map([[cases[0].path, HAIKU]]),
    })) });
  });
  await page.goto('http://console.test/cases');
  const form = page.locator('#case-settings form');
  const rows = page.locator('tr[data-path]');
  const data = () => form.evaluate(f => [...new FormData(f as HTMLFormElement)]);
  const submit = async () => {
    const sent = page.waitForResponse(r => r.request().method() === 'POST');
    await form.locator('[data-save]').click();
    await sent;
    return posted.at(-1)!;
  };
  assert.equal(await page.locator('#case-settings').count(), 1);
  assert.equal(await rows.nth(0).locator('[role=switch]').getAttribute('aria-checked'), 'true');
  assert.equal(await rows.nth(1).locator('[role=switch]').getAttribute('aria-checked'), 'false');
  // Keyboard activation opens the same dialog as the row editor; opening a toggle alone sends nothing.
  await rows.nth(1).locator('[role=switch]').focus();
  await page.keyboard.press('Space');
  assert.equal(await form.locator('[name=mode]').inputValue(), 'on');
  assert.equal(await form.locator('[name=model]:checked').count(), 2);
  assert.equal(posted.length, 0);
  for (const box of await form.locator('[name=model]').all()) await box.uncheck();
  assert.ok(await form.locator('[data-save]').isDisabled());
  await form.locator('[value=fable]').check();
  assert.equal(await form.locator('[data-review-count]').innerText(), '1 verificatori selectați');
  const before = gets;
  await page.clock.fastForward(10_000);
  assert.equal(gets, before, 'polling pauses during an open dialog');
  assert.deepEqual((await data()).filter(([name]) => name === 'model'), [['model', 'fable']]);
  const individual = await submit();
  assert.deepEqual(individual.getAll('casePath'), [cases[1].path]);
  assert.equal(individual.get('csrf'), 'tok');
  assert.equal(individual.get('intent'), 'case-review');
  assert.equal(individual.get('back'), '/cases');
  assert.equal(individual.get('runModel'), '');
  assert.equal(individual.get('mode'), 'on');
  await page.keyboard.press('Escape');
  await rows.nth(0).locator('.policy-edit').click();
  assert.equal(await form.locator('[name=runModel]').inputValue(), HAIKU);
  assert.equal(await form.locator('[name=mode]').inputValue(), 'inherit');
  await form.locator('[name=mode]').selectOption('off');
  const off = await submit();
  assert.deepEqual(off.getAll('model'), []);
  assert.equal(off.get('mode'), 'off');
  await form.locator('[name=mode]').selectOption('inherit');
  assert.equal((await submit()).get('mode'), 'inherit');
  await page.keyboard.press('Escape');
  await rows.nth(0).locator('input[type=checkbox][name=casePath]').check();
  await rows.nth(1).locator('input[type=checkbox][name=casePath]').check();
  await page.locator('[data-bulk]').click();
  assert.equal(await form.locator('[data-edit-title]').innerText(), '2 cazuri selectate');
  assert.ok(await form.locator('option[value="claude-haiku-5-5"]').evaluate(option => option.matches(':disabled')), 'a mixed selection offers only common eligible models');
  await form.locator('[name=runModel]').selectOption('sub/gpt-5.6-luna');
  const bulk = await submit();
  assert.deepEqual(bulk.getAll('casePath'), cases.slice(0, 2).map(c => c.path));
  assert.equal(bulk.get('runModel'), 'sub/gpt-5.6-luna');
  assert.equal(bulk.get('mode'), 'keep');
  assert.deepEqual(bulk.getAll('model'), []);
  await form.locator('[name=runModel]').selectOption('@keep');
  await form.locator('[name=mode]').selectOption('on');
  await form.locator('[value=gpt-6-astra]').check();
  assert.equal(await form.locator('[name=model]:checked').count(), 3);
  const reviewsOnly = await submit();
  assert.equal(reviewsOnly.has('runModel'), false);
  assert.equal(reviewsOnly.getAll('model').length, 3);
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok(await form.locator('[data-save]').isVisible());
  }
  await page.keyboard.press('Escape');
  await page.clock.fastForward(5000);
  assert.equal(await page.locator('[name=casePath]:checked').count(), 2);
  assert.deepEqual(errors, []);
});

test('the run keeps its required pair and progress separate from the rule for the next run', () => {
  const failed = run({ status: 'failed', requiredReviewModels: ['fable', 'gpt-6-astra'] });
  const result = render(view('/runs/r1', {
    runs: [failed],
    caseReviews: new Map([[failed.casePath, ['fable', 'claude-opus-5-5']]]),
    reviews: new Map([['r1', [review({}), review({ id: 2, model: 'gpt-6-astra', status: 'error' })]]]),
  }));
  assert.match(result, /1\/2 răspunsuri obligatorii<\/strong> · Fable \+ GPT-6 Astra/);
  assert.match(result, /Neverificată 1\/2/);
  assert.match(result, /La următorul eșec · Fable \+ Claude Opus 5\.5/);
});

test('case settings distinguish inherited, ON and explicit OFF and render only one form', () => {
  // 120 cases/e2e/ ports without a manual move: they sit in Arhivă, so the rows render under its filter.
  const cases = Array.from({ length: 120 }, (_, i) => ({ path: `cases/e2e/${i}.yaml`, title: `Caz ${i}`, tags: ['threads'], hash: 'he' + i }));
  assert.doesNotMatch(render(view('/cases?q=test', { cases, models: [HAIKU] })).split('<script>')[0], /<tr data-search=/);
  const page = render(view(ARCHIVE_ZONE + '&q=test', {
    cases, models: [HAIKU, 'sub/gpt-5.6-luna'], autoReviewModels: ['fable'], defaultModel: HAIKU,
    caseReviews: new Map([[cases[1].path, []], [cases[2].path, ['gpt-6-astra']]]),
    caseModels: new Map([[cases[2].path, 'sub/gpt-5.6-luna']]),
  })).split('<script>')[0];
  const rows = [...page.matchAll(/<tr data-search=[^]*?<\/tr>/g)].map(([row]) => row);
  assert.equal(rows.length, 120);
  assert.match(rows[0], /data-review-mode="inherit"/);
  assert.match(rows[0], /aria-checked="true"/);
  assert.match(rows[0], /Moștenit/);
  assert.match(rows[0], /Fable/);
  assert.match(rows[1], /data-review-mode="off"/);
  assert.match(rows[1], /aria-checked="false"/);
  assert.match(rows[1], /Fără verificatori/);
  assert.match(rows[2], /data-review-mode="on"/);
  assert.match(rows[2], /GPT-6 Astra/);
  assert.ok(rows[2].includes(modelLabel('sub/gpt-5.6-luna')));
  assert.equal(page.match(/action="\/settings\/case-review"/g)?.length, 1);
  assert.ok(page.indexOf('id="case-settings"') > page.indexOf('id="batch"'));
  assert.match(page, /name="back" value="\/cases\?zone=Arhiv%C4%83&#38;q=test"/);
  let depth = 0;
  for (const [tag] of page.matchAll(/<\/?form\b/g)) {
    depth += tag === '<form' ? 1 : -1;
    assert.ok(depth === 0 || depth === 1);
  }
  assert.equal(depth, 0);
});

test('settings contain only global controls and an exceptions summary, even with an old case query', () => {
  const path = ported[0].path;
  const page = render(view('/settings?case=' + encodeURIComponent(path), {
    caseModels: new Map([[path, HAIKU]]), caseReviews: new Map([[path, []]]),
  })).split('<script>')[0];
  assert.doesNotMatch(page, /name="case"|action="\/settings\/case-review"|Alege un test/);
  assert.match(page, /Excepții pe caz · 1/);
  // The case is not in the catalog of this view, so its cases/e2e/ path puts it in Arhivă and the link opens that filter.
  assert.match(page, /href="\/cases\?q=cases%2Fe2e%2Fthreads%2Fcreate.yaml&#38;zone=Arhiv%C4%83"/);
  assert.match(page, / · OFF/);
  const evals = render(view('/cases?kind=eval', {
    cases: [{ ...ported[0], path: 'cases/eval/a.yaml' }], models: [HAIKU],
  })).split('<script>')[0];
  assert.match(evals, /Evaluare · Haiku fix/);
  assert.doesNotMatch(evals, /role="switch"|id="case-settings"|data-bulk/);
});

test('failed and error runs show required answer progress independently of other confirmed reviews', () => {
  for (const status of ['failed', 'error'] as const) {
    const failing = run({ status, requiredReviewModels: ['fable', 'gpt-6-astra', 'claude-opus-5-5'] });
    for (const path of ['/runs', '/runs/r1']) {
      const empty = render(view(path, { runs: [failing] }));
      assert.match(empty, /Neverificată 0\/3/);
      const partial = render(view(path, { runs: [failing], reviews: new Map([['r1', [review(), review({ id: 2, model: 'gpt-5.6-sol' })]]]) }));
      assert.match(partial, /Neverificată 1\/3/);
      assert.doesNotMatch(partial, /class="badge review-badge r-validated"/);
    }
  }
});

test('the review panel shows required counts only for failed or error runs with required models', () => {
  for (const status of ['failed', 'error', 'passed', 'interrupted'] as const) {
    for (const requiredReviewModels of [undefined, [], ['fable']]) {
      const page = render(view('/runs/r1', { runs: [run({ status, requiredReviewModels })] }));
      const panel = /<section id="review-live"[^]*?<\/section>/.exec(page)?.[0] ?? '';
      assert.ok(panel, status);
      if ((status === 'failed' || status === 'error') && requiredReviewModels?.length) {
        assert.match(panel, /0\/1 răspunsuri obligatorii<\/strong> · Fable/);
      } else {
        assert.doesNotMatch(panel, /răspunsuri obligatorii|Neverificată \d+\/\d+/, `${status}: ${JSON.stringify(requiredReviewModels)}`);
      }
    }
  }
});

test('review settings count distinct checked models and require at least one only for ON', () => {
  const fields = { disabled: false, hidden: false };
  const save = { disabled: false };
  const output = { textContent: '' };
  let checked = ['fable', 'fable'];
  const form = {
    elements: { mode: { value: 'on' } },
    querySelectorAll: () => checked.map(value => ({ value })),
    querySelector: (selector: string) => selector === '[data-reviewers]' ? fields : selector === '[data-save]' ? save : output,
  };
  const source = /<script>([^]*)<\/script>/.exec(render(view('/settings')))![1].split('for (const form of document.querySelectorAll')[0];
  const update = () => runInNewContext(source + '\nupdateReviewSettings(form);', { form });
  update();
  assert.equal(output.textContent, '1 verificatori selectați');
  assert.equal(save.disabled, false);
  checked = [];
  update();
  assert.equal(save.disabled, true);
  for (const mode of ['off', 'inherit', 'keep']) {
    form.elements.mode.value = mode;
    update();
    assert.equal(save.disabled, false);
    assert.equal(fields.disabled, true);
  }
});

// Qualification of a native case with playwright set: 1 Mare, then 2 Mic, then 3 E2E for a deterministic case only.
const PW_PATH = 'cases/60-pw-case.yaml';
const PW_HASH = 'a'.repeat(64);
// The large stage's model when the case names none; Astra never stands in for it.
const LARGE = 'claude-opus-5-5';
const ASTRA = 'sub/gpt-6-astra';
const SMALL = 'sub/glm-5.3-flash';
const stageRun = (over: Partial<Run>): Run => run({ casePath: PW_PATH, title: 'Caz PW', hash: PW_HASH, verifyDb: true, report: undefined, ...over });
const large = stageRun({ id: 'L', stage: 'large', model: LARGE, actualModel: LARGE,
  queuedAt: '2026-12-16T10:00:00.000Z', startedAt: '2026-12-16T10:00:02.000Z', endedAt: '2026-12-16T10:01:00.000Z' });
const small = stageRun({ id: 'S', stage: 'small', model: SMALL, actualModel: SMALL,
  queuedAt: '2026-12-16T10:02:00.000Z', startedAt: '2026-12-16T10:02:02.000Z', endedAt: '2026-12-16T10:03:00.000Z' });
const e2e = stageRun({ id: 'P', engine: 'playwright', model: undefined,
  queuedAt: '2026-12-16T10:04:00.000Z', startedAt: '2026-12-16T10:04:02.000Z', endedAt: '2026-12-16T10:05:00.000Z' });
const pwView = (path: string, playwright: boolean | undefined, runs: Run[], over: Partial<View> = {}) => view(path, {
  cases: [{ path: PW_PATH, title: 'Caz PW', tags: [], hash: PW_HASH, ...(playwright === undefined ? {} : { playwright }) }],
  runs, models: [LARGE, SMALL], targets: [TEST_URL], ...over,
});
const pwScenario = (runs: Run[]) => ({ casePath: PW_PATH, corrections: [], runs: runs.map(entry => ({ ...entry, archived: false, analyses: [] })) });
const band = (page: string) => page.match(/<div class="pills stages" role="group" aria-label="Calificare">([^]*?)<\/div>/)?.[1] ?? '';
// One stage of the band: its element, attributes and the state and model it tells screen readers.
const stage = (page: string, label: string) => {
  const found = band(page).match(new RegExp(`<(a|span)([^>]*)><svg[^>]*>(?:(?!</svg>)[^])*</svg>${label}<span class="sr-only">([^<]*)</span></\\1>`));
  return found ? { tag: found[1], attributes: found[2], said: found[3] } : undefined;
};
const postFields = (form: string) => Object.fromEntries([...form.matchAll(/name="([^"]+)" value="([^"]*)"/g)]
  .map(match => [match[1], match[2]]).filter(([name]) => name !== 'requestId'));

test('a deterministic case shows 1 Mare · 2 Mic · 3 E2E: passed stages link to their runs, the next is current, later ones locked', () => {
  const page = render(pwView('/cases', true, [large]));
  const first = stage(page, '1 Mare');
  assert.equal(first?.tag, 'a');
  assert.match(first.attributes, /href="\/runs\/L" class="badge s-passed"/);
  assert.equal(first.said, ` · trecută · ${modelLabel(LARGE)}`);
  const second = stage(page, '2 Mic');
  assert.equal(second?.tag, 'span');
  assert.match(second.attributes, /class="chip"[^]*aria-current="step"/);
  assert.equal(second.said, ` · curentă · ${modelLabel(SMALL)}`);
  assert.equal(stage(page, '3 E2E')?.attributes, ' class="badge" title="Playwright, fără model AI"');
  assert.match(stage(page, '3 E2E')!.said, /blocată/);
  assert.match(band(page), /<span class="strong">Urmează modelul mic<\/span>/);
  assert.doesNotMatch(band(page), /Complet/);
  // The next Midscene launch uses the small stage's model; a passed large run alone is no passed case.
  assert.match(page, new RegExp(`value="${PW_PATH}"[^>]*data-model="${SMALL}" data-available="true"`));
  assert.match(page, new RegExp(`data-status="other" data-path="${PW_PATH}"`));
  assert.deepEqual(placements(render(pwView('/cases?status=passed', true, [large]))), [], 'the Reușite filter leaves it out');
});

test('E2E opens only after both stages pass on this version; Complet and a passed case wait for the Playwright pass', () => {
  const open = render(pwView('/cases', true, [small, large]));
  assert.match(stage(open, '2 Mic')!.attributes, /href="\/runs\/S" class="badge s-passed"/);
  assert.match(stage(open, '3 E2E')!.attributes, /class="chip"[^]*aria-current="step"/);
  assert.match(band(open), /Urmează E2E/);
  const all = open.match(/<form method="post" action="\/runs" class="direct" id="e2e-all-live"[^>]*>([^]*?)<\/form>/);
  assert.ok(all);
  assert.deepEqual(postFields(all[1]), { csrf: 'tok', engine: 'playwright', model: 'auto', target: TEST_URL, verifyDb: 'true', playwrightAll: '1' });
  assert.match(all[1], /<button type="submit"><svg[^]*<\/svg>Rulează E2E · 1 pregătite<\/button>/);
  assert.match(open, new RegExp(`data-status="other" data-path="${PW_PATH}"`));
  // A row whose E2E is open sends to the scenario page instead of rerunning its last Midscene run.
  const row = open.match(new RegExp(`<tr [^>]*data-path="${PW_PATH}"[^]*?</tr>`))?.[0] ?? '';
  assert.match(row, new RegExp(`<a [^>]*href="/cases\\?${new URLSearchParams({ case: PW_PATH })}"[^>]*><svg[^]*?</svg>Deschide E2E</a>`));
  assert.doesNotMatch(row, /Reia acum/);

  const done = render(pwView('/cases', true, [e2e, small, large]));
  assert.match(stage(done, '3 E2E')!.attributes, /href="\/runs\/P" class="badge s-passed"/);
  assert.match(band(done), /<span class="strong">Complet<\/span>/);
  assert.match(done, new RegExp(`data-status="passed" data-path="${PW_PATH}"`));
  assert.match(render(pwView('/', true, [e2e, small, large])), /1 au trecut ultima dată/);
  assert.match(render(pwView('/', true, [small, large])), /0 au trecut ultima dată/);
  // The batch E2E launch targets app-test only.
  assert.doesNotMatch(render(pwView('/cases', true, [small, large], { targets: ['wayland'] })), /playwrightAll/);
});

test('a visual case shows only 1 Mare · 2 Mic with Vizual AI: no E2E stage, launch or export', () => {
  const next = render(pwView('/cases', false, [large]));
  assert.ok(stage(next, '2 Mic'));
  assert.equal(stage(next, '3 E2E'), undefined);
  assert.match(band(next), /Vizual AI/);
  const done = render(pwView('/cases', false, [small, large]));
  assert.match(band(done), /<span class="strong">Complet<\/span>/);
  assert.match(done, new RegExp(`data-status="passed" data-path="${PW_PATH}"`));
  assert.match(done, /Rulează E2E · 0 pregătite<\/button>/);
  const scenario = render(pwView(`/cases?case=${PW_PATH}`, false, [small, large], { scenario: pwScenario([small, large]) }));
  assert.match(band(scenario), /Complet/);
  assert.doesNotMatch(scenario, /cases\/playwright|name="engine"/);
});

test('stage runs of another YAML version or on the wrong model confirm nothing; cases without playwright keep their old verdict', () => {
  for (const stale of [{ ...large, hash: 'b'.repeat(64) }, { ...large, actualModel: SMALL }, { ...large, model: SMALL, actualModel: SMALL }]) {
    const page = render(pwView('/cases', true, [stale]));
    assert.doesNotMatch(band(page), /s-passed/, JSON.stringify(stale));
    assert.match(stage(page, '1 Mare')!.attributes, /aria-current="step"/);
    assert.match(page, new RegExp(`value="${PW_PATH}"[^>]*data-model="${LARGE}"`));
    assert.match(page, new RegExp(`data-status="other" data-path="${PW_PATH}"`));
  }
  const old = render(pwView('/cases', undefined, [large]));
  assert.equal(band(old), '');
  assert.match(old, new RegExp(`data-status="passed" data-path="${PW_PATH}"`));
  assert.match(old, new RegExp(`value="${PW_PATH}"[^>]*data-model="${executionModel(PW_PATH, [LARGE, SMALL])}"`));
});

test('runs carry their engine and stage; a Playwright run hides the model rerun and never reads Model indisponibil', () => {
  const list = render(pwView('/runs', true, [e2e, small, large]));
  for (const label of ['E2E · Playwright', 'Etapa 2 · Mic', 'Etapa 1 · Mare']) assert.match(list, new RegExp(`<span class="tag">${label}</span>`));
  assert.match(list, /Playwright · fără model/);
  assert.doesNotMatch(list, /Model indisponibil|\/runs\/P\/rerun/);
  // The small run's rerun launches the model the case's next Midscene stage needs.
  assert.match(list, new RegExp(`action="/runs/S/rerun" class="direct">(?:(?!</form>)[^])*name="model" value="${SMALL}"`));

  const detail = render(pwView('/runs/P', true, [e2e]));
  assert.match(detail, /<dt>Etapă<\/dt><dd>E2E · Playwright<\/dd>/);
  assert.match(detail, /<span class="tag">E2E · Playwright<\/span>/);
  assert.doesNotMatch(detail, /Reia acum|id="rerun-P"|Model indisponibil/);
  const dialog = renderRerun(pwView('/runs/P', true, [e2e]), e2e);
  assert.match(dialog, /Reluarea E2E pornește din pagina scenariului\./);
  assert.match(dialog, /class="primary" disabled>Pornește reluarea/);
  const history = render(pwView(`/cases?case=${PW_PATH}`, true, [e2e], { scenario: pwScenario([e2e]) }));
  assert.match(history, /<span class="tag">E2E · Playwright<\/span>/);
  assert.match(history, /Playwright determinist, fără model AI/);
});

test('the scenario page launches the current stage with its model, then E2E on app-test, and exports the spec once open', () => {
  const page = (runs: Run[], over: Partial<View> = {}) =>
    render(pwView(`/cases?case=${encodeURIComponent(PW_PATH)}`, true, runs, { scenario: pwScenario(runs), ...over }));
  const forms = (html: string) => [...html.matchAll(/<form method="post" action="\/runs" class="direct">([^]*?)<\/form>/g)].map(match => postFields(match[1]));
  const first = page([]);
  assert.deepEqual(forms(first), [{ csrf: 'tok', casePath: PW_PATH, model: stageModel('large', [LARGE, SMALL]), target: TEST_URL, verifyDb: 'true' }]);
  assert.equal(stageModel('large', [LARGE, SMALL]), LARGE);
  assert.match(first, new RegExp(`Rulează cu ${modelLabel(stageModel('large', [LARGE, SMALL]))}</button>`));
  assert.doesNotMatch(first, /cases\/playwright/);
  assert.equal(forms(page([], { models: [ASTRA, LARGE, SMALL] }))[0]?.model, LARGE, 'Opus, not Astra, without a saved model');
  for (const models of [[SMALL], [ASTRA, SMALL]]) {
    const noLarge = page([], { models });
    assert.match(noLarge, /<button type="submit" class="primary" disabled><svg[^>]*>(?:(?!<\/svg>)[^])*<\/svg>Model mare indisponibil<\/button>/, models.join());
  }
  assert.match(page([large], { models: [LARGE] }), /class="primary" disabled><svg[^>]*>(?:(?!<\/svg>)[^])*<\/svg>Model mic indisponibil<\/button>/);
  const steps = /<p class="muted">Pașii sunt automați\. Modelele verifică raportul\. Playwright îi repetă fără AI\.<\/p>/;
  assert.match(first, steps);
  assert.doesNotMatch(page([], { cases: [{ path: PW_PATH, title: 'Caz PW', tags: [], hash: PW_HASH, playwright: false }] }), steps, 'visual cases have no deterministic steps');
  const open = page([small, large]);
  assert.deepEqual(forms(open), [{ csrf: 'tok', engine: 'playwright', model: 'auto', target: TEST_URL, verifyDb: 'true', casePath: PW_PATH }]);
  assert.match(open, new RegExp(`href="/cases/playwright\\?case=${encodeURIComponent(PW_PATH)}" download>`));
  assert.doesNotMatch(open, /<form(?:(?!<\/form>)[^])*<form/, 'no form inside another');
  assert.match(open, /<\/svg>Rulează E2E<\/button>/);
  assert.match(page([e2e, small, large]), /<\/svg>Reia E2E<\/button>/);
  assert.match(page([{ ...small, status: 'running' }, large]), new RegExp(`class="primary" disabled><svg[^>]*>(?:(?!</svg>)[^])*</svg>Rulează cu ${modelLabel(SMALL)}</button>`));
});

test('the band names the current stage by its run: Eșec, Eroare, Întrerupt, În coadă and În curs, Urmează without a run', () => {
  const said = (runs: Run[]) => band(render(pwView('/cases', true, runs))).match(/<span class="strong">([^<]*)<\/span>/)?.[1];
  assert.equal(said([]), 'Urmează modelul mare');
  assert.equal(said([{ ...large, status: 'queued' }]), 'În coadă · modelul mare');
  assert.equal(said([{ ...small, status: 'failed' }, large]), 'Eșec la modelul mic');
  assert.equal(said([{ ...small, status: 'error' }, large]), 'Eroare la modelul mic');
  assert.equal(said([{ ...small, status: 'interrupted' }, large]), 'Întrerupt la modelul mic');
  assert.equal(said([{ ...e2e, status: 'running' }, small, large]), 'În curs · E2E');
  assert.equal(said([{ ...e2e, status: 'failed' }, small, large]), 'Eșec la E2E');
  assert.equal(said([small, large]), 'Urmează E2E');
});

test('the qualification reads qualificationRuns when http passes them; the live stamps follow it and ignore requestId', () => {
  const base = pwView('/cases', true, []);
  const withHistory = render({ ...base, qualificationRuns: [small, large] });
  assert.match(band(withHistory), /Urmează E2E/);
  assert.match(band(render(base)), /Urmează modelul mare/);
  const stamp = (page: string) => page.match(/id="cases-live" data-live="([^"]+)"/)?.[1];
  assert.notEqual(stamp(withHistory), stamp(render({ ...base, qualificationRuns: [{ ...small, status: 'failed' }, large] })));
  const scenario = pwView(`/cases?case=${PW_PATH}`, true, [large], { scenario: pwScenario([large]) });
  const live = (page: string) => page.match(/id="scenario-live" data-live="([^"]+)"/)?.[1];
  assert.ok(live(render(scenario)));
  assert.equal(live(render(scenario)), live(render({ ...scenario })), 'an unchanged scenario keeps its stamp');
});

test('Chromium: the stage band and the E2E controls fit 375px on the list and on the scenario page', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  const runs = [small, large];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://console.test' || route.request().method() !== 'GET') return route.abort();
    const data = pwView(url.href, true, runs, url.searchParams.has('case') ? { scenario: pwScenario(runs) } : {});
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: render(data) });
  });
  for (const path of ['/cases', `/cases?case=${encodeURIComponent(PW_PATH)}`]) {
    await page.goto('http://console.test' + path);
    const group = page.getByRole('group', { name: 'Calificare' });
    assert.equal(await group.getByRole('link').count(), 2, path);
    assert.ok(await group.evaluate(node => node.scrollWidth <= node.clientWidth), `${path}: the band wraps`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `375px: ${path}`);
  }
  assert.ok(await page.getByRole('link', { name: 'Exportă .spec.mjs' }).isVisible());
  assert.ok(await page.getByRole('button', { name: 'Rulează E2E', exact: true }).isEnabled());
  await page.goto('http://console.test/cases');
  assert.ok(await page.getByRole('button', { name: 'Rulează E2E · 1 pregătite' }).isEnabled());
  assert.deepEqual(errors, []);
});

test('local launch button and runs link follow category and status filters while keeping target=portal-local', () => {
  const localCatalog = [
    { path: 'cases/local/invitation-shared.ts', title: 'Invitație partajată', tags: ['zona:Portal local', 'grup:Invitații'], hash: 'a'.repeat(64) },
    { path: 'cases/local/refused.ts', title: 'Acces refuzat', tags: ['zona:Portal local', 'grup:Acces'], hash: 'b'.repeat(64) },
    { path: 'cases/local/admin.ts', title: 'Administrator', tags: ['zona:Admin local', 'grup:Roluri'], hash: 'c'.repeat(64) },
  ];
  const passedRun: Run = {
    id: '1'.repeat(32),
    title: 'Invitație partajată',
    casePath: 'cases/local/invitation-shared.ts',
    hash: 'a'.repeat(64),
    status: 'passed',
    queuedAt: '2026-12-26T08:00:00.000Z',
    startedAt: '2026-12-26T08:00:01.000Z',
    endedAt: '2026-12-26T08:00:10.000Z',
    target: 'portal-local',
    engine: 'playwright',
    verifyDb: true,
  };
  const page = (query: string, cases = localCatalog, runs: Run[] = []) => render({
    url: new URL('http://localhost/cases' + query),
    cases,
    runs,
    models: [],
    targets: ['portal-local'],
    csrf: 'csrf',
  });
  const launch = (text: string) => {
    const form = /<form[^>]*id="local-all">.*?<\/form>/s.exec(text)?.[0] ?? '';
    return {
      paths: [...form.matchAll(/name="casePath" value="([^"]+)"/g)].map(match => match[1]),
      disabled: /<button[^>]*disabled/.test(form),
      form,
    };
  };

  const all = page('');
  assert.deepEqual(launch(all).paths, localCatalog.map(c => c.path));
  assert.match(launch(all).form, /Rulează toate · 3</);
  assert.match(all, /href="\/runs\?target=portal-local">Vezi capturile/);
  assert.doesNotMatch(all, /Rulează Portal și Admin/);

  const zone = page('?zone=Portal+local');
  assert.deepEqual(launch(zone).paths, ['cases/local/invitation-shared.ts', 'cases/local/refused.ts']);
  assert.match(launch(zone).form, /Rulează Portal local · 2</);
  assert.match(zone, /href="\/runs\?target=portal-local&#38;zone=Portal\+local">Vezi capturile/);

  const group = page('?zone=Portal+local&group=Invitații');
  assert.deepEqual(launch(group).paths, ['cases/local/invitation-shared.ts']);
  assert.match(launch(group).form, /Rulează Portal local \/ Invitații · 1</);
  assert.match(group, /href="\/runs\?target=portal-local&#38;zone=Portal\+local&#38;group=Invita%C8%9Bii">Vezi capturile/);

  const filtered = page('?status=passed', localCatalog, [passedRun]);
  assert.deepEqual(launch(filtered).paths, ['cases/local/invitation-shared.ts']);
  assert.match(launch(filtered).form, /Rulează filtrul · 1</);

  const zoneFiltered = page('?zone=Portal+local&status=passed', localCatalog, [passedRun]);
  assert.deepEqual(launch(zoneFiltered).paths, ['cases/local/invitation-shared.ts']);
  assert.match(launch(zoneFiltered).form, /Rulează Portal local \(filtrat\) · 1</);

  const withBrokenAdmin = localCatalog.map(c => c.path === 'cases/local/admin.ts' ? { ...c, error: 'lipsă build' } : c);
  assert.equal(launch(page('?zone=Portal+local', withBrokenAdmin)).disabled, false);
  assert.equal(launch(page('?zone=Admin+local', withBrokenAdmin)).disabled, true);
});
