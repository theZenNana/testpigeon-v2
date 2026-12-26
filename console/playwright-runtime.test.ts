// Offline: refusals in this process, before any browser; every other run through the real `playwright test` CLI on the
// spec playwrightSpec writes, with real headless Chromium. A local HTTP server is the test origin (TARGET_BASE_URL);
// no app, no Docker, no model. Each run works in its own temporary directory, never in cases/.
//   pnpm exec tsx --test console/playwright-runtime.test.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { playwrightSpec } from './playwright-plan.ts';
import { runPlaywright, safeRedact, shownInput, shownSummary } from './playwright-runtime.ts';
import { readResult } from './result.ts';
import { runArtifacts, videos } from './screenshots.ts';
import { openStore } from './store.ts';
import { render } from './views.ts';

const CLI = join(dirname(fileURLToPath(import.meta.resolve('playwright/package.json'))), 'cli.js');
const seen: string[] = [];
let server: Server;
let base = '';
// What the body of a path holds; any other path shows the heading alone.
const BODIES: Record<string, string> = {
  '/blank': '',
  '/loading': '<p>Loading...</p>',
  '/form': '<h1>New contact</h1><label>Name <input></label><button onclick="document.querySelector(\'h1\').textContent = \'Saved\'">Save</button>',
  '/account': '<h1>Account</h1><label>Password <input type="password"></label>',
  '/secret': '<p>password=hunter2</p>',
  '/key': '<h1>Key created: demo</h1>',
  '/key-text': '<p>Key created: demo</p>',
  '/key-label': '<p>API key: SAMPLE</p>',
  '/key-eq': '<p>API key = SAMPLE</p>',
  '/pin-name': '<h1>Unlock</h1><input name="pin">',
  '/pin-label': '<h1>Unlock</h1><label>PIN <input></label>',
  '/pin-eq': '<p>PIN = 123456</p>',
  '/otp-space': '<p>OTP 123456</p>',
  '/code': '<p>One-time code: 123456</p>',
  '/link': '<p>Open http://app.test/reset-password/SAMPLE</p>',
  '/loading-app': '<p>Loading your workspace&hellip;</p>',
  '/busy': '<div role="progressbar">50%</div><p>One moment</p>',
  '/busy-list': `<div aria-busy="true">Rows</div><p>${'A long list of contacts. '.repeat(5)}</p>`,
  // The mask of the screenshot adds an element to the document: the screen turns into a secret one while it is taken.
  '/turns': `<h1>Profile</h1><input><script>new MutationObserver(() => { document.querySelector('h1').textContent = 'API key: SAMPLE'; })
    .observe(document.documentElement, { childList: true });</script>`,
  '/note': `<h1>Note</h1><input><textarea></textarea><div contenteditable>-</div><script>
    for (const field of document.querySelectorAll('input, textarea')) field.value = location.search;
    document.querySelector('div').textContent = location.search;</script>`,
};

before(async () => {
  server = createServer((request, response) => {
    seen.push(request.url ?? '');
    response.setHeader('content-type', 'text/html');
    const { pathname } = new URL(request.url ?? '/', 'http://fixture');
    response.end(`<!doctype html><title>Fixture</title><body>${BODIES[pathname] ?? '<h1>Fixture</h1>'}</body>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the fixture server has no port');
  base = `http://127.0.0.1:${address.port}`;
});
after(() => server.close());

const PACK_CONFIG = JSON.stringify(fileURLToPath(new URL('../packs/demo/midscene.config.ts', import.meta.url)));

// The demo pack under a prefix of its own. Its database finds one row, or none for a contact called Nobody.
const ownNodes = (prefix = 'demo-crm') => `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { playwrightNodes as nodes } from ${PACK_CONFIG};
const own = {
  'app.dbRowExists': async ({ input }) => {
    if (input.match.name === 'Nobody') throw new Error("0 rows in " + input.cube + " " + JSON.stringify(input.match) + " for " + input.match.apiToken + " expected '" + input.match.pin + "'");
    return { summary: 'Found ' + JSON.stringify(input.match), data: { count: 1, rows: [{ body: 'raw-row' }] } };
  },
  'app.dbRowAbsent': async () => ({ summary: 'SKIPPED DB check', data: { skipped: true } }),
  'app.pairLogin': async ({ context }) => {
    await context.page.goto('/welcome');
    return { summary: 'Signed in as someone@fake.example at /pair/SAMPLE', data: { account: 'someone@fake.example', commit: 'abc1234' } };
  },
  'app.portal': async () => ({ summary: 'word '.repeat(200_000) }),
  // From here on no file whose name ends so can be written.
  'app.signIn': async ({ input }) => {
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...rest) => {
      if (String(path).endsWith(input.attempt)) throw new Error('disk full');
      return write(path, ...rest);
    };
    syncBuiltinESMExports();
  },
};
const { inputSchema } = nodes.find(({ name }) => name === 'app.reload');
const anything = inputSchema.loose();
export const playwrightNodes = Object.keys(own).concat(nodes.map(({ name }) => name)).filter((name, at, all) => all.indexOf(name) === at).map((name) => {
  const node = nodes.find((known) => known.name === name) ?? { ...nodes[0], name };
  return { ...node, name: name.replace('app.', '${prefix}.'), ...(own[name] ? { execute: own[name] } : {}),
    ...(['app.portal', 'app.signIn'].includes(name) ? { inputSchema: anything } : {}) };
});
`;

// A pack with the case at casePath, an empty run directory, and the case's sha256.
function fixture(casePath: string, kase: object, nodes = '') {
  const tmp = mkdtempSync(join(tmpdir(), 'pw-runtime-'));
  const work = join(tmp, 'work');
  const runDir = join(tmp, 'run');
  mkdirSync(join(work, 'cases'), { recursive: true });
  // The spec's process takes this pack from MSQA_PACK: the pack project and Nodes over the fixture's own cases/.
  // Outside the checkout no package.json says ESM, and Playwright would load the project file as CommonJS.
  writeFileSync(join(work, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(work, 'midscene.config.ts'), `export * from ${PACK_CONFIG};\nexport { default } from ${PACK_CONFIG};\n${nodes}`);
  mkdirSync(runDir);
  const bytes = Buffer.from(stringify(kase));
  writeFileSync(join(work, casePath), bytes);
  return { tmp, work, runDir, hash: createHash('sha256').update(bytes).digest('hex') };
}

// The real Playwright Test CLI on the generated spec; resolves with the exit code, never rejects.
function runSpec(work: string, runDir: string, casePath: string, hash: string, env: Record<string, string> = {}) {
  writeFileSync(join(work, 'case.spec.mjs'), playwrightSpec(casePath, hash, true));
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile(process.execPath, [CLI, 'test', '--reporter=line', `--output=${join(dirname(runDir), 'playwright-output')}`], {
      cwd: work,
      timeout: 120_000,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: tmpdir(), MSQA_OFFLINE: '1',
        TARGET_BASE_URL: base, MIDSCENE_RUN_DIR: runDir, MSQA_PACK: work, ...env,
      },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }));
  });
}

// The only directory under test-results, found as runner.ts finds it; the summary's runId is its name.
function resultDir(runDir: string) {
  const [name, ...extra] = readdirSync(join(runDir, 'test-results'));
  assert.deepEqual(extra, []);
  assert.match(name, /^playwright-[0-9a-f-]{36}$/);
  return join(runDir, 'test-results', name);
}
const resultOf = (runDir: string) => {
  const dir = resultDir(runDir);
  const result = readResult(join(dir, 'summary.json'), runDir);
  assert.deepEqual([result.id, result.midsceneId], [basename(dir), basename(dir)]);
  return result;
};
type SavedStep = { node: string; status: string; input?: unknown; output?: unknown; uiContext?: { screenshot: { storage: string; path: string; capturedAt: number } } };
const savedSteps = (runDir: string): SavedStep[] => {
  const { beforeAll, steps, afterAll } = JSON.parse(readFileSync(join(resultDir(runDir), 'steps.json'), 'utf8'));
  return [...beforeAll, ...steps, ...afterAll];
};
const statuses = (runDir: string) => resultOf(runDir).steps?.map((step) => [step.name, step.status]);

describe('runPlaywright through playwright test', { concurrency: true }, () => {
  test('runs every phase with fresh ${qaId} and ${baseUrl}, and writes a v3 result without secrets', async () => {
    const casePath = 'cases/fixture-pass.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      beforeAll: [{ recordToReport: { title: 'start ${qaId}' } }],
      cases: [{
        name: 'Fixture passes',
        steps: [
          { gotoUrl: { url: '${baseUrl}/pass?id=${qaId}', waitUntil: 'load' } },
          { javascript: "(() => { if (!/^\\/pass\\?id=[0-9a-f]{8}$/.test(location.pathname + location.search)) throw new Error('wrong page'); return 'password=hunter2'; })()" },
          { 'app.reload': {} },
        ],
      }],
      afterAll: [{ recordToReport: { title: 'end', options: { content: 'http://app.test/pair/SAMPLE' } } }],
    });
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.equal(code, 0, output);
      // The page load and the reload, both on the same new qaId.
      const visits = seen.filter((url) => url.startsWith('/pass?'));
      assert.equal(visits.length, 2);
      assert.match(visits[0], /^\/pass\?id=[0-9a-f]{8}$/);
      assert.equal(visits[1], visits[0]);
      const result = resultOf(runDir);
      assert.equal(result.status, 'passed');
      assert.equal(result.title, 'Fixture passes');
      assert.equal(result.casePath, casePath);
      assert.deepEqual(statuses(runDir), [
        ['beforeAll recordToReport', 'passed'], ['gotoUrl', 'passed'], ['javascript', 'passed'], ['app.reload', 'passed'], ['afterAll recordToReport', 'passed'],
      ]);
      for (const step of result.steps ?? []) assert.ok(step.startedAt && step.endedAt && step.durationMs !== undefined);
      // No HTML report: result.ts warns, and that is the only warning.
      assert.deepEqual(result.warnings, ['report missing']);
      const written = ['summary.json', 'steps.json'].map((name) => readFileSync(join(resultDir(runDir), name), 'utf8')).join('\n');
      const qaId = visits[0].slice('/pass?id='.length);
      for (const leak of ['hunter2', '?id=', 'wrong page', '${', 'SAMPLE']) assert.ok(!written.includes(leak), leak);
      assert.deepEqual(savedSteps(runDir).map(({ input }) => input),
        [{ title: `start ${qaId}` }, { url: `${base}/pass` }, undefined, {}, { title: 'end' }]);
      assert.deepEqual(savedSteps(runDir).map(({ output }) => output), [undefined, undefined, undefined, { summary: 'Reloaded' }, undefined]);
      assert.equal(result.target, base);
      const video = readdirSync(join(runDir, 'video'));
      assert.ok(video.includes('.complete'));
      assert.ok(video.some((name) => name.endsWith('.webm') && statSync(join(runDir, 'video', name)).size > 0));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the screens and readable steps of a pack with its own prefix reach the page of the run, without a secret', async () => {
    const casePath = 'cases/fixture-screens.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      beforeAll: [{ 'demo-crm.pairLogin': {} }],
      cases: [{
        name: 'Fixture screens',
        steps: [
          { gotoUrl: { url: '/form?token=abc123' } },
          { 'demo-crm.browser': { action: 'fill', role: 'textbox', name: 'Name', value: 'Ada' } },
          { 'demo-crm.browser': { action: 'click', role: 'button', name: 'Save' } },
          { gotoUrl: { url: '/account' } },
          { 'demo-crm.browser': { action: 'fill', role: 'textbox', name: 'Password', value: 'hunter2' } },
          { gotoUrl: { url: '/done' } },
          { 'demo-crm.browser': { action: 'visible', role: 'heading', name: 'Fixture' } },
          { 'demo-crm.dbRowExists': { cube: 'crm/contacts', match: { name: 'Ada', apiToken: 'hunter2' } } },
        ],
      }],
      afterAll: [{ gotoUrl: { url: '/secret' } }],
    }, ownNodes());
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.equal(code, 0, output);
      const steps = savedSteps(runDir);
      // Not the page where pairing ends, a fill, a page with a password field or one that shows a secret. The database check ends the case.
      assert.deepEqual(steps.map(({ uiContext }) => !!uiContext), [false, true, false, true, false, false, true, true, true, false]);
      const records = join(resultDir(runDir), 'records');
      const files = readdirSync(join(records, 'screenshots'));
      const taken = steps.flatMap(({ uiContext }) => uiContext ?? []);
      assert.deepEqual(JSON.parse(readFileSync(join(records, 'playwright.json'), 'utf8')), { captures: taken });
      assert.deepEqual([...new Set(taken.map(({ screenshot }) => screenshot.path))].sort(), files.map((file) => './screenshots/' + file).sort());
      assert.ok(files.length >= 3 && files.length <= taken.length);
      assert.equal(statSync(join(records, 'screenshots')).mode & 0o777, 0o700);
      for (const file of files) {
        const image = readFileSync(join(records, 'screenshots', file));
        assert.equal(file, createHash('sha256').update(image).digest('hex') + '.jpeg');
        assert.equal(image.subarray(0, 3).toString('hex'), 'ffd8ff');
        assert.equal(statSync(join(records, 'screenshots', file)).mode & 0o777, 0o600);
      }

      const result = resultOf(runDir);
      const run = { ...result, id: basename(runDir), verifyDb: true, engine: 'playwright' as const };
      const roots = [tmp, join(tmp, 'project', 'report')];
      const artifacts = runArtifacts(roots, run);
      assert.equal(artifacts.steps.length, steps.length, 'the captures add no step');
      assert.equal(artifacts.screenshots[0].file, basename(taken[0].screenshot.path));
      const page = render({
        url: new URL('/runs/' + run.id, 'http://console.test'), runs: [run], cases: [], models: [], targets: [], csrf: 'tok',
        ...artifacts, videos: videos(roots, run),
      });
      assert.ok(page.includes(` poster="/runs/run/screenshots/${artifacts.screenshots[0].file}"`));
      assert.match(page, /Galerie foto \(\d+\)/);
      assert.doesNotMatch(page, /Nu s-au salvat capturi/);
      const list = page.slice(page.indexOf('id="pasi"'));
      for (const title of [`Deschide ${base}/form`, 'Completează „Name”', 'Apasă „Save”', 'Completează „Password”', 'Verifică că apare „Fixture”',
        'Verifică în DB că există: crm/contacts · name: Ada']) assert.ok(list.includes(title), title);
      assert.match(list, /<code class="path">demo-crm\.browser<\/code>/);
      assert.match(list, /class="step-shots"><a[^>]*>\s*<img loading="lazy"/);
      assert.match(list, /<p class="step-output">1 row\(s\) in crm\/contacts<\/p>/);
      assert.match(list, /<details open><summary>Rezultat<\/summary><pre>[^<]*Signed in[^<]*abc1234/);
      assert.doesNotMatch(list, /Rezultat și explicații AI/);
      assert.match(page, /Pornite · 1 pas DB</);
      const written = ['steps.json', 'summary.json', 'records/playwright.json'].map((name) => readFileSync(join(resultDir(runDir), name), 'utf8')).join('\n');
      for (const leak of ['hunter2', 'token=', 'raw-row', 'SAMPLE', 'someone@']) assert.ok(!written.includes(leak) && !page.includes(leak), leak);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a screen that may hold a secret or shows nothing is never saved, and a capture that fails fails no step', async () => {
    const casePath = 'cases/fixture-refused.yaml';
    const paths = ['/pair', '/pair/abc', '/settings/api-keys', '/sign-in', '/reset-password', '/account', '/secret', '/key', '/blank', '/loading',
      '/key-text', '/key-label', '/key-eq', '/pin-name', '/pin-label', '/pin-eq', '/otp-space', '/code', '/link', '/loading-app', '/busy', '/turns'];
    const { tmp, work, runDir, hash } = fixture(casePath, { cases: [{ name: 'Fixture refused', steps: [
      ...paths.map((url) => ({ gotoUrl: { url } })),
      { javascript: "(() => { Object.defineProperty(document.body, 'innerText', { get() { throw new Error('no text'); } }); })()" },
    ] }] });
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.equal(code, 0, output);
      assert.equal(resultOf(runDir).status, 'passed');
      assert.deepEqual(savedSteps(runDir).filter(({ uiContext }) => uiContext).map(({ input }) => input), []);
      assert.equal(existsSync(join(resultDir(runDir), 'records')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('what a field holds is masked, and a busy page with content is a screen like any other', async () => {
    const casePath = 'cases/fixture-masked.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture masked', steps: ['/note?first', '/note?second-and-longer', '/busy-list'].map((url) => ({ gotoUrl: { url } })) }],
    });
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.equal(code, 0, output);
      const [first, second, list] = savedSteps(runDir).map(({ uiContext }) => uiContext?.screenshot.path);
      assert.ok(first && list);
      assert.equal(second, first, 'the two images differ only in what the fields hold');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the secret a failed check quotes from its input is written nowhere', async () => {
    const casePath = 'cases/fixture-quoted.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture quoted', steps: [{ 'demo-crm.dbRowExists': { cube: 'crm/contacts', match: { name: 'Nobody', apiToken: 'SAMPLE', pin: '12' } } }] }],
    }, ownNodes());
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      const [step] = savedSteps(runDir);
      assert.deepEqual([step.status, step.output, step.input],
        ['failed', undefined, { cube: 'crm/contacts', match: { name: 'Nobody', apiToken: '[redacted]', pin: '[redacted]' } }]);
      assert.match(resultOf(runDir).error ?? '', /^0 rows in crm\/contacts .*Nobody/);
      const written = output + ['steps.json', 'summary.json'].map((name) => readFileSync(join(resultDir(runDir), name), 'utf8')).join('\n');
      for (const leak of ['SAMPLE', '"12"', "'12'", '\\"12\\"']) assert.ok(!written.includes(leak), leak);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a long input and a summary over the limit of the redaction fail no step and keep afterAll', async () => {
    const casePath = 'cases/fixture-long.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture long', steps: [{ recordToReport: { title: 'x'.repeat(60_000) } }, { 'demo-crm.portal': {} }] }],
      afterAll: [{ recordToReport: { title: 'end' } }],
    }, ownNodes());
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.equal(code, 0, output.slice(0, 2000));
      assert.deepEqual(statuses(runDir)?.map(([, status]) => status), ['passed', 'passed', 'passed']);
      const [long, wordy] = savedSteps(runDir);
      assert.deepEqual(long.input, { title: '…' });
      const { summary } = wordy.output as { summary: string };
      assert.ok(summary.startsWith('word word') && summary.length <= 16_001, String(summary.length));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('when one image or their record is not saved, no step points to any and none is left', async () => {
    for (const [at, ending] of ['.jpeg', 'playwright.json'].entries()) {
      const casePath = `cases/fixture-disk-${at}.yaml`;
      const { tmp, work, runDir, hash } = fixture(casePath, {
        cases: [{ name: 'Fixture disk', steps: [{ gotoUrl: { url: '/disk' } }, { 'demo-crm.signIn': { attempt: ending } }] }],
      }, ownNodes());
      try {
        const { code, output } = await runSpec(work, runDir, casePath, hash);
        assert.equal(code, 0, output);
        assert.match(output, /the screenshots were not saved: disk full/);
        assert.ok(savedSteps(runDir).every((step) => !('uiContext' in step)));
        assert.equal(existsSync(join(resultDir(runDir), 'records')), false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test('a link in place of test-results gets nothing written behind it', async () => {
    const casePath = 'cases/fixture-link.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, { cases: [{ name: 'Fixture link', steps: [{ gotoUrl: { url: '/linked' } }] }] });
    mkdirSync(join(tmp, 'elsewhere'));
    symlinkSync(join(tmp, 'elsewhere'), join(runDir, 'test-results'));
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      assert.match(output, /the result was not written: test-results is reached through a link/);
      assert.deepEqual(readdirSync(join(tmp, 'elsewhere')), []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a failed step skips the rest of the case, afterAll still runs, and the run fails', async () => {
    const casePath = 'cases/fixture-fail.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      beforeAll: [{ gotoUrl: { url: '${baseUrl}/blank' } }],
      cases: [{ name: 'Fixture fails', steps: [{ javascript: "(() => { throw new Error('boom'); })()" }, { gotoUrl: { url: '${baseUrl}/never' } }] }],
      afterAll: [{ recordToReport: { title: 'end' } }],
    });
    try {
      const { code, output } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      assert.match(output, /boom/);
      assert.deepEqual(statuses(runDir), [
        ['beforeAll gotoUrl', 'passed'], ['javascript', 'failed'], ['gotoUrl', 'skipped'], ['afterAll recordToReport', 'passed'],
      ]);
      const result = resultOf(runDir);
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', /boom/);
      assert.equal(result.steps?.[2].startedAt, undefined);
      assert.ok(!seen.includes('/never'));
      // A blank page is evidence only of a failure. The step that never ran still says what it was to do.
      assert.deepEqual(savedSteps(runDir).map(({ uiContext }) => !!uiContext), [false, true, false, false]);
      assert.deepEqual(savedSteps(runDir)[2].input, { url: `${base}/never` });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const prefix of ['demo-crm', 'Demo', 'a.b']) test(`a database check that skipped the database fails the run, with the prefix ${prefix}`, async () => {
    const casePath = 'cases/fixture-skipped.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture skipped', steps: [
        { [`${prefix}.dbRowExists`]: { cube: 'crm/contacts', match: { apiToken: 'SAMPLE' } } }, { [`${prefix}.dbRowAbsent`]: { cube: 'crm/contacts', match: { name: 'Ada' } } },
      ] }],
    }, ownNodes(prefix));
    try {
      const { code } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      assert.deepEqual(statuses(runDir), [[`${prefix}.dbRowExists`, 'passed'], [`${prefix}.dbRowAbsent`, 'failed']]);
      assert.match(resultOf(runDir).error ?? '', /skipped the database/);
      assert.deepEqual(savedSteps(runDir).map(({ output }) => output), [{ summary: '1 row(s) in crm/contacts' }, undefined]);
      assert.ok(!readFileSync(join(resultDir(runDir), 'steps.json'), 'utf8').includes('SAMPLE'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('case 31 records no video and no screenshot, and gotoUrl never leaves the test origin', async () => {
    const casePath = 'cases/31-settings-api-keys-create-revoke.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture leaves the origin', steps: [{ gotoUrl: { url: '/keys' } }, { gotoUrl: { url: 'http://example.invalid/x' } }] }],
    });
    try {
      const { code } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      assert.deepEqual(statuses(runDir), [['gotoUrl', 'passed'], ['gotoUrl', 'failed']]);
      assert.match(resultOf(runDir).error ?? '', /stays on the test origin http:\/\/127\.0\.0\.1:/);
      assert.equal(existsSync(join(runDir, 'video')), false);
      assert.equal(existsSync(join(resultDir(runDir), 'records')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a browser that does not start fails the run as an error, every step skipped', async () => {
    const casePath = 'cases/fixture-setup.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, { cases: [{ name: 'Fixture setup', steps: [{ gotoUrl: { url: '${baseUrl}/setup' } }] }] });
    try {
      const { code } = await runSpec(work, runDir, casePath, hash, { PLAYWRIGHT_BROWSERS_PATH: join(tmp, 'no-browsers') });
      assert.notEqual(code, 0);
      const result = resultOf(runDir);
      assert.equal(result.status, 'error');
      assert.deepEqual(statuses(runDir), [['gotoUrl', 'skipped']]);
      assert.match(result.error ?? '', /Executable doesn't exist/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a teardown that fails after passed steps is never a success', async () => {
    const casePath = 'cases/fixture-teardown.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, { cases: [{ name: 'Fixture teardown', steps: [{ gotoUrl: { url: '${baseUrl}/teardown' } }] }] });
    // The video marker opens with O_NOFOLLOW: a link in its place fails midscene.config.ts's teardown.
    mkdirSync(join(runDir, 'video'));
    symlinkSync(join(tmp, 'elsewhere'), join(runDir, 'video', '.complete'));
    try {
      const { code } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      const result = resultOf(runDir);
      assert.equal(result.status, 'error');
      assert.deepEqual(statuses(runDir), [['gotoUrl', 'passed']]);
      assert.match(result.error ?? '', /ELOOP/);
      assert.equal(existsSync(join(tmp, 'elsewhere')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('two results for the same case get their own midsceneIds, and the store takes both', async () => {
    const casePath = 'cases/fixture-twice.yaml';
    const kase = { cases: [{ name: 'Fixture twice', steps: [{ gotoUrl: { url: '${baseUrl}/twice' } }] }] };
    const runs = [fixture(casePath, kase), fixture(casePath, kase)];
    const store = openStore(join(runs[0].tmp, 'console.sqlite'));
    try {
      for (const { code, output } of await Promise.all(runs.map(({ work, runDir, hash }) => runSpec(work, runDir, casePath, hash)))) {
        assert.equal(code, 0, output);
      }
      const results = runs.map(({ runDir }) => resultOf(runDir));
      assert.notEqual(results[0].midsceneId, results[1].midsceneId);
      assert.deepEqual(results.map((result) => store.importRun(result)), [true, true]);
      assert.deepEqual(store.list().map((run) => run.midsceneId).sort(), results.map((result) => result.midsceneId).sort());
    } finally {
      store.close();
      for (const { tmp } of runs) rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const read = (node: string, input: Record<string, unknown>) => shownInput(node, input, 'http://127.0.0.1:4000');
const shown = (node: string, input: Record<string, unknown>) => read(node, input).input;

test('the input of a step is written without scripts, queries, pairing links or the value of a secret', () => {
  assert.equal(shown('javascript', { script: 'secret()' }), undefined);
  assert.deepEqual(shown('gotoUrl', { url: '/a?token=abc#hunter2', timeoutMs: 5 }), { url: 'http://127.0.0.1:4000/a' });
  assert.deepEqual(shown('gotoUrl', { url: 'http://user:hunter2@127.0.0.1:4000/a' }), { url: 'http://127.0.0.1:4000/a' });
  for (const page of ['pair', 'reset-password', 'sign-in', 'auth', 'invite']) {
    assert.deepEqual(shown('gotoUrl', { url: `/${page}/SAMPLE/more` }), { url: `http://127.0.0.1:4000/${page}` });
    assert.deepEqual(shown('demo.browser', { action: 'route', path: `/${page}/SAMPLE?code=SAMPLE` }), { action: 'route', path: `/${page}` });
  }
  assert.equal(shown('gotoUrl', { url: 'http://' }), undefined);
  assert.deepEqual(shown('demo.signIn', { attempt: 'valid', user: 'hunter2' }), { attempt: 'valid' });
  assert.deepEqual(shown('demo.signIn', { attempt: { password: 'hunter2' } }), {});
  assert.deepEqual(shown('demo.pairLogin', { role: 'reader', account: 'someone@fake.example' }), { role: 'reader' });
  assert.deepEqual(shown('demo.pairLogin', {}), {});
  assert.deepEqual(shown('demo.session', { action: 'switch', to: 'B', link: 'SAMPLE' }), { action: 'switch', to: 'B' });
  assert.deepEqual(shown('recordToReport', { title: 'Open /pair/SAMPLE or /reset-password/SAMPLE', options: { content: '/pair/SAMPLE' } }),
    { title: 'Open /pair/[redacted] or /reset-password/[redacted]' });
  for (const action of ['fill', 'value']) for (const name of ['Password', 'API token', 'Secret key', 'PIN', 'OTP code', 'Cookie', 'Key'])
    assert.deepEqual(shown('demo.browser', { action, name, value: 'hunter2' }), { action, name, value: '[redacted]' });
  assert.deepEqual(shown('demo.browser', { action: 'fill', label: 'Password', value: 'hunter2' }), { action: 'fill', value: '[redacted]' });
  assert.deepEqual(shown('demo.any', { list: [{ api_key: 'hunter2', deep: { sessionId: { a: 'hunter2' } } }], text: 'password=hunter2', count: 2, none: null }),
    { list: [{ api_key: '[redacted]', deep: { sessionId: '[redacted]' } }], text: 'password=[redacted]', count: 2, none: null });
});

test('a secret is known by whole words, in any way of writing them, and other words stay', () => {
  const secret = ['password', 'dbPassword', 'passwd', 'clientSecret', 'apiToken', 'authtoken', 'apikey', 'api_key', 'api-key', 'APIKey', 'Authorization', 'Cookie',
    'session_id', 'session-id', 'sessionid', 'sessionId', 'pin', 'userPin', 'otp', 'OTPCode', 'bearer', 'credentials', 'private_key', 'accessKey', 'jwt'];
  const plain = ['description', 'Shipping', 'spinner', 'opinion', 'secretary', 'keyboard', 'key', 'author', 'session', 'laptop', 'tokenized'];
  for (const node of ['Demo.dbRowExists', 'a.b.dbRowAbsent', 'demo.any'])
    assert.deepEqual(shown(node, { match: Object.fromEntries([...secret, ...plain].map((key) => [key, 'SAMPLE'])) }),
      { match: { ...Object.fromEntries(secret.map((key) => [key, '[redacted]'])), ...Object.fromEntries(plain.map((key) => [key, 'SAMPLE'])) } });
  for (const name of ['Shipping', 'Description', 'City']) {
    const input = { action: 'fill', name, value: 'Iași' };
    assert.deepEqual(read('demo.browser', input), { input, hadSecret: false, secrets: [] });
  }
});

test('the words of a pack are written only when its input had no secret, and never for the database or a sign-in', () => {
  const said = (node: string, input: Record<string, unknown>, summary: unknown, data = {}) => shownSummary(node, { summary, data }, read(node, input));
  const match = { apiToken: 'SAMPLE' };
  const echo = 'passed for {"apiToken":"SAMPLE"}';
  for (const prefix of ['app', 'Demo', 'a.b']) {
    assert.equal(said(prefix + '.dbRowExists', { cube: 'crm/contacts', match }, echo), 'passed for crm/contacts');
    assert.equal(said(prefix + '.dbRowExists', { cube: 'crm/contacts', match }, echo, { count: 2 }), '2 row(s) in crm/contacts');
    assert.equal(said(prefix + '.dbRowExists', { cube: 'crm/contacts', match }, echo, { count: 'SAMPLE' }), 'passed for crm/contacts');
    assert.equal(said(prefix + '.dbRowAbsent', { cube: 'crm/contacts', match }, echo), 'no row in crm/contacts');
    assert.equal(said(prefix + '.dbFieldEmpty', { cube: 'crm/contacts', field: 'phone', match }, echo), 'phone is empty in crm/contacts');
  }
  assert.equal(said('demo.pairLogin', {}, 'Signed in as someone@fake.example at /pair/SAMPLE'), 'Signed in');
  assert.equal(said('demo.browser', { action: 'fill', name: 'PIN', value: '1234' }, 'typed 1234'), undefined);
  assert.equal(said('demo.signIn', { attempt: 'valid', user: 'SAMPLE' }, 'signed in SAMPLE'), undefined);
  assert.equal(said('demo.browser', { action: 'click', name: 'Save' }, ' click done '), 'click done');
  assert.equal(said('demo.reload', {}, 'at /pair/SAMPLE, /reset-password/SAMPLE, PIN: 1234, {"apiToken":"SAMPLE"}'),
    'at /pair/[redacted] /reset-password/[redacted] PIN: [redacted], {"apiToken":"[redacted]"}');
  assert.equal(said('demo.reload', {}, 5), undefined);
});

test('a text of any length is masked or left out, never thrown or shown raw', () => {
  assert.equal(safeRedact('x'.repeat(900_000)), '…');
  assert.equal(safeRedact('one two password=hunter2', 12), 'one two…');
  assert.equal(safeRedact('see /pair/SAMPLE'), 'see /pair/[redacted]');
  assert.equal(safeRedact(5 as never), undefined);
  let deep: Record<string, unknown> = { pin: 'SAMPLE' };
  for (let i = 0; i < 100_000; i++) deep = { deep };
  assert.deepEqual(read('demo.any', deep), { hadSecret: true, secrets: [] });
  const { input, hadSecret } = read('demo.any', { list: Array.from({ length: 20 }, () => 'word '.repeat(3_000)) });
  assert.deepEqual([input, hadSecret], [undefined, true], 'short texts that make a long input');
});

describe('runPlaywright refuses before any browser starts', () => {
  const kase = { cases: [{ name: 'Refused', steps: [{ gotoUrl: { url: '${baseUrl}/refused' } }] }] };
  type Options = { body?: object; env?: Record<string, string>; prepare?: (work: string) => void; wrongHash?: boolean };
  const refused = async (casePath: string, reason: RegExp, { body = kase, env = {}, prepare, wrongHash }: Options) => {
    const { tmp, work, runDir, hash } = fixture(casePath, body);
    const saved = { ...process.env };
    try {
      prepare?.(work);
      Object.assign(process.env, { MIDSCENE_RUN_DIR: runDir, TARGET_BASE_URL: base }, env);
      await assert.rejects(runPlaywright(casePath, wrongHash ? '0'.repeat(64) : hash, work), reason);
      assert.deepEqual(readdirSync(runDir), []);
    } finally {
      process.env = saved;
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  test('a case changed since it was queued', () => refused('cases/refused-hash.yaml', /changed since it was queued/, { wrongHash: true }));
  test('a .env in the pack', () =>
    refused('cases/refused-env.yaml', /\.env exists/, { prepare: (work) => writeFileSync(join(work, '.env'), '') }));
  test('MSQA_VERIFY_DB=false', () => refused('cases/refused-db.yaml', /needs the database checks on/, { env: { MSQA_VERIFY_DB: 'false' } }));
  test('a case with a Midscene AI step', () =>
    refused('cases/refused-ai.yaml', /not a Playwright case/, { body: { cases: [{ name: 'AI', steps: [{ aiAssert: 'the page is fine' }] }] } }));
});
