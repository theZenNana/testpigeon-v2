// recordSession around pairing and sign-in screens, offline: real Chromium on pages served by context.route, and
// app.pairLogin, app.session and app.signIn with their real input schemas but faked steps. No Docker, account or password.
//   MSQA_OFFLINE=1 node --import tsx --test console/record-auth.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { parse } from 'yaml';
import type { AppContext } from '../packs/demo/nodes/app.ts';
import { appNodes } from '../packs/demo/nodes/app.ts';
import { io, recordSession } from './record-session.ts';
import type { Run } from './store.ts';

const ORIGIN = 'http://app.test';
// Show hint puts a secret on the line above or below a password label; Change link and Change field put one on the
// line after it, as Playwright writes a link's href or an empty field's placeholder.
const PAGES: Record<string, string> = {
  '/': '<h1>Today</h1><a href="/pair">Pair</a>',
  '/pair': '<h1>Pair this browser</h1><button>Sign out and continue</button>' +
    `<button onclick="location.hash = 'token=SECRET123'">Show link</button><p id="note"></p><a href="/sign-in">Sign in with a password</a>` +
    `<button onclick="note.textContent = 'token: SECRET123'">Show hint</button>` +
    `<button onclick="document.querySelector('a').setAttribute('href', 'SECRET123')">Change link</button>`,
  '/sign-in': '<h1>Sign in</h1><label>Email <input></label><label>Password <input type="password"></label><p id="note"></p>',
  // As the app's ProfileSettings.tsx: the new password is described by its hint.
  '/settings/profile': '<h1>Profile</h1><label for="current">Current password</label><input id="current" type="password" value="Old value 1">' +
    '<label for="new">New password</label><input id="new" type="password" aria-describedby="hint" value="Next value 22">' +
    '<p id="hint">At least 12 characters.</p><p id="note"></p>' +
    `<button onclick="note.textContent = 'token: SECRET123'">Show hint</button>` +
    `<button onclick="Object.assign(document.querySelector('#new'), { value: '', placeholder: 'SECRET123' })">Change field</button>`,
};
const INVALID = 'This pairing link was already used, has expired or is not valid.';
const WRONG = 'Wrong email or password';
const UI = { zone: 'Aplicație', group: 'Setări' };
delete process.env.MSQA_VERIFY_DB;

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());

// The app takes the token out of the address, as the app's pairing page does; reuse then shows the refusal.
const openLink = async (page: Page, note = '') => {
  await page.goto('/pair#token=SECRET123');
  await page.evaluate((text) => {
    history.replaceState(null, '', '/pair');
    document.querySelector('#note')!.textContent = text;
  }, note);
};
const session = async ({ input, context }: { input: { action: string }; context: AppContext }) => {
  if (input.action === 'pair') await openLink(context.page);
  if (input.action === 'reuse') await openLink(context.page, INVALID);
  return { summary: input.action };
};
const signIn = async ({ context }: { context: AppContext }) => {
  await context.page.evaluate((text) => (document.querySelector('#note')!.textContent = text), WRONG);
  return { summary: 'A wrong password got 401' };
};

// The pack's own Node, for its input schema; later entries of the same name replace it.
const declared = (name: string) => appNodes.find((node) => node.name === name)!;

const setup = async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'record-auth-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const browserContext = await browser.newContext({ baseURL: ORIGIN });
  t.after(() => browserContext.close());
  await browserContext.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>app</title>' + PAGES[new URL(route.request().url()).pathname] }));
  const page = await browserContext.newPage();
  const nodes = io.nodes;
  io.nodes = async () => [...(await nodes()).map((node) => node.name === 'app.pairLogin' ? { ...node, execute: (async () => {
    await page.goto('/');
    return { summary: 'Signed in', data: { commit: 'abc1234' } };
  }) as never } : node), { ...declared('app.session'), execute: session }, { ...declared('app.signIn'), execute: signIn }] as never;
  t.after(() => {
    io.nodes = nodes;
  });
  const run: Run = { id: 'rec1', midsceneId: 'live-rec1', casePath: 'cases/40-auth.yaml', title: 'Auth', status: 'running', queuedAt: '2026-12-17T10:00:00.000Z' };
  const runDir = join(base, 'runs', run.id);
  const notes: { dom: string; screenshot: string }[] = [];
  const record = (lines: string[], login?: false) => recordSession({
    context: { page, startedAt: new Date() }, run, runDir, qaId: 'q1', signal: AbortSignal.timeout(30_000), placement: UI, login,
    lines: (async function* () { yield* lines; })(), notify: (info) => notes.push(info),
  });
  const summary = () => readFileSync(join(runDir, 'test-results', 'live-rec1', 'summary.json'), 'utf8');
  return { run, notes, record, summary };
};

const line = (node: string, input: object) => JSON.stringify({ [node]: input });
const PAIR = line('app.session', { action: 'pair', role: 'reader' });
const REUSE = line('app.session', { action: 'reuse' });
const CONTINUE = line('app.browser', { action: 'click', role: 'button', name: 'Sign out and continue' });
const SIGNED_IN = line('app.session', { action: 'assert', state: 'authenticated' });
const SIGN_IN_WRONG = line('app.signIn', { attempt: 'wrong' });
const ANONYMOUS = line('app.session', { action: 'assert', state: 'anonymous' });
const text = (value: string, action = 'text') => line('app.browser', { action, text: value });

test('after a passed pair or reuse, the click, text, assert and look on the same clean /pair are saved as evidence', async (t) => {
  const { run, notes, record, summary } = await setup(t);
  const steps = [PAIR, CONTINUE, REUSE, text(INVALID), SIGNED_IN];
  const yaml = await record([PAIR, CONTINUE, 'look', REUSE, text(INVALID), 'look', SIGNED_IN, 'finish']);
  assert.deepEqual(parse(yaml).cases[0].steps, steps.map((step) => JSON.parse(step)));
  assert.deepEqual(run.steps?.map((step) => step.status), Array(6).fill('passed'));
  assert.equal(notes.length, 8);
  assert.match(notes[4].dom, /already used, has expired/);
  assert.match(notes[1].dom, /^- link "Sign in with a password":\n {2}- \/url: \/sign-in$/m);
  assert.ok(!summary().includes('SECRET123') && notes.every((note) => !note.dom.includes('SECRET123')));
});

const click = (name: string) => line('app.browser', { action: 'click', role: 'button', name });
const SECRET = /^Error: no evidence: the screen shows a secret, never saved$/;

test('/pair stays unsaved with a secret beside the "Sign in with a password" link, on its own line or the next', async (t) => {
  const { run, notes, record } = await setup(t);
  for (const name of ['Show hint', 'Change link']) {
    notes.length = 0;
    await assert.rejects(record([PAIR, click(name), 'finish']), SECRET, name);
    assert.deepEqual(run.steps?.map((step) => step.status), ['passed', 'passed', 'failed'], name);
    assert.ok(notes.every((note) => !note.dom.includes('SECRET123')), name);
  }
});

test('/settings/profile is saved with its password values masked, and stays unsaved with a secret beside them', async (t) => {
  const { notes, record } = await setup(t);
  const PROFILE = line('app.browser', { action: 'route', path: '/settings/profile' });
  await record([PROFILE, text('Profile'), SIGNED_IN, 'finish']);
  assert.match(notes[1].dom, /^- textbox "New password": \[password\]\n- paragraph: At least 12 characters\.$/m);
  assert.ok(notes.every((note) => !/Old value|Next value|SECRET123/.test(note.dom)));
  for (const name of ['Show hint', 'Change field']) {
    notes.length = 0;
    await assert.rejects(record([PROFILE, click(name), 'finish']), SECRET, name);
    assert.ok(notes.every((note) => !note.dom.includes('SECRET123')), name);
  }
});

test('/pair stays unsaved with a link back in the address or opened without a passed pair', async (t) => {
  const { run, notes, record } = await setup(t);
  const SHOW = line('app.browser', { action: 'click', role: 'button', name: 'Show link' });
  const OPEN_PAIR = line('app.browser', { action: 'click', role: 'link', name: 'Pair' });
  for (const lines of [[PAIR, SHOW], [OPEN_PAIR]]) {
    notes.length = 0;
    await assert.rejects(record([...lines, 'finish']), /^Error: no evidence: \/pair is a pairing or key screen, never saved$/);
    assert.equal(run.steps?.at(-1)?.status, 'failed', lines.join());
    assert.equal(notes.length, lines.length, lines.join());
  }
});

test('the exact "Wrong email or password" is a text or once check after app.signIn wrong, and nothing else', async (t) => {
  const { run, record } = await setup(t);
  for (const action of ['text', 'once']) {
    const yaml = await record([SIGN_IN_WRONG, text(WRONG, action), ANONYMOUS, 'finish'], false);
    assert.deepEqual(parse(yaml).cases[0].steps[1], { 'app.browser': { action, text: WRONG } });
    assert.deepEqual(run.steps?.map((step) => step.status), Array(4).fill('passed'));
  }
  const fill = line('app.browser', { action: 'fill', role: 'textbox', name: 'Email', value: WRONG });
  for (const lines of [[SIGN_IN_WRONG, fill], [text(WRONG)], [SIGN_IN_WRONG, text('Wrong password')], [SIGN_IN_WRONG, text(`${WRONG}.`)]]) {
    await assert.rejects(record([...lines, 'finish'], false), /^Error: a step holds no \$ key/, lines.join());
    assert.equal(run.steps?.length, lines.length, lines.join());
  }
});
