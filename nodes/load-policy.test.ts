import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { beforeNew, guardLoading, monitorPage } from './load-policy.ts';

test('slow list stops the loaded create before New, keeps a timestamp, refuses the model and allows teardown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'load-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  // A create as a pack writes it: open the list, then wait for New under the load policy.
  const create = async () => {
    await page.goto('/cubes/work/timesheets');
    await beforeNew(page, page.getByRole('link', { name: 'New' }));
  };
  page.setDefaultTimeout(9_000);
  await assert.rejects(create(), /Încărcare prea lungă pe \/cubes\/work\/timesheets/);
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
