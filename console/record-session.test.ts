// Live recording, offline: real Chromium on pages served by context.route, app.pairLogin replaced, app.session and
// app.signIn faked and the database read through a stubbed io.composeExec, so no Docker, no app, no real data.
//   MSQA_OFFLINE=1 node --import tsx --test console/record-session.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { parse } from 'yaml';
import { type AppContext, io as targetIo } from '../packs/demo/nodes/app.ts';
import { io, parseRecordingOptions, parseRecordingPlacement, recordSession } from './record-session.ts';
import { runArtifacts } from './screenshots.ts';
import type { Placement, Run } from './store.ts';

const ORIGIN = 'http://app.test';
const PAGE = '<!doctype html><title>app</title><h1>Organizations</h1><label>Name <input id="org"></label>' +
  `<button onclick="saved.textContent = 'Saved ' + org.value">Save</button><output id="saved"></output>` +
  '<label>Attachment <input type="file"></label><a href="/export.csv">Export</a>';
const SIGN_IN = '<!doctype html><title>app</title><h1>Sign in</h1><label>Email <input id="email"></label>' +
  '<label>Password <input type="password" id="pw"></label>';
const ROW = JSON.stringify([{ id: 'row-1', number: '4', created_at: '2026-12-17T10:00:00.000000Z' }]);
delete process.env.TARGET_STRICT_TARGET;
delete process.env.MSQA_VERIFY_DB;

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());

const signIn = async ({ context }: { context: AppContext }) => {
  await context.page.goto('/');
  return { summary: 'Signed in', data: { account: 'admin@fake.example', commit: 'abc1234' } };
};

type Fake = (input: Record<string, unknown>, context: AppContext) => Promise<unknown>;
const noop: Fake = async () => {};

// One recording's page, run and run directory; `rows` is what every database read answers. app.session and
// app.signIn keep their input schema and do only what `session` and `signInStep` do.
const setup = async (t: TestContext, { login = signIn, rows = (): string => ROW, session = noop, signInStep = noop } = {}) => {
  const base = mkdtempSync(join(tmpdir(), 'record-session-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const browserContext = await browser.newContext({ baseURL: ORIGIN });
  t.after(() => browserContext.close());
  await browserContext.route(`${ORIGIN}/**`, (route) => {
    const url = route.request().url();
    if (url.endsWith('/export.csv')) return route.fulfill({ contentType: 'text/csv', headers: { 'content-disposition': 'attachment; filename="export.csv"' }, body: 'name\nE2E\n' });
    return route.fulfill({
      contentType: 'text/html',
      body: url.includes('shown') ? '<p>Your key sk-live-abcdefghijklmnop</p>' : url.includes('/sign-in') ? SIGN_IN : PAGE,
    });
  });
  const page = await browserContext.newPage();
  const nodes = io.nodes;
  const exec = targetIo.composeExec;
  const loginInputs: unknown[] = [];
  const fakes: Record<string, Fake> = { 'app.session': session, 'app.signIn': signInStep };
  io.nodes = async () => (await nodes()).map((node) => node.name === 'app.pairLogin'
    ? { ...node, execute: (async (ctx: { input: unknown; context: AppContext }) => {
      loginInputs.push(ctx.input);
      return login(ctx);
    }) as never }
    : node.name in fakes
      ? { ...node, execute: (async ({ input, context }: { input: Record<string, unknown>; context: AppContext }) => {
        await fakes[node.name](input, context);
        return { summary: node.name };
      }) as never }
      : node);
  const queries: string[] = [];
  targetIo.composeExec = async (_env, _command, _signal, input = '') => {
    queries.push((JSON.parse(input) as { query: string }).query);
    return rows();
  };
  t.after(() => {
    io.nodes = nodes;
    targetIo.composeExec = exec;
  });
  const runs = join(base, 'runs');
  const run: Run = { id: 'rec1', midsceneId: 'live-rec1', casePath: 'cases/40-org.yaml', title: 'Org rename', status: 'running', queuedAt: '2026-12-17T10:00:00.000Z' };
  const runDir = join(runs, run.id);
  const notes: { step: number; look?: number; screenshot: string; dom: string; domPath: string }[] = [];
  const record = (lines: Iterable<string> | AsyncIterable<string>, { signal = AbortSignal.timeout(30_000), placement, login }:
    { signal?: AbortSignal; placement?: Placement; login?: Parameters<typeof recordSession>[0]['login'] } = {}) => recordSession({
    context: { page, startedAt: new Date() }, run, runDir, qaId: 'q1', signal, placement, login,
    lines: (async function* () { yield* lines; })(), notify: (info) => notes.push(info),
  });
  const summary = () => readFileSync(join(runDir, 'test-results', 'live-rec1', 'summary.json'), 'utf8');
  return { page, run, runDir, roots: [runs, join(base, 'report')], notes, queries, record, summary, loginInputs, logins: () => loginInputs.length };
};

const OPEN = '{"app.browser":{"action":"open","cube":"crm/organizations"}}';
const FILL = '{"app.browser":{"action":"fill","role":"textbox","name":"Name","value":"E2E QA Org ${qaId}"}}';
const SAVE = '{"app.browser":{"action":"click","role":"button","name":"Save"}}';
const SAVED = '{"app.browser":{"action":"text","text":"Saved E2E QA Org ${qaId}"}}';
const HEADING = '{"app.browser":{"action":"visible","role":"heading","name":"Organizations"}}';
const DB = '{"app.dbRowExists":{"cube":"crm/organizations","match":{"name":"E2E QA Org ${qaId}"}}}';

test('a recording runs each line at once, keeps ${qaId} in the YAML and leaves the evidence runArtifacts reads', async (t) => {
  const { run, runDir, roots, notes, queries, record, summary } = await setup(t);
  const yaml = await record([OPEN, FILL, '', SAVE, SAVED, DB, 'finish']);
  assert.deepEqual(parse(yaml), {
    beforeAll: [{ 'app.pairLogin': {} }],
    cases: [{ name: 'Org rename', tags: ['live'], steps: [OPEN, FILL, SAVE, SAVED, DB].map((line) => JSON.parse(line)) }],
  });
  assert.equal(run.commit, 'abc1234');
  // The bare node name, which views.ts nodeOf reads; the input is only in summary.json.
  assert.deepEqual(run.steps?.map((step) => [step.name, step.status]), [
    ['app.pairLogin', 'passed'], ...Array(4).fill(['app.browser', 'passed']), ['app.dbRowExists', 'passed'],
  ]);
  assert.deepEqual(JSON.parse(summary()).projects[0].cases[0].steps[5].input.match, { name: 'E2E QA Org q1' });
  // The executed values carry the qaId; the database answer is never in a note.
  assert.match(queries[0], /body ->> 'name' = 'E2E QA Org q1'/);
  assert.deepEqual(notes.map((note) => note.step), [0, 1, 2, 3, 4, 5]);
  assert.match(notes[2].dom, /textbox "Name": E2E QA Org q1/);
  assert.ok(notes.every((note) => existsSync(note.screenshot) && /\/records\/screenshots\/[0-9a-f]{64}\.jpeg$/.test(note.screenshot) && !note.dom.includes('row-1')));
  assert.equal(readFileSync(join(runDir, 'test-results', 'live-rec1', 'records', 'dom-5.txt'), 'utf8'), notes[5].dom);
  const artifacts = runArtifacts(roots, run);
  assert.deepEqual(artifacts.steps.map((step) => [step.name.split(' ')[0], step.status, step.files?.length]), [
    ['app.pairLogin', 'passed', 1], ...Array(4).fill(['app.browser', 'passed', 1]), ['app.dbRowExists', 'passed', 1],
  ]);
  assert.ok(artifacts.screenshots.length >= 2 && artifacts.frames.length >= 2);
});

test('a recording with a placement tags the case zona: and grup: after live', async (t) => {
  const { record } = await setup(t);
  const yaml = await record([OPEN, FILL, SAVE, SAVED, DB, 'finish'], { placement: { zone: 'Motor', group: 'Relații și ștergere' } });
  assert.deepEqual(parse(yaml).cases[0].tags, ['live', 'zona:Motor', 'grup:Relații și ștergere']);
});

test('the recording placement is both --zone and --group, in any order, once each, and a pair of BROWSER_GROUPS', () => {
  const placement = { zone: 'Motor', group: 'Relații și ștergere' };
  assert.equal(parseRecordingPlacement([]), undefined);
  assert.deepEqual(parseRecordingPlacement(['--zone', 'Motor', '--group', 'Relații și ștergere']), placement);
  assert.deepEqual(parseRecordingPlacement(['--group', 'Relații și ștergere', '--zone', 'Motor']), placement);
  for (const args of [
    ['--zone', 'Motor'], ['--group', 'Liste'], ['--zone', 'Motor', '--group'], ['--zone', 'Motor', '--group', 'Liste', '--zone', 'Motor'],
    ['--zone', 'Motor', '--group', 'Liste', 'extra'], ['--zone', 'Motor', '--grup', 'Liste'], ['Motor', 'Liste'],
    // Each value exists, but not as this pair; zone and group are matched exactly.
    ['--zone', 'Motor', '--group', 'Setări'], ['--zone', 'motor', '--group', 'Liste'], ['--zone', 'Motor', '--group', 'Liste '],
    ['--zone', 'Arhivă', '--group', 'Liste'], ['--zone', 'toString', '--group', 'Liste'],
  ]) assert.throws(() => parseRecordingPlacement(args), /^Error: placement is --zone <zone> --group <group>/, args.join(' '));
});

test('the first failure throws with its error and screenshot saved, runs no later line and returns no YAML', async (t) => {
  const { run, notes, summary, record } = await setup(t, { rows: () => '[]' });
  await assert.rejects(record([OPEN, DB, FILL, 'finish']), /^Error: no row in crm\/organizations \{"name":"E2E QA Org q1"\}/);
  assert.deepEqual(run.steps?.map((step) => [step.name, step.status]), [['app.pairLogin', 'passed'], ['app.browser', 'passed'], ['app.dbRowExists', 'failed']]);
  assert.match(run.steps?.[2].error ?? '', /^no row in crm\/organizations/);
  assert.equal(notes.length, 3);
  const last = JSON.parse(summary()).projects[0].cases[0].steps[2];
  assert.equal(last.status, 'failed');
  assert.match(last.uiContext.screenshot.path, /^\.\/screenshots\/[0-9a-f]{64}\.jpeg$/);
});

test('look saves fresh labels and a screenshot under its own name, keeps the step evidence and stays out of the YAML and run.steps', async (t) => {
  const { page, run, runDir, notes, record } = await setup(t);
  const records = join(runDir, 'test-results', 'live-rec1', 'records');
  const yaml = await record((async function* () {
    yield* [OPEN, FILL];
    // The UI changes after step 2 was captured, as a screen that is still loading would.
    await page.evaluate("document.querySelector('h1').textContent = 'Loaded'");
    yield* ['look', SAVE, 'look', SAVED, DB, 'finish'];
  })());
  assert.deepEqual(parse(yaml).cases[0].steps, [OPEN, FILL, SAVE, SAVED, DB].map((line) => JSON.parse(line)));
  assert.equal(run.steps?.length, 6);
  const looks = notes.filter((note) => note.look);
  assert.deepEqual(looks.map((note) => [note.step, note.look, note.domPath]),
    [[2, 1, join(records, 'dom-look-1.txt')], [3, 2, join(records, 'dom-look-2.txt')]]);
  assert.match(readFileSync(looks[0].domPath, 'utf8'), /heading "Loaded"/);
  assert.ok(existsSync(looks[0].screenshot));
  assert.equal(notes[2].domPath, join(records, 'dom-2.txt'));
  assert.match(readFileSync(notes[2].domPath, 'utf8'), /heading "Organizations"/);
  assert.ok(notes.every((note) => readFileSync(note.domPath, 'utf8').startsWith(note.dom)));
});

test('a step that throws an empty or undefined error fails with a fallback message and runs no later line', async (t) => {
  let thrown: unknown;
  const { run, record } = await setup(t, { login: async () => { throw thrown; } });
  for (thrown of [new Error(''), undefined]) {
    await assert.rejects(record([OPEN, HEADING, DB, 'finish']), /^Error: the step failed without an error message$/);
    assert.deepEqual(run.steps?.map((step) => [step.status, step.error]), [['failed', 'the step failed without an error message']]);
  }
});

test('an abort while lines are read stops the recording before finish returns YAML', async (t) => {
  const { record } = await setup(t);
  const controller = new AbortController();
  await assert.rejects(record((async function* () {
    yield* [OPEN, HEADING, DB];
    controller.abort();
    yield 'finish';
  })(), { signal: controller.signal }), { name: 'AbortError' });
});

test('input that ends without the finish line is an error', async (t) => {
  const { run, record } = await setup(t);
  await assert.rejects(record([OPEN, HEADING, DB]), /without a finish line/);
  assert.equal(run.steps?.length, 4);
});

test('finish needs an open and, after the last change or reload, a visible, text or value check and a database check', async (t) => {
  const { record } = await setup(t);
  await assert.rejects(record(['{"app.reload":{}}', HEADING, DB, 'finish']), /at least one app.browser open/);
  await assert.rejects(record([OPEN, HEADING, DB, SAVE, 'finish']), /check after the last change/);
  await assert.rejects(record([OPEN, HEADING, DB, '{"app.reload":{}}', DB, 'finish']), /check after the last change/);
  // hidden passes on a screen that has not loaded yet, so alone it is no UI evidence.
  await assert.rejects(record([OPEN, HEADING, DB, SAVE, '{"app.browser":{"action":"hidden","role":"button","name":"Delete"}}', DB, 'finish']),
    /check after the last change.*hidden alone does not count/);
  await assert.rejects(record([OPEN, HEADING, 'finish']), /at least one database check/);
  // A database check only before the last click proves nothing about what the click did.
  await assert.rejects(record([OPEN, DB, SAVE, HEADING, 'finish']), /at least one database check after the last change/);
});

test('finish takes a final app.dbRowAbsent only for a row a database check saw before the last change', async (t) => {
  let deleted = false;
  const { run, record } = await setup(t, {
    rows: () => (deleted ? '[]' : JSON.stringify([{ id: 'row-1', number: '4', created_at: '2026-12-17T10:00:00.000000Z', field_type: null }])),
  });
  const ABSENT = '{"app.dbRowAbsent":{"cube":"crm/organizations","match":{"kind":"org","name":"E2E QA Org ${qaId}"}}}';
  const both = (node: string, cube = 'crm/organizations', match: object = { name: 'E2E QA Org ${qaId}', kind: 'org' }) =>
    JSON.stringify({ [node]: { cube, match, ...(node === 'app.dbFieldEmpty' ? { field: 'parentId' } : {}) } });
  // The SAVE click stands for the delete: the row is gone for every read after it.
  const deletion = (seen: string) => (async function* () {
    deleted = false;
    yield* [OPEN, seen, SAVE];
    deleted = true;
    yield* [HEADING, ABSENT, 'finish'];
  })();
  // The match keys come in another order than in ABSENT: the same row all the same.
  for (const node of ['app.dbRowExists', 'app.dbFieldEmpty']) {
    const yaml = await record(deletion(both(node)));
    assert.deepEqual(parse(yaml).cases[0].steps, [OPEN, both(node), SAVE, HEADING, ABSENT].map((line) => JSON.parse(line)));
    assert.deepEqual(run.steps?.map((step) => step.name), ['app.pairLogin', 'app.browser', node, 'app.browser', 'app.browser', 'app.dbRowAbsent']);
  }
  const unseen = /^Error: finish needs a app.dbRowExists or app.dbFieldEmpty before the last change .*: crm\/organizations \{"kind":"org","name":"E2E QA Org \$\{qaId\}"\}$/;
  for (const seen of [HEADING, both('app.dbRowExists', 'crm/contacts'), both('app.dbRowExists', 'crm/organizations', { name: 'E2E QA Org ${qaId}' })]) {
    await assert.rejects(record(deletion(seen)), unseen, seen);
    assert.deepEqual(run.steps?.map((step) => step.status), Array(6).fill('passed'), seen);
  }
});

test('a line with a $ key, another node, another variable, a script or a secret is refused before it runs', async (t) => {
  const { run, record } = await setup(t);
  const fill = (name: string, value: string) => JSON.stringify({ 'app.browser': { action: 'fill', role: 'textbox', name, value } });
  const refused = {
    'a step is one JSON line': [
      'not json', '["app.reload"]', '{"app.reload":{},"app.browser":{}}', '{"app.pairLogin":{}}', '{"javascript":{"script":"1"}}', '{"app.reload":[]}',
    ],
    'a step holds no \\$ key': [
      '{"app.browser":{"action":"open","cube":"crm/organizations","$":{"timeout":1}}}',
      fill('Name', '${baseUrl}/x'), fill('Name', '<script>alert(1)</script>'), fill('Password', 'hunter2'), fill('Name', 'sk-live-abcdefghijklmnop'),
    ],
  };
  for (const [error, lines] of Object.entries(refused)) {
    for (const line of lines) {
      await assert.rejects(record([line, 'finish']), (caught: Error) => {
        assert.match(caught.message, new RegExp('^' + error), line);
        assert.ok(!caught.message.includes('hunter2') && !caught.message.includes('abcdefghij'), line);
        return true;
      });
      assert.equal(run.steps?.length, 1, line);
    }
  }
});

test('the database checks off are refused before sign-in', async (t) => {
  const { run, record, logins } = await setup(t);
  process.env.MSQA_VERIFY_DB = 'false';
  t.after(() => delete process.env.MSQA_VERIFY_DB);
  await assert.rejects(record([OPEN, HEADING, DB, 'finish']), /needs the database checks on/);
  delete process.env.MSQA_VERIFY_DB;
  run.verifyDb = false;
  await assert.rejects(record([OPEN, HEADING, DB, 'finish']), /needs the database checks on/);
  assert.equal(logins(), 0);
});

test('a failed sign-in stores and throws no pairing link, and saves no pairing screen', async (t) => {
  const { run, runDir, notes, summary, record } = await setup(t, {
    login: async ({ context }) => {
      await context.page.goto('/pair#token=SECRET123');
      throw new Error(`page.waitForURL: Timeout 30000ms exceeded waiting for "${ORIGIN}/pair#token=SECRET123"`);
    },
  });
  await assert.rejects(record(['finish']), (caught: Error) => !caught.message.includes('SECRET123') && /token=\[redacted\]/.test(caught.message));
  assert.equal(run.steps?.[0].status, 'failed');
  assert.ok(!JSON.stringify(run.steps).includes('SECRET123') && !summary().includes('SECRET123'));
  assert.deepEqual(readdirSync(join(runDir, 'test-results', 'live-rec1', 'records', 'screenshots')), []);
  assert.equal(notes.length, 0);
});

test('a step whose screen shows a secret shape fails and saves neither its screenshot nor its labels', async (t) => {
  const { run, runDir, notes, record } = await setup(t);
  await assert.rejects(record(['{"app.browser":{"action":"open","cube":"crm/shown"}}', 'finish']), /no evidence: the screen shows a secret/);
  assert.deepEqual(run.steps?.map((step) => step.status), ['passed', 'failed']);
  assert.equal(notes.length, 1);
  assert.equal(existsSync(join(runDir, 'test-results', 'live-rec1', 'records', 'dom-1.txt')), false);
});

const APP = { zone: 'Aplicație', group: 'Setări' };
const ROUTE = '{"app.browser":{"action":"route","path":"/settings"}}';
const ASSERT = '{"app.session":{"action":"assert","state":"authenticated"}}';
const VALID = '{"app.signIn":{"attempt":"valid"}}';
const WRONG = '{"app.signIn":{"attempt":"wrong"}}';
const session = (action: string) => JSON.stringify({ 'app.session': { action, ...(action === 'switch' ? { to: 'B' } : {}) } });
const TEXT = '{"app.browser":{"action":"text","text":"Organizations"}}';

test('recording options: the placement and at most one of --role, --account or --no-pair, in any order, quoting no argument', () => {
  assert.deepEqual(parseRecordingOptions([]), {});
  assert.deepEqual(parseRecordingOptions(['--zone', 'Aplicație', '--group', 'Setări']), { placement: APP });
  assert.deepEqual(parseRecordingOptions(['--role', 'reader', '--group', 'Setări', '--zone', 'Aplicație']), { placement: APP, login: { role: 'reader' } });
  assert.deepEqual(parseRecordingOptions(['--zone', 'Aplicație', '--account', 'reader@fake.example', '--group', 'Setări']),
    { placement: APP, login: { account: 'reader@fake.example' } });
  assert.deepEqual(parseRecordingOptions(['--group', 'Setări', '--no-pair', '--zone', 'Aplicație']), { placement: APP, login: false });
  assert.deepEqual(parseRecordingOptions(['--role', 'admin']), { login: { role: 'admin' } });
  const leak = 'leak-me@fake.example';
  for (const args of [
    ['--role'], ['--account'], ['--role', leak], ['--role', 'Reader'], ['--account', 'leak-me'], ['--account', ''], ['--no-pair', leak], [leak], ['--pair'],
    ['--role', 'reader', '--role', 'reader'], ['--no-pair', '--no-pair'], ['--account', leak, '--account', leak],
    ['--role', 'reader', '--no-pair'], ['--account', leak, '--role', 'admin'], ['--no-pair', '--account', leak],
    ['--zone', 'Aplicație', '--group', 'Setări', '--zone', 'Aplicație'], ['--role', '--no-pair'], ['--account', '--zone', 'Aplicație', '--group', 'Setări'],
  ]) assert.throws(() => parseRecordingOptions(args), (error: Error) => error.message.startsWith('options are --zone') && !error.message.includes('leak-me'), args.join(' '));
  // A bad placement keeps parseRecordingPlacement's error, which quotes BROWSER_GROUPS only.
  for (const args of [['--zone', 'Aplicație', '--no-pair'], ['--zone', leak, '--group', 'Setări', '--role', 'reader'], ['--role', 'reader', '--zone', 'Motor', '--group', 'Setări']])
    assert.throws(() => parseRecordingOptions(args), (error: Error) => error.message.startsWith('placement is --zone') && !error.message.includes('leak-me'), args.join(' '));
});

test('the login option runs as step 0 and beforeAll alike: a role or account pairs as that, false opens /sign-in and never pairs', async (t) => {
  const { run, notes, record, summary, loginInputs } = await setup(t);
  for (const login of [{ role: 'reader' as const }, { account: 'reader@fake.example' }]) {
    const yaml = await record([OPEN, HEADING, DB, 'finish'], { login });
    assert.deepEqual(parse(yaml).beforeAll, [{ 'app.pairLogin': login }]);
    assert.deepEqual(loginInputs.at(-1), login);
    assert.deepEqual(JSON.parse(summary()).projects[0].cases[0].steps[0].input, login);
  }
  notes.length = 0;
  const yaml = await record([ROUTE, HEADING, DB, 'finish'], { login: false });
  assert.deepEqual(parse(yaml).beforeAll, [{ 'app.browser': { action: 'route', path: '/sign-in' } }]);
  assert.deepEqual(run.steps?.[0].name, 'app.browser');
  assert.equal(run.commit, undefined);
  assert.equal(loginInputs.length, 2);
  assert.match(notes[0].dom, /heading "Sign in"/);
});

test('without database checks only an Aplicație case passes, with a final app.session assert and a UI check, tagged ui-only', async (t) => {
  const { record } = await setup(t, { signInStep: async (input, context) => void (input.attempt === 'valid' && await context.page.goto('/')) });
  // A reader opening a cube and changing nothing; then non-cube cases: a route, no pairing, a switch, a pair.
  for (const [lines, login] of [
    [[OPEN, HEADING, ASSERT]], [[ROUTE, HEADING, ASSERT]], [[VALID, HEADING, ASSERT], false],
    [[OPEN, session('switch'), HEADING, ASSERT]], [[session('pair'), ASSERT, HEADING]],
  ] as [string[], false?][]) {
    const yaml = await record([...lines, 'finish'], { placement: APP, login });
    assert.deepEqual(parse(yaml).cases[0].tags, ['live', 'ui-only', 'zona:Aplicație', 'grup:Setări'], lines.join(' '));
  }
  const hint = '; or, in zone Aplicație with no database check, a app.session assert after the last change';
  const dbError = 'finish needs at least one database check after the last change or navigation';
  for (const [lines, placement, error, login] of [
    [[OPEN, HEADING], APP, dbError + hint],
    [[ROUTE, HEADING], APP, dbError + hint],
    // The assert counts only after the last change.
    [[OPEN, ASSERT, SAVE, HEADING], APP, dbError + hint],
    [[VALID, HEADING], APP, 'finish needs at least one app.browser open or route' + hint, false],
    // Neither the assert nor at is a UI check.
    [[ROUTE, ASSERT], APP, 'finish needs a visible, text, value, once or download check'],
    [[ROUTE, '{"app.browser":{"action":"at","path":"/settings"}}', ASSERT], APP, 'finish needs a visible, text, value, once or download check'],
    // No zone, Motor or Fluxuri: never without the database.
    [[ROUTE, HEADING, ASSERT], undefined, dbError],
    [[OPEN, HEADING, ASSERT], { zone: 'Motor', group: 'Liste' }, dbError],
    [[OPEN, HEADING, ASSERT], { zone: 'Fluxuri', group: 'Facturare' }, dbError],
    [[session('pair'), HEADING, ASSERT], { zone: 'Motor', group: 'Roluri' }, 'finish needs at least one app.browser open on a cube in zone Motor'],
    // Any database check keeps every database rule, in Aplicație too.
    [[OPEN, DB, SAVE, HEADING, ASSERT], APP, dbError],
  ] as [string[], Placement | undefined, string, false?][]) {
    await assert.rejects(record([...lines, 'finish'], { placement, login }), (caught: Error) => {
      assert.ok(caught.message.startsWith(error) && (error.endsWith(hint) || !caught.message.includes('app.session assert')), `${lines.join(' ')}: ${caught.message}`);
      return true;
    });
  }
});

test('Motor and Fluxuri need an open on a cube: a route does not count there, even with a database check', async (t) => {
  const { record } = await setup(t);
  for (const placement of [{ zone: 'Motor', group: 'Liste' }, { zone: 'Fluxuri', group: 'Facturare' }]) {
    await assert.rejects(record([ROUTE, HEADING, DB, 'finish'], { placement }),
      new RegExp(`^Error: finish needs at least one app.browser open on a cube in zone ${placement.zone}$`));
    await record([OPEN, ROUTE, HEADING, DB, 'finish'], { placement });
  }
  // Aplicație and no placement keep taking a route.
  await record([ROUTE, HEADING, DB, 'finish'], { placement: APP });
  await record([ROUTE, HEADING, DB, 'finish']);
});

test('route, upload, signIn and a session switch, pair or reuse are changes; once and a passed download are UI checks', async (t) => {
  const { record } = await setup(t);
  for (const change of [ROUTE, '{"app.browser":{"action":"upload"}}', VALID, WRONG, session('switch'), session('pair'), session('reuse')]) {
    await assert.rejects(record([OPEN, HEADING, DB, change, 'finish']), /check after the last change/, change);
    await record([OPEN, HEADING, DB, change, HEADING, DB, 'finish']);
  }
  await record([OPEN, FILL, SAVE, '{"app.browser":{"action":"once","text":"Saved E2E QA Org ${qaId}"}}', DB, 'finish']);
  await record([OPEN, FILL, SAVE, DB, '{"app.browser":{"action":"download","role":"link","name":"Export","extension":"csv"}}', 'finish']);
  await assert.rejects(record([ROUTE, '{"app.browser":{"action":"at","path":"/settings"}}', DB, 'finish']), /hidden alone does not count, nor at alone$/);
});

test('a pairing screen is saved only after a passed app.session pair or reuse whose link is gone; key screens never', async (t) => {
  let to = '/pair';
  let fail = false;
  const { run, notes, runDir, record } = await setup(t, {
    session: async (input, context) => {
      if (input.action === 'assert') return;
      await context.page.goto(to);
      if (fail) throw new Error('the pairing did not finish');
    },
  });
  for (const action of ['pair', 'reuse']) {
    notes.length = 0;
    await record([session(action), 'look', TEXT, ASSERT, 'finish'], { placement: APP });
    assert.deepEqual(notes.map((note) => [note.step, note.look]), [[0, undefined], [1, undefined], [1, 1], [2, undefined], [3, undefined]], action);
  }
  const screenshots = join(runDir, 'test-results', 'live-rec1', 'records', 'screenshots');
  const failed = async (lines: string[], error: RegExp) => {
    const saved = readdirSync(screenshots).length;
    notes.length = 0;
    await assert.rejects(record(lines), (caught: Error) => error.test(caught.message) && !caught.message.includes('SECRET123'));
    assert.equal(run.steps?.at(-1)?.status, 'failed', lines.join(' '));
    assert.ok(!JSON.stringify(run.steps).includes('SECRET123'));
    // No step after step 0 left a screenshot: step 0's is the same image as before.
    assert.deepEqual(notes.filter((note) => run.steps?.[note.step]?.status === 'failed'), [], lines.join(' '));
    assert.equal(readdirSync(screenshots).length, saved);
  };
  const pairScreen = /^no evidence: \/pair is a pairing or key screen/;
  for (to of ['/pair#token=SECRET123', '/pair?token=SECRET123']) await failed([session('pair'), 'finish'], pairScreen);
  // Only the exact /pair may stay: a longer path can hold the link, so the message quotes no path.
  to = '/pair/SECRET123';
  await failed([session('pair'), 'finish'], /^no evidence: a pairing path other than \/pair is never saved$/);
  to = '/pair';
  await failed([session('switch'), 'finish'], pairScreen);
  // After a pair, still on its /pair: visible and a switch are not among the steps that may leave evidence there.
  await failed([session('pair'), HEADING, 'finish'], pairScreen);
  await failed([session('pair'), session('switch'), 'finish'], pairScreen);
  fail = true;
  await failed([session('reuse'), 'finish'], /^the pairing did not finish$/);
  fail = false;
  // A route to the key screen is refused before it runs, as any line naming an API key is.
  await assert.rejects(record(['{"app.browser":{"action":"route","path":"/settings/api-keys"}}', 'finish']), /^Error: a step holds no \$ key/);
  assert.equal(run.steps?.length, 1);
});

test('a typed password reaches neither the saved labels nor the screenshot, escaped or not', async (t) => {
  // The second starts with a quote, so the snapshot quotes it and escapes its " and \.
  const typed = ['wrong-Pass-1', '"wrong": pass\\2'];
  let attempt = 0;
  const unmasked: Buffer[] = [];
  const { run, notes, record } = await setup(t, {
    signInStep: async (_input, context) => {
      await context.page.fill('#pw', typed[attempt++]);
      unmasked.push(await context.page.screenshot({ type: 'jpeg' }));
    },
  });
  await assert.rejects(record([WRONG, WRONG, 'finish'], { login: false }), /finish needs/);
  assert.deepEqual(run.steps?.map((step) => step.status), ['passed', 'passed', 'passed']);
  assert.match(notes[1].dom, /textbox "Password": \[password\]/);
  assert.match(notes[2].dom, /textbox "Password": "\[password\]"/);
  for (const note of notes.slice(1)) {
    const saved = readFileSync(note.domPath, 'utf8');
    assert.ok(!/wrong/.test(note.dom + saved), note.dom);
  }
  // Two values of different lengths: unmasked, their dots differ; saved, one masked image.
  assert.ok(!unmasked[0].equals(unmasked[1]));
  assert.equal(notes[1].screenshot, notes[2].screenshot);
});
