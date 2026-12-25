import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright';
import { guardLoading, monitorPage } from './load-policy.ts';
import { engine } from '../packs/app/nodes/flow-engine.ts';

test('slow list stops the loaded create before New, keeps a timestamp, refuses the model and allows teardown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'load-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.TARGET_E2E_RUNS = dir;
  process.env.TARGET_PACKS_ROOT ??= '..';
  const { browser } = await engine();
  const chromiumBrowser = await chromium.launch();
  t.after(() => chromiumBrowser.close());
  const page = await chromiumBrowser.newPage({ baseURL: 'http://fixture.test' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<div data-slot="empty-title">Loading…</div>' }));
  const context = { page, startedAt: new Date() };
  const stop = monitorPage(context, dir);
  t.after(stop);
  const socket = new EventEmitter();
  (page as unknown as EventEmitter).emit('websocket', socket);
  const request = { _tag: 'Request', tag: 'cubes.list', id: '1', payload: { cube: 'work/timesheets', q: 'private' } };
  socket.emit('framesent', { payload: JSON.stringify([request]) });
  const create = (browser as unknown as { create(p: Page, file: object): Promise<unknown> }).create;
  page.setDefaultTimeout(9_000);
  await assert.rejects(create(page, { cube: 'work/timesheets' }), /Încărcare prea lungă pe \/cubes\/work\/timesheets/);
  socket.emit('framereceived', { payload: JSON.stringify({ requestId: '1', exit: { _tag: 'Success', value: 'private' } }) });
  const log = readFileSync(join(dir, 'loading.jsonl'), 'utf8');
  assert.doesNotMatch(log, /private/);
  const [failure, response] = log.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(failure.type, 'loading');
  assert.ok(failure.pendingListMs[0] >= 5000 && failure.elapsedMs >= 5000);
  assert.equal(response.type, 'cubes.list');
  const calls: string[] = [];
  const run = async (name: string) => guardLoading({ name, description: name,
    async execute() { calls.push(name); } }).execute({ context, input: {} } as never);
  await assert.rejects(run('app.flowCheck'), /Încărcare prea lungă/);
  await assert.rejects(run('aiAct'), /Încărcare prea lungă/);
  await run('app.flowClose');
  assert.deepEqual(calls, ['app.flowClose']);
});
