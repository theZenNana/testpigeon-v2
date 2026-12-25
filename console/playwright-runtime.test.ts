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
import { runPlaywright } from './playwright-runtime.ts';
import { readResult } from './result.ts';
import { openStore } from './store.ts';

const CLI = join(dirname(fileURLToPath(import.meta.resolve('playwright/package.json'))), 'cli.js');
const seen: string[] = [];
let server: Server;
let base = '';

before(async () => {
  server = createServer((request, response) => {
    seen.push(request.url ?? '');
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><title>Fixture</title><h1>Fixture</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the fixture server has no port');
  base = `http://127.0.0.1:${address.port}`;
});
after(() => server.close());

const PACK_CONFIG = JSON.stringify(fileURLToPath(new URL('../packs/demo/midscene.config.ts', import.meta.url)));

// A pack with the case at casePath, an empty run directory, and the case's sha256.
function fixture(casePath: string, kase: object) {
  const tmp = mkdtempSync(join(tmpdir(), 'pw-runtime-'));
  const work = join(tmp, 'work');
  const runDir = join(tmp, 'run');
  mkdirSync(join(work, 'cases'), { recursive: true });
  // The spec's process takes this pack from MSQA_PACK: the pack project and Nodes over the fixture's own cases/.
  // Outside the checkout no package.json says ESM, and Playwright would load the project file as CommonJS.
  writeFileSync(join(work, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(work, 'midscene.config.ts'), `export * from ${PACK_CONFIG};\nexport { default } from ${PACK_CONFIG};\n`);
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
const statuses = (runDir: string) => resultOf(runDir).steps?.map((step) => [step.name, step.status]);

describe('runPlaywright through playwright test', { concurrency: true }, () => {
  test('runs every phase with fresh ${qaId} and ${baseUrl}, and writes a v3 result without inputs', async () => {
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
      afterAll: [{ recordToReport: { title: 'end', options: { content: 'note' } } }],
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
      for (const leak of ['"input"', 'hunter2', qaId, '${']) assert.ok(!written.includes(leak), leak);
      const video = readdirSync(join(runDir, 'video'));
      assert.ok(video.includes('.complete'));
      assert.ok(video.some((name) => name.endsWith('.webm') && statSync(join(runDir, 'video', name)).size > 0));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a failed step skips the rest of the case, afterAll still runs, and the run fails', async () => {
    const casePath = 'cases/fixture-fail.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      beforeAll: [{ gotoUrl: { url: '${baseUrl}/start' } }],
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('case 31 records no video, and gotoUrl never leaves the test origin', async () => {
    const casePath = 'cases/31-settings-api-keys-create-revoke.yaml';
    const { tmp, work, runDir, hash } = fixture(casePath, {
      cases: [{ name: 'Fixture leaves the origin', steps: [{ gotoUrl: { url: 'http://example.invalid/x' } }] }],
    });
    try {
      const { code } = await runSpec(work, runDir, casePath, hash);
      assert.notEqual(code, 0);
      assert.deepEqual(statuses(runDir), [['gotoUrl', 'failed']]);
      assert.match(resultOf(runDir).error ?? '', /stays on the test origin http:\/\/127\.0\.0\.1:/);
      assert.equal(existsSync(join(runDir, 'video')), false);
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
