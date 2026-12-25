// Offline: the YAML recordSession emits runs unchanged through a real runTestProject, once with MSQA_VERIFY_DB=true and
// once with false. Real Chromium on page A served by context.route, and the real app.session switching to B, its own
// context with another page; fake pairing and DB, no server, no Docker.
//   MSQA_OFFLINE=1 node --import tsx --test console/record-replay.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runTestProject } from '@midscene/test/config';
import { io as appIo } from '../packs/app/nodes/app.ts';
import { io as sessionIo, recordSession } from './record-session.ts';
import { readResult } from './result.ts';
import type { Run } from './store.ts';

const ORIGIN = 'http://app.test';
// The heading repeats what is typed, so a visible check can name ${qaId}.
const PAGE = '<!doctype html><title>app</title><label>Name <input oninput="out.textContent = this.value"></label><h2 id="out"></h2>';
// Session B's page: a app.browser check of it fails on A, and A's textbox is missing here.
const PAGE_B = '<!doctype html><title>app</title><h1>Session B</h1>';
const url = (specifier: string) => JSON.stringify(import.meta.resolve(specifier));

// Each run gets its own config module: its own ${qaId} and its own DB read log.
const CONFIG = (qaId: string) => `
import { defineNode, z } from ${url('@midscene/test')};
import { defineTestProject } from ${url('@midscene/test/config')};
import { chromium } from ${url('playwright')};
import { browserStep } from ${url('../packs/app/nodes/browser-step.ts')};
import { createAppNodes, io, appEnv } from ${url('../packs/app/nodes/app.ts')};
import { sessionNode } from ${url('../packs/app/nodes/session.ts')};
export const db = { queries: [] };
io.composeExec = async (_env, command, _signal, input) => {
  // The first switch to B signs in with the real app.pairLogin, which mints its link here.
  if (command[1] === 'pair') return ${JSON.stringify(ORIGIN + '/pair#token=fake')};
  db.queries.push(JSON.parse(input).query);
  return JSON.stringify([{ id: 'org-1', number: '1', created_at: '2026-12-17T10:00:00.000000Z' }]);
};
// The real app.pairLogin calls Docker directly, outside io.
const pairLogin = defineNode({
  name: 'app.pairLogin', title: 'Fake pairing', description: 'Opens the routed page.', inputSchema: z.strictObject({}),
  async execute({ context }) {
    await context.page.goto('/');
    return { summary: 'fake pairing', data: { account: 'qa@fake.example', commit: 'fake' } };
  },
});
export const nodes = [pairLogin, ...createAppNodes().filter((node) => node.name !== 'app.pairLogin'), browserStep, sessionNode];
// B: an isolated context with another page; /pair replaces itself with / as the app does once it takes the token.
// Not a 302: Chromium sends the request after a fulfilled redirect to the network, past context.route.
const secondPage = async (browser) => {
  const context = await browser.newContext({ baseURL: ${JSON.stringify(ORIGIN)} });
  await context.route(${JSON.stringify(ORIGIN + '/**')}, (route) => route.fulfill({ contentType: 'text/html',
    body: route.request().url().endsWith('/pair') ? '<script>location.replace("/")</script>' : ${JSON.stringify(PAGE_B)} }));
  const page = await context.newPage();
  // context.route does not see page.request: /api/health and /api/auth/session answer here.
  page.request.get = async (url) => ({ url: () => url, status: () => 200, json: async () =>
    url.endsWith('/api/health') ? { label: appEnv().label } : { authenticated: true, account: { email: 'reader@fake.example', role: 'reader' } } });
  return page;
};
export const fileSetup = {
  name: 'routed-page',
  async setup({ onTeardown }) {
    const browser = await chromium.launch();
    onTeardown(() => browser.close());
    const context = await browser.newContext({ baseURL: ${JSON.stringify(ORIGIN)} });
    await context.route(${JSON.stringify(ORIGIN + '/**')}, (route) => route.fulfill({ contentType: 'text/html', body: ${JSON.stringify(PAGE)} }));
    return { page: await context.newPage(), startedAt: new Date(), secondPage: () => secondPage(browser) };
  },
};
export default defineTestProject({
  projects: [{ name: 'record-replay', fileSetup, files: { include: ['cases/**/*.yaml'] }, variables: { qaId: ${JSON.stringify(qaId)} } }],
  nodes,
});
`;

const LINES = [
  '{"app.browser":{"action":"open","cube":"crm/organizations"}}',
  '{"app.browser":{"action":"fill","role":"textbox","name":"Name","value":"QA Org ${qaId}"}}',
  '{"app.browser":{"action":"value","role":"textbox","name":"Name","value":"QA Org ${qaId}"}}',
  '{"app.browser":{"action":"visible","role":"heading","name":"QA Org ${qaId}"}}',
  // After the switches, app.browser sees B's page, then A's page with what was typed on it.
  '{"app.session":{"action":"switch","to":"B"}}',
  '{"app.browser":{"action":"visible","role":"heading","name":"Session B"}}',
  '{"app.session":{"action":"switch","to":"A"}}',
  '{"app.browser":{"action":"value","role":"textbox","name":"Name","value":"QA Org ${qaId}"}}',
  '{"app.dbRowExists":{"cube":"crm/organizations","match":{"name":"QA Org ${qaId}"}}}',
  'finish',
];

test('the recorded YAML replays through runTestProject with the DB checks on and off, each ${qaId} its own', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'msqa-record-replay-'));
  const saved = { MSQA_VERIFY_DB: process.env.MSQA_VERIFY_DB, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR, TARGET_BASE_URL: process.env.TARGET_BASE_URL };
  const { nodes: realNodes } = sessionIo;
  const { composeExec: realExec } = appIo;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    sessionIo.nodes = realNodes;
    appIo.composeExec = realExec;
    rmSync(dir, { recursive: true, force: true });
  });
  const load = async (name: string, qaId: string) => {
    const configPath = join(dir, `${name}.config.mjs`);
    writeFileSync(configPath, CONFIG(qaId));
    return { configPath, fake: await import(pathToFileURL(configPath).href) };
  };

  process.env.MSQA_VERIFY_DB = 'true';
  // The real app.pairLogin on B accepts only a link and a page on this origin.
  process.env.TARGET_BASE_URL = ORIGIN;
  const { fake: rec } = await load('record', 'rec11111');
  sessionIo.nodes = async () => rec.nodes;
  const run = { id: 'rec', midsceneId: 'live-rec', casePath: 'cases/replay.yaml', title: 'Record and replay', status: 'running', queuedAt: new Date().toISOString(), verifyDb: true } as Run;
  const yaml = await recordSession({
    context: await rec.fileSetup.setup({ onTeardown: (stop: () => unknown) => t.after(stop) }),
    run, runDir: join(dir, 'record'), qaId: 'rec11111', signal: AbortSignal.timeout(60_000),
    lines: (async function* () { yield* LINES; })(), notify: () => {},
  });
  assert.deepEqual(run.steps?.map((step) => step.status), Array(10).fill('passed'));
  assert.deepEqual(rec.db.queries.map((query: string) => query.includes("'QA Org rec11111'")), [true]);
  assert.ok(yaml.includes('QA Org ${qaId}') && !yaml.includes('rec11111'), 'the YAML keeps ${qaId}, not the recorded value');
  mkdirSync(join(dir, 'cases'));
  writeFileSync(join(dir, 'cases/replay.yaml'), yaml);

  for (const [verifyDb, qaId] of [['true', 'run22222'], ['false', 'run33333']]) {
    process.env.MSQA_VERIFY_DB = verifyDb;
    const runDir = join(dir, `run-${verifyDb}`);
    process.env.MIDSCENE_RUN_DIR = runDir;
    const { configPath, fake } = await load(verifyDb, qaId);

    const result = await runTestProject({ cwd: dir, configPath, testPath: 'cases/replay.yaml' });

    const inputs = JSON.stringify(result.cases.flatMap((item) => item.run?.steps ?? []).map((step) => step.input));
    assert.ok(inputs.includes(`QA Org ${qaId}`) && !inputs.includes('rec11111'), `${verifyDb}: ${inputs}`);
    assert.deepEqual(fake.db.queries.map((query: string) => query.includes(`'QA Org ${qaId}'`)), verifyDb === 'true' ? [true] : []);
    const replay = readResult(result.summaryPath, runDir);
    assert.equal(replay.status, 'passed');
    assert.equal(replay.retries, 0);
    assert.deepEqual(replay.steps?.map((step) => [step.name, step.status]), [
      ['beforeAll app.pairLogin', 'passed'],
      ...Array(4).fill(['app.browser', 'passed']),
      ['app.session', 'passed'], ['app.browser', 'passed'], ['app.session', 'passed'], ['app.browser', 'passed'],
      ['app.dbRowExists', verifyDb === 'true' ? 'passed' : 'skipped'],
    ]);
  }
});
