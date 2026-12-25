// A navigation during the capture after app.pairLogin, offline: a fake Page whose first evaluateAll dies with that
// navigation and a fake app.pairLogin through io.nodes, so no browser, no Docker, no app.
//   MSQA_OFFLINE=1 node --import tsx --test console/record-navigation.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from '@midscene/test';
import { io, recordSession } from './record-session.ts';
import type { Run } from './store.ts';

delete process.env.MSQA_VERIFY_DB;

// `landing` is where the navigation that destroys the first read ends; the recording gets no lines after step 0.
const setup = (t: TestContext, landing: string) => {
  const base = mkdtempSync(join(tmpdir(), 'record-navigation-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let url = 'http://app.test/';
  const counts = { logins: 0, reads: 0 };
  const waits: unknown[][] = [];
  const page = {
    url: () => url,
    locator: () => ({
      evaluateAll: async () => {
        if (counts.reads++) return [];
        url = landing;
        throw new Error('locator.evaluateAll: Execution context was destroyed, most likely because of a navigation');
      },
      ariaSnapshot: async () => '- heading "Organizations" [level=1]',
    }),
    screenshot: async () => Buffer.from('jpeg'),
    waitForLoadState: async (...args: unknown[]) => {
      waits.push(args);
    },
  };
  const nodes = io.nodes;
  io.nodes = async () => [{
    name: 'app.pairLogin', title: 'login', description: 'login', inputSchema: z.object({}),
    execute: async () => {
      counts.logins++;
      return { summary: 'Signed in', data: { commit: 'abc1234' } };
    },
  }] as never;
  t.after(() => {
    io.nodes = nodes;
  });
  const run: Run = { id: 'rec1', midsceneId: 'live-rec1', casePath: 'cases/40-org.yaml', title: 'Org', status: 'running', queuedAt: '2026-12-17T10:00:00.000Z' };
  const runDir = join(base, 'runs', run.id);
  const notes: { screenshot: string }[] = [];
  const recording = recordSession({
    context: { page: page as never, startedAt: new Date() }, run, runDir, qaId: 'q1', signal: AbortSignal.timeout(5000),
    lines: (async function* () {})(), notify: (info) => notes.push(info),
  });
  return { run, runDir, notes, counts, waits, recording };
};

test('a capture destroyed by a navigation waits for the page, reads once more and keeps the evidence, with one login', async (t) => {
  const { run, notes, counts, waits, recording } = setup(t, 'http://app.test/organizations');
  await assert.rejects(recording, /without a finish line/);
  assert.deepEqual(run.steps?.map((step) => [step.name, step.status]), [['app.pairLogin', 'passed']]);
  assert.equal(notes.length, 1);
  assert.ok(existsSync(notes[0].screenshot));
  assert.deepEqual(waits, [['domcontentloaded', { timeout: 5000 }]]);
  assert.deepEqual(counts, { logins: 1, reads: 2 });
});

test('the read after a navigation to /pair#... is refused: the step fails with no evidence and no second login', async (t) => {
  const { run, runDir, notes, counts, recording } = setup(t, 'http://app.test/pair#token=SECRET123');
  await assert.rejects(recording, /^Error: no evidence: \/pair is a pairing or key screen, never saved$/);
  assert.equal(run.steps?.[0].status, 'failed');
  assert.equal(notes.length, 0);
  assert.deepEqual(readdirSync(join(runDir, 'test-results', 'live-rec1', 'records', 'screenshots')), []);
  assert.deepEqual(counts, { logins: 1, reads: 1 });
});
