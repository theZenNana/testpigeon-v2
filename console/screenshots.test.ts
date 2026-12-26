// Screenshots of a run, offline: where they sit for a manual and a console run, their order, and the paths, names and
// symlinks the console refuses. The recording test uses Chromium on a blank page only.
//   pnpm exec tsx --test console/screenshots.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, readdirSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { openScreenshot, openVideo, openVideoMp4, prepareVideoMp4, runArtifacts, screenshotCount, screenshotMeta, screenshots, sortFilms, videos } from './screenshots.ts';
import type { Run } from './store.ts';

const A = `${'a'.repeat(64)}.jpeg`;
const B = `${'b'.repeat(64)}.png`;
const C = `${'c'.repeat(64)}.webp`;
const D = `${'d'.repeat(64)}.jpg`;
const MANUAL = '20261216193816-50152b8e';
const CONSOLE = '0123456789abcdef0123456789abcdef';

// The roots as main.ts builds them: <state>/runs and <project>/midscene_run/report.
const setup = (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'console-shots-'));
  t.after(() => rmSync(base, { recursive: true }));
  const roots = [join(base, 'state', 'runs'), join(base, 'project', 'midscene_run', 'report')];
  for (const root of roots) mkdirSync(root, { recursive: true });
  return { base, roots, manualDir: join(base, 'project', 'midscene_run', 'test-results', MANUAL, 'records', 'screenshots') };
};

const run = (id: string, midsceneId?: string): Run => ({
  id,
  casePath: 'cases/a.yaml',
  title: 'A',
  status: 'passed',
  queuedAt: '2026-12-16T00:00:00.000Z',
  ...(midsceneId === undefined ? {} : { midsceneId }),
});

const shot = (path: string, capturedAt: unknown, storage = 'file') => ({ type: 'midscene_screenshot_ref', storage, path, capturedAt });

const write = (dir: string, names: string[]) => {
  mkdirSync(dir, { recursive: true });
  for (const name of names) writeFileSync(join(dir, name), `bytes of ${name}`);
};

const read = (opened: { fd: number } | undefined) => {
  assert.ok(opened);
  try {
    return readFileSync(opened.fd, 'utf8');
  } finally {
    closeSync(opened.fd);
  }
};

test('a manual run lists its screenshots in capture order, mtime when no record names them', (t) => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B, C, D]);
  const records = join(manualDir, '..');
  writeFileSync(
    join(records, 'one.json'),
    JSON.stringify({ executions: [{ tasks: [{ uiContext: { screenshot: shot(`./screenshots/${B}`, 1000) }, recorder: [{ screenshot: shot(`./screenshots/${A}`, 3000) }] }] }] }),
  );
  writeFileSync(
    join(records, 'two.json'),
    JSON.stringify({
      executions: [
        { screenshot: shot(`./screenshots/${A}`, 2000) },
        { screenshot: shot(`./screenshots/${D}`, 1, 'inline') },
        { screenshot: shot(`../screenshots/${D}`, 1) },
        { screenshot: shot(`./screenshots/${D}`, '1') },
      ],
    }),
  );
  writeFileSync(join(records, 'broken.json'), '{"executions":');
  utimesSync(join(manualDir, C), 1.5, 1.5);
  utimesSync(join(manualDir, D), 5, 5);

  assert.deepEqual(screenshots(roots, run(MANUAL, MANUAL)), [{ file: B, capturedAt: 1000 }, { file: C }, { file: A, capturedAt: 2000 }, { file: D }]);
  const opened = openScreenshot(roots, run(MANUAL, MANUAL), B);
  assert.equal(opened?.contentType, 'image/png');
  assert.equal(read(opened), `bytes of ${B}`);
});

test('inline summary and task timing work without the v3 result file, including shared captures', t => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A]);
  const root = join(manualDir, '../..');
  const steps = [10, 20].map(startedAt => ({ name: 'Pas ' + startedAt, status: 'success', startedAt, durationMs: 8 }));
  writeFileSync(join(root, 'summary.json'), JSON.stringify({ projects: [{ files: [{ cases: [{ steps }] }] }] }));
  const tasks = [11, 21].map(start => ({
    subType: 'Click', param: { userInstruction: 'Selectează', effort: 'low' },
    output: { thought: 'Am găsit', actions: ['click'] }, timing: { start, end: start + 2 },
    recorder: [{ screenshot: shot('./screenshots/' + A, start) }],
  }));
  writeFileSync(join(root, 'records/a.json'), JSON.stringify({ executions: [{ name: 'Acțiune', tasks }] }));
  const data = runArtifacts(roots, run(MANUAL, MANUAL));
  assert.equal(data.screenshots.length, 1);
  assert.equal(data.steps.length, 2);
  for (const step of data.steps) {
    assert.equal(step.tasks?.length, 1);
    const task = step.tasks![0];
    assert.deepEqual(task.files, [A]);
    assert.equal(task.input, 'Selectează');
    assert.equal(task.durationMs, 2);
    assert.equal(task.thought, 'Am găsit');
    assert.match(task.output!, /click/);
  }
});

test('missing, corrupt or linked artifacts never replace the saved timeline or read another run', t => {
  const { base, roots, manualDir } = setup(t);
  const root = join(manualDir, '../..');
  const stored = { ...run(MANUAL, MANUAL), steps: [{ name: 'Saved', status: 'passed' }] };
  const check = () => assert.deepEqual(runArtifacts(roots, stored).steps, [{ ...stored.steps[0], tasks: [] }]);
  check();
  mkdirSync(manualDir, { recursive: true });
  const malicious = { name: 'Forbidden', status: 'failed' };
  const outside = join(base, 'outside.json');
  writeFileSync(outside, JSON.stringify({
    projects: [{ cases: [{ steps: [malicious] }] }],
    steps: [malicious], executions: [{ tasks: [malicious] }],
  }));
  symlinkSync(outside, join(root, 'summary.json'));
  symlinkSync(outside, join(root, 'records/linked.json'));
  writeFileSync(join(root, 'records/broken.json'), '{');
  check();
  const other = join(root, '../other');
  mkdirSync(other);
  symlinkSync(outside, join(other, 'attempt.json'));
  const cases = [outside, '../outside.json', 'attempt.json'].map(resultFile => ({ attempts: [{ resultFile }] }));
  writeFileSync(join(other, 'summary.json'), JSON.stringify({ projects: [{ cases }] }));
  assert.deepEqual(runArtifacts(roots, { ...stored, id: 'other', midsceneId: 'other' }).steps, [{ ...stored.steps[0], tasks: [] }]);
});

// One task per record; with no summary each task becomes its own step, in task start order.
const task = (start: number, ...refs: [string, unknown][]) => ({
  subType: 'Click', timing: { start, end: start + 2 },
  recorder: refs.map(([file, capturedAt]) => ({ screenshot: shot('./screenshots/' + file, capturedAt) })),
});

const records = (dir: string, tasks: unknown[]) =>
  writeFileSync(join(dir, '..', 'one.json'), JSON.stringify({ executions: [{ name: 'Pas', tasks }] }));

test('frames follow capture time and join only consecutive repeats, so A B A A gives A B A', t => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B]);
  // The first step records B before A; capture time puts A first.
  writeFileSync(join(manualDir, '..', 'one.json'), JSON.stringify({ executions: [{ tasks: [
    { ...task(10, [A, 100]), uiContext: { screenshot: shot('./screenshots/' + B, 200) } }, task(20, [A, 300]), task(30, [A, 400]),
  ] }] }));
  const data = runArtifacts(roots, run(MANUAL, MANUAL));
  assert.equal(data.steps.length, 3);
  assert.deepEqual(data.frames, [
    { file: A, capturedAt: 100, stepIndices: [0] },
    { file: B, capturedAt: 200, stepIndices: [0] },
    { file: A, capturedAt: 300, stepIndices: [1, 2] },
  ]);
});

test('frames without capture times keep the step order and invent no time', t => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B]);
  records(manualDir, [task(10, [A, undefined], [B, undefined]), task(20, [B, undefined]), task(30, [A, undefined])]);
  assert.deepEqual(runArtifacts(roots, run(MANUAL, MANUAL)).frames, [
    { file: A, stepIndices: [0] }, { file: B, stepIndices: [0, 1] }, { file: A, stepIndices: [2] },
  ]);
});

test('frames drop files the screenshots list lacks and keep an orphan image without steps', t => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B, C]);
  writeFileSync(join(manualDir, '..', 'one.json'), JSON.stringify({ executions: [
    // C is named outside any task: it orders, but belongs to no step.
    { screenshot: shot('./screenshots/' + C, 150) },
    { tasks: [task(10, [A, 100], [D, 120], ['../' + B, 130]), task(20, [B, 200])] },
  ] }));
  assert.deepEqual(runArtifacts(roots, run(MANUAL, MANUAL)).frames, [
    { file: A, capturedAt: 100, stepIndices: [0] },
    { file: C, capturedAt: 150, stepIndices: [] },
    { file: B, capturedAt: 200, stepIndices: [1] },
  ]);
});

test('without records the frames are the screenshots, one each, with no steps', t => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B, C]);
  utimesSync(join(manualDir, C), 1, 1);
  utimesSync(join(manualDir, A), 2, 2);
  utimesSync(join(manualDir, B), 3, 3);
  const data = runArtifacts(roots, run(MANUAL, MANUAL));
  assert.deepEqual(data.screenshots, [{ file: C }, { file: A }, { file: B }]);
  assert.deepEqual(data.frames, data.screenshots.map(shot => ({ ...shot, stepIndices: [] })));
  assert.equal('flowEvidence' in data, false);
});

const E2E = 'cases/e2e/catalog/t862-chat-e2e-rectify-after-close.yaml';
const CHAT = 'Rectifică factura FCT-12 pentru client@example.test';
const line = (fields: Record<string, unknown>) => JSON.stringify({
  date: '2026-12-16', mode: 'test', account: 'qa@example.test', record: 'r1', model: 'Muse Spark 1.3 Contributor', ...fields,
});
const evidence = (t: TestContext, text: string, casePath = E2E, id = CONSOLE) => {
  const { roots } = setup(t);
  write(join(roots[0], id, 'app-e2e'), []);
  writeFileSync(join(roots[0], id, 'app-e2e', 'log.jsonl'), text);
  return { roots, get: (r: Run = { ...run(id), casePath }) => runArtifacts(roots, r).flowEvidence };
};

test('a dependency that failed in chat names its scenario, operation and model, never the account or chat text', t => {
  const { get } = evidence(t, [
    line({ test: 'catalog/t862-chat-e2e-rectify-after-close', catalog: 'T862', through: 'forms', result: 'pass' }),
    line({ test: 'catalog/t044-chat-storno', catalog: 'T044', through: 'mixed', result: 'fail', stoppedAt: 'thread: ' + CHAT }),
  ].join('\n') + '\n');
  assert.deepEqual(get(), { scenario: 'T044', operation: 'thread', model: 'Muse Spark 1.3 Contributor' });
});

test('flow evidence skips bad lines, leaks no message or email, and gives a model only to a chat failure', t => {
  const { get } = evidence(t, [
    '{not json', '[1,2]', 'null',
    line({ test: 'lists/chat-contacts', catalog: 'T1 x', through: 'forms', result: 'fail', stoppedAt: CHAT, model: 'a@b.test' }),
  ].join('\n'));
  const found = get();
  assert.deepEqual(found, { scenario: 'lists/chat-contacts' });
  assert.doesNotMatch(JSON.stringify(found), /@|Rectifică/);
});

test('flow evidence refuses unsafe fields and needs a failure, an e2e case and a console run', t => {
  const { roots, get } = evidence(t, line({ test: '../' + CHAT, catalog: 'X9', through: 'chat', result: 'fail', stoppedAt: 'see-chat: ' + CHAT, model: CHAT }));
  assert.deepEqual(get(), { operation: 'see-chat' });
  writeFileSync(join(roots[0], CONSOLE, 'app-e2e', 'log.jsonl'), line({ test: 'catalog/t151-ro-fiscal', catalog: 'T151', through: 'chat', result: 'pass' }));
  assert.equal(get(), undefined, 'passed');
  writeFileSync(join(roots[0], CONSOLE, 'app-e2e', 'log.jsonl'), line({ catalog: 'T151', through: 'forms', result: 'fail', stoppedAt: 'check: suma' }));
  assert.deepEqual(get(), { scenario: 'T151', operation: 'check' });
  assert.equal(get({ ...run(CONSOLE), casePath: 'cases/a.yaml' }), undefined, 'not e2e');
  assert.equal(get({ ...run(CONSOLE, CONSOLE), casePath: E2E }), undefined, 'manual');
  writeFileSync(join(roots[0], CONSOLE, 'app-e2e', 'log.jsonl'), line({ catalog: 'T151', result: 'fail', stoppedAt: 'check' }) + ' '.repeat(64 * 1024));
  assert.equal(get(), undefined, 'too big');
});

test('flow evidence refuses a symlinked log, log directory or run directory', t => {
  const { roots, base } = setup(t);
  const outside = join(base, 'outside', 'app-e2e');
  write(outside, []);
  writeFileSync(join(outside, 'log.jsonl'), line({ catalog: 'T1', through: 'chat', result: 'fail', stoppedAt: 'thread: x' }));
  const get = (id: string) => runArtifacts(roots, { ...run(id), casePath: E2E }).flowEvidence;
  assert.deepEqual(get('../outside'), undefined, 'traversal');
  mkdirSync(join(roots[0], 'file', 'app-e2e'), { recursive: true });
  symlinkSync(join(outside, 'log.jsonl'), join(roots[0], 'file', 'app-e2e', 'log.jsonl'));
  mkdirSync(join(roots[0], 'dir'));
  symlinkSync(outside, join(roots[0], 'dir', 'app-e2e'));
  symlinkSync(join(base, 'outside'), join(roots[0], 'run'));
  for (const id of ['file', 'dir', 'run']) assert.equal(get(id), undefined, id);
  mkdirSync(join(roots[0], 'real', 'app-e2e'), { recursive: true });
  writeFileSync(join(roots[0], 'real', 'app-e2e', 'log.jsonl'), readFileSync(join(outside, 'log.jsonl')));
  assert.deepEqual(get('real'), { scenario: 'T1', operation: 'thread', model: 'Muse Spark 1.3 Contributor' });
});

test('a console run reads under runs/<id>, with no report', (t) => {
  const { roots } = setup(t);
  const dir = join(roots[0], CONSOLE, 'test-results', MANUAL, 'records', 'screenshots');
  write(dir, [A]);
  // The manual place of the same midsceneId is not this run's.
  write(join(roots[1], '..', 'test-results', MANUAL, 'records', 'screenshots'), [B]);

  assert.deepEqual(screenshots(roots, run(CONSOLE, MANUAL)), [{ file: A }]);
  const opened = openScreenshot(roots, run(CONSOLE, MANUAL), A);
  assert.equal(opened?.contentType, 'image/jpeg');
  assert.equal(read(opened), `bytes of ${A}`);
  assert.equal(openScreenshot(roots, run(CONSOLE, MANUAL), B), undefined);
});

test('unsafe ids, names and paths list nothing and open nothing', (t) => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, `${'e'.repeat(63)}.jpeg`, `${'f'.repeat(64)}.gif`, `${'F'.repeat(64)}.png`, 'notes.txt']);
  mkdirSync(join(manualDir, `${'9'.repeat(64)}.png`));

  assert.deepEqual(screenshots(roots, run(MANUAL, MANUAL)), [{ file: A }]);
  for (const bad of [run(MANUAL), run('..', '..'), run(CONSOLE, '../x'), run(`${CONSOLE}/x`, MANUAL), run('', MANUAL), run('.', '.')]) {
    assert.deepEqual(screenshots(roots, bad), [], `${bad.id} ${bad.midsceneId}`);
    assert.equal(openScreenshot(roots, bad, A), undefined, `${bad.id} ${bad.midsceneId}`);
  }
  for (const file of [`../screenshots/${A}`, join(manualDir, A), `./${A}`, `${'e'.repeat(63)}.jpeg`, `${'f'.repeat(64)}.gif`, `${'9'.repeat(64)}.png`, `${'0'.repeat(64)}.png`]) {
    assert.equal(openScreenshot(roots, run(MANUAL, MANUAL), file), undefined, file);
  }
});

test('a symlink anywhere under the root hides the screenshots', (t) => {
  const { base, roots, manualDir } = setup(t);
  const outside = join(base, 'outside');
  write(outside, [A]);
  write(manualDir, [B]);
  symlinkSync(join(outside, A), join(manualDir, A));
  // A linked record outside the run must not order anything.
  writeFileSync(join(outside, 'record.json'), JSON.stringify({ screenshot: shot(`./screenshots/${B}`, 7) }));
  symlinkSync(join(outside, 'record.json'), join(manualDir, '..', 'linked.json'));

  assert.deepEqual(screenshots(roots, run(MANUAL, MANUAL)), [{ file: B }]);
  assert.equal(openScreenshot(roots, run(MANUAL, MANUAL), A), undefined, 'symlinked file');

  const linked: [string, string, string][] = [
    ['run dir', join(roots[0], 'linked-run'), join(roots[0], CONSOLE)],
    ['screenshots dir', join(base, 'shots'), join(roots[0], CONSOLE, 'test-results', MANUAL, 'records', 'screenshots')],
  ];
  write(join(roots[0], 'linked-run', 'test-results', MANUAL, 'records', 'screenshots'), [A]);
  write(join(base, 'shots'), [A]);
  for (const [name, target, path] of linked) {
    rmSync(join(roots[0], CONSOLE), { recursive: true, force: true });
    mkdirSync(join(path, '..'), { recursive: true });
    symlinkSync(target, path);
    assert.deepEqual(screenshots(roots, run(CONSOLE, MANUAL)), [], name);
    assert.equal(openScreenshot(roots, run(CONSOLE, MANUAL), A), undefined, name);
  }
});

test('media index counts only ordinary images, without relying on records', (t) => {
  const { roots, manualDir } = setup(t);
  write(manualDir, [A, B, 'other.png']);
  symlinkSync(join(manualDir, A), join(manualDir, C));
  writeFileSync(join(manualDir, '..', 'broken.json'), '{');
  const manual = run(MANUAL, MANUAL);
  assert.deepEqual(screenshotMeta(roots, manual), { count: 2, firstFile: A });
  assert.equal(screenshotCount(roots, manual), 2);
  assert.equal(screenshotCount(roots, run('../bad', MANUAL)), 0);
});

const film = 'page@' + 'a'.repeat(32) + '.webm';
const bare = 'b'.repeat(32) + '.webm';

test('both Playwright names need a terminal run and a regular completion marker, the main session first', async (t) => {
  const { roots } = setup(t);
  const dir = join(roots[0], CONSOLE, 'video');
  const done = run(CONSOLE);
  // The main session opens first and closes last. The pause sets the two times of creation apart.
  write(dir, [bare]);
  await sleep(50);
  write(dir, [film, 'wrong.webm', 'a'.repeat(31) + '.webm']);
  utimesSync(join(dir, film), 1, 1);
  assert.deepEqual(videos(roots, done), []);
  assert.equal(openVideo(roots, done, film), undefined);
  writeFileSync(join(dir, '.complete'), '');
  for (const status of ['running', 'queued'] as const) {
    assert.deepEqual(videos(roots, { ...done, status }), []);
    assert.equal(openVideo(roots, { ...done, status }, film), undefined);
  }
  for (const status of ['passed', 'failed', 'error', 'interrupted'] as const) {
    assert.deepEqual(videos(roots, { ...done, status }), [bare, film].map(file => ({ file, size: ('bytes of ' + file).length })));
  }
  const opened = openVideo(roots, done, film);
  assert.equal(opened?.contentType, 'video/webm');
  assert.equal(read(opened), 'bytes of ' + film);
  assert.equal(openVideo(roots, { ...done, casePath: 'cases/31-settings-api-keys-create-revoke.yaml' }, film), undefined);
});

test('the film created first comes first; without that time the one closed last, then the largest, then by name', () => {
  const item = (file: string, birthtimeMs: number, mtimeMs: number, size = 1) => ({ file, birthtimeMs, mtimeMs, size });
  const order = (...films: ReturnType<typeof item>[]) => [films, [...films].reverse()].map((list) => sortFilms(list).map(({ file }) => file).join(''));
  assert.deepEqual(order(item('b', 10, 50), item('a', 20, 90)), ['ba', 'ba']);
  assert.deepEqual(order(item('b', 10, 90), item('a', 10, 50)), ['ba', 'ba'], 'created in the same tick');
  assert.deepEqual(order(item('b', 0, 90), item('a', 0, 50)), ['ba', 'ba'], 'no time of creation');
  assert.deepEqual(order(item('b', 0, 90), item('a', 20, 50)), ['ba', 'ba'], 'only one time of creation');
  assert.deepEqual(order(item('b', 10, 50, 2), item('a', 10, 50, 1)), ['ba', 'ba']);
  assert.deepEqual(order(item('a', 10, 50), item('b', 10, 50)), ['ab', 'ab']);
});

test('the order of three films is the same from any order they are read in', () => {
  // By pairs, a is before b by creation, b before c and c before a by last change.
  const [a, b, c] = [{ file: 'a', birthtimeMs: 10, mtimeMs: 10, size: 1 }, { file: 'b', birthtimeMs: 20, mtimeMs: 30, size: 1 }, { file: 'c', birthtimeMs: 0, mtimeMs: 20, size: 1 }];
  const orders = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  const sorted = (films: typeof orders) => films.map((list) => sortFilms(list).map(({ file }) => file).join(''));
  assert.deepEqual(sorted(orders), Array(6).fill('bca'));
  assert.deepEqual(sorted(orders.map((list) => list.map((film) => ({ ...film, birthtimeMs: film.birthtimeMs || 30 })))), Array(6).fill('abc'));
});

test('video refuses symlinked ancestors, marker and file, empty files, directories and traversal', (t) => {
  const { roots, base } = setup(t);
  const real = join(roots[0], CONSOLE, 'video');
  write(real, [film, '.complete']);
  const check = (id: string, file: string) => assert.equal(openVideo(roots, run(id), file), undefined);
  symlinkSync(join(real, film), join(real, bare));
  const empty = '0'.repeat(32) + '.webm';
  const folder = '1'.repeat(32) + '.webm';
  writeFileSync(join(real, empty), '');
  mkdirSync(join(real, folder));
  for (const file of [empty, folder, bare, '../video/' + film, 'other.webm']) check(CONSOLE, file);
  check('../runs/' + CONSOLE, film);
  assert.deepEqual(videos(roots, run(CONSOLE)).map(item => item.file), [film]);
  mkdirSync(join(roots[0], 'link'));
  symlinkSync(real, join(roots[0], 'link', 'video'));
  check('link', film);
  symlinkSync(join(roots[0], CONSOLE), join(roots[0], 'alias'));
  check('alias', film);
  const dir = join(roots[0], 'marker', 'video');
  write(dir, [film]);
  symlinkSync(join(real, '.complete'), join(dir, '.complete'));
  check('marker', film);
  assert.deepEqual(videos(roots, run('marker')), []);
  write(join(base, 'elsewhere', 'video'), [film, '.complete']);
  check('elsewhere', film);
});

test('Playwright publishes WebM only on close, never for API keys or without a run directory', async (t) => {
  const { chromium } = await import('playwright');
  const { default: project } = await import('../packs/demo/midscene.config.ts');
  const { roots } = setup(t);
  const browser = await chromium.launch();
  const previous = process.env.MIDSCENE_RUN_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.MIDSCENE_RUN_DIR;
    else process.env.MIDSCENE_RUN_DIR = previous;
    await browser.close();
  });
  const setupFile = project.projects![0].fileSetup!.setup;
  for (const [id, sourcePath] of [['safe', 'cases/demo.yaml'], ['secret', 'cases/31-settings-api-keys-create-revoke.yaml'], ['manual', 'cases/demo.yaml']]) {
    const dir = join(roots[0], id);
    if (id === 'manual') delete process.env.MIDSCENE_RUN_DIR;
    else process.env.MIDSCENE_RUN_DIR = dir;
    const teardown: Array<() => void | PromiseLike<void>> = [];
    await setupFile({
      project: project.projects![0] as Parameters<typeof setupFile>[0]['project'],
      file: { sourcePath, documentId: id, documentRunId: id }, projectContext: { browser },
      signal: new AbortController().signal, env: process.env, onTeardown: action => teardown.unshift(action),
    });
    const [page] = browser.contexts()[0].pages();
    await page.setContent('<h1>Local recording test</h1>');
    assert.equal(!!page.video(), id === 'safe');
    assert.equal(existsSync(join(dir, 'video', '.complete')), false);
    for (const action of teardown) await action();
    const items = videos(roots, run(id));
    if (id === 'safe') {
      assert.equal(statSync(join(dir, 'video', '.complete')).size, 0);
      assert.equal(items.length, 1);
      assert.equal(readFileSync(join(dir, 'video', items[0].file)).subarray(0, 4).toString('hex'), '1a45dfa3');
    } else {
      assert.equal(existsSync(join(dir, 'video')), false);
      assert.deepEqual(items, []);
    }
  }
});

test('prepareVideoMp4 transcodes WebM to WhatsApp-compatible H.264 MP4, caches it, deduplicates, and enforces guards', async (t) => {
  const { roots } = setup(t);
  const dir = join(roots[0], CONSOLE, 'video');
  const done = run(CONSOLE);
  const webmName = film;
  const mp4Name = film.replace(/\.webm$/, '.mp4');
  mkdirSync(dir, { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', 'color=c=blue:s=321x241:d=0.1',
    '-c:v', 'libvpx', '-an', join(dir, webmName),
  ], { stdio: 'pipe' });

  // Missing .complete marker refuses MP4 preparation.
  assert.equal(await prepareVideoMp4(roots, done, mp4Name), 'missing');
  assert.equal(openVideoMp4(roots, done, mp4Name), undefined);

  writeFileSync(join(dir, '.complete'), '');

  // Non-terminal run, sensitive case, traversal, and missing source WebM are refused.
  assert.equal(await prepareVideoMp4(roots, { ...done, status: 'running' }, mp4Name), 'missing');
  assert.equal(await prepareVideoMp4(roots, { ...done, casePath: 'cases/31-settings-api-keys-create-revoke.yaml' }, mp4Name), 'missing');
  assert.equal(await prepareVideoMp4(roots, done, '../' + mp4Name), 'missing');
  assert.equal(await prepareVideoMp4(roots, done, bare.replace(/\.webm$/, '.mp4')), 'missing');

  // Missing ffmpeg binary reports unavailable without leaving temp files.
  assert.equal(await prepareVideoMp4(roots, done, mp4Name, { ffmpeg: '/nonexistent/ffmpeg-missing' }), 'unavailable');
  assert.equal(existsSync(join(dir, mp4Name)), false);

  // Concurrent requests share one transcode and cache the MP4 on disk.
  const results = await Promise.all([
    prepareVideoMp4(roots, done, mp4Name),
    prepareVideoMp4(roots, done, mp4Name),
  ]);
  assert.deepEqual(results, ['ok', 'ok']);
  const opened = openVideoMp4(roots, done, mp4Name);
  assert.ok(opened);
  assert.equal(opened.contentType, 'video/mp4');
  assert.ok(opened.size > 0);
  const header = readFileSync(opened.fd).subarray(4, 8).toString('ascii');
  closeSync(opened.fd);
  assert.equal(header, 'ftyp');

  // Resulting stream is H.264 Main yuv420p with even dimensions for WhatsApp/mobile playback.
  const probe = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height',
    '-of', 'json',
    join(dir, mp4Name),
  ], { encoding: 'utf8' })) as { streams: Array<{ codec_name: string; profile: string; pix_fmt: string; width: number; height: number }> };
  assert.equal(probe.streams.length, 1);
  assert.deepEqual(probe.streams[0], { codec_name: 'h264', profile: 'Main', pix_fmt: 'yuv420p', width: 320, height: 240 });

  // Cached MP4 is served directly (even if ffmpeg is absent) and never pollutes videos().
  assert.equal(await prepareVideoMp4(roots, done, mp4Name, { ffmpeg: '/nonexistent/ffmpeg-missing' }), 'ok');
  assert.deepEqual(videos(roots, done).map((item) => item.file), [webmName]);

  // Corrupt WebM fails cleanly and leaves no temporary files behind.
  writeFileSync(join(dir, bare), 'not-a-webm');
  const bareMp4 = bare.replace(/\.webm$/, '.mp4');
  assert.equal(await prepareVideoMp4(roots, done, bareMp4), 'failed');
  assert.equal(openVideoMp4(roots, done, bareMp4), undefined);
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp.')), []);

  // Symlinked MP4 destination is refused and not overwritten.
  const linkedWebm = 'c'.repeat(32) + '.webm';
  const linkedMp4 = 'c'.repeat(32) + '.mp4';
  writeFileSync(join(dir, linkedWebm), readFileSync(join(dir, webmName)));
  symlinkSync(join(dir, mp4Name), join(dir, linkedMp4));
  assert.equal(await prepareVideoMp4(roots, done, linkedMp4), 'missing');
  assert.equal(openVideoMp4(roots, done, linkedMp4), undefined);
});
