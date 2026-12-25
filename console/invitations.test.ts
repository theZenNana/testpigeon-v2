import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInvitation, result } from './invitations.ts';
import type { Run } from './store.ts';

test('local invitation success requires every checkpoint, in order, and a clean exit', () => {
  const run: Run = { id: 'local', casePath: 'cases/local/invitation-auto.ts', status: 'running', title: 'auto', queuedAt: new Date().toISOString() };
  const stderr = ['mail', 'identity', 'chat', 'portal', 'done'].map(step => 'invitation:auto:' + step).join('\n');
  const ok = { stderr, clean: true, code: 0 };
  assert.ok(isInvitation(run.casePath));
  assert.ok(!isInvitation('cases/local/invitation-unknown.ts'));
  assert.equal(result(run, ok).status, 'passed');
  assert.equal(result(run, { ...ok, code: 1 }).status, 'failed');
  assert.equal(result(run, { ...ok, stopped: 'aborted' }).status, 'interrupted');
  assert.equal(result(run, { ...ok, clean: false }).blocked, true);
  for (const trace of ['', stderr.replace('chat', 'mail'), stderr.replace('auto', 'cold'), stderr + '\ninvitation:auto:done']) {
    const res = result(run, { ...ok, stderr: trace + '\nprivate-raw-log' });
    assert.equal(res.status, 'error');
    assert.ok(!JSON.stringify(res).includes('private-raw-log'));
  }
});

test('local captures are required for success and an interrupted run keeps its status', async t => {
  const { localMedia } = await import('./local-media.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const dir = mkdtempSync('/tmp/msqa-evidence-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run: Run = { id: 'a'.repeat(32), casePath: 'cases/local/refused.ts', status: 'passed', title: 'refused',
    queuedAt: new Date().toISOString(), steps: [{ name: 'refused', status: 'passed' }] };
  assert.equal(localMedia(run, dir, dir, ['denied'], true).status, 'error');
  const stopped = { ...run, id: 'b'.repeat(32), status: 'interrupted' as const };
  assert.equal(localMedia(stopped, dir, dir, ['denied'], false).status, 'interrupted');
  assert.throws(() => localMedia({ ...run, id: '../run' }, dir, dir, [], true));
});
