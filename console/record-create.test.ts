// createRecording on a real temporary store: one recording per target, no overwrite, nothing published on failure.
//   MSQA_OFFLINE=1 node --import tsx --test console/record-create.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRecording } from './record-create.ts';
import { site } from './site.ts';
import { openStore, type Run } from './store.ts';

const YAML = 'web:\n  url: /\ntasks: []\n';
const allPassed = async (run: Run) => {
  run.steps = [{ name: 'open', status: 'passed' }];
  return YAML;
};
const never = async (): Promise<string> => assert.fail('perform must not run');

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'record-create-'));
  const root = join(base, 'project');
  mkdirSync(join(root, 'cases'), { recursive: true });
  const store = openStore(join(base, 'history.sqlite'));
  t.after(() => {
    store.close();
    rmSync(base, { recursive: true });
  });
  return { base, root, dir: join(base, 'state'), store };
}

test('publishes the YAML after every step passed and records the run passed with its sha256', async (t) => {
  const { root, dir, store } = setup(t);
  let runDir = '';
  const run = await createRecording(store, root, dir, 'new-case', 'New case', async (live, path) => {
    assert.equal(store.get(live.id)?.status, 'running');
    runDir = path;
    return allPassed(live);
  });
  assert.match(run.id, /^[0-9a-f]{32}$/);
  assert.equal(run.midsceneId, 'live-' + run.id);
  assert.equal(run.recording, true);
  assert.equal(run.status, 'passed');
  assert.equal(run.target, site.testUrl);
  assert.equal(run.verifyDb, true);
  assert.equal(run.model, undefined);
  assert.equal(run.casePath, 'cases/new-case.yaml');
  assert.equal(run.hash, createHash('sha256').update(YAML).digest('hex'));
  assert.ok(run.endedAt && run.durationMs! >= 0);
  assert.equal(runDir, join(dir, 'runs', run.id));
  assert.equal(statSync(runDir).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(root, run.casePath), 'utf8'), YAML);
  assert.deepEqual(readdirSync(join(root, 'cases')), ['new-case.yaml']);
});

test('refuses a second recording while the first one holds the target', async (t) => {
  const { root, dir, store } = setup(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = createRecording(store, root, dir, 'first', 'First', async (live) => {
    await gate;
    return allPassed(live);
  });
  await assert.rejects(createRecording(store, root, dir, 'second', 'Second', never));
  release();
  const run = await first;
  assert.deepEqual(store.list().map((saved) => saved.id), [run.id]);
  assert.deepEqual(readdirSync(join(dir, 'runs')), [run.id]);
  assert.deepEqual(readdirSync(join(root, 'cases')), ['first.yaml']);
});

test('never overwrites a case, whether it existed before or appeared during the recording', async (t) => {
  const { root, dir, store } = setup(t);
  writeFileSync(join(root, 'cases/taken.yaml'), 'mine');
  await assert.rejects(createRecording(store, root, dir, 'taken', 'Taken', never), /already exists/);
  assert.equal(store.list().length, 0);
  assert.equal(readFileSync(join(root, 'cases/taken.yaml'), 'utf8'), 'mine');

  await assert.rejects(createRecording(store, root, dir, 'late', 'Late', async (live) => {
    writeFileSync(join(root, 'cases/late.yaml'), 'theirs');
    return allPassed(live);
  }), /already exists/);
  assert.equal(readFileSync(join(root, 'cases/late.yaml'), 'utf8'), 'theirs');
  assert.equal(store.list()[0].status, 'failed');
  assert.deepEqual(readdirSync(join(root, 'cases')).sort(), ['late.yaml', 'taken.yaml']);
});

test('a failed or partial recording publishes nothing and keeps the failed run with a redacted error', async (t) => {
  const { root, dir, store } = setup(t);
  await assert.rejects(createRecording(store, root, dir, 'broken', 'Broken', async (live) => {
    live.steps = [{ name: 'open', status: 'passed' }, { name: 'save', status: 'failed' }];
    throw new Error('save failed with api_key=hunter2');
  }), /hunter2/);
  const [failed] = store.list();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /api_key=\[redacted\]/);
  assert.doesNotMatch(failed.error!, /hunter2/);
  assert.equal(failed.steps?.length, 2);
  assert.ok(failed.endedAt && failed.durationMs! >= 0);
  assert.ok(existsSync(join(dir, 'runs', failed.id)));

  await assert.rejects(createRecording(store, root, dir, 'partial', 'Partial', async (live) => {
    live.steps = [{ name: 'open', status: 'passed' }, { name: 'save', status: 'skipped' }];
    return YAML;
  }), /not every step passed/);
  assert.equal(store.list()[0].status, 'failed');
  assert.deepEqual(readdirSync(join(root, 'cases')), []);
});

test('a recording interrupted by a console restart publishes nothing and keeps the interrupted verdict', async (t) => {
  const { root, dir, store } = setup(t);
  await assert.rejects(createRecording(store, root, dir, 'cut', 'Cut', async (live) => {
    store.interrupt();
    return allPassed(live);
  }), /no longer running/);
  assert.equal(store.list()[0].status, 'interrupted');
  assert.deepEqual(readdirSync(join(root, 'cases')), []);
});

test('refuses a bad slug or title, .env and a symlinked cases/ before touching the store', async (t) => {
  const { base, root, dir, store } = setup(t);
  for (const [slug, title] of [['Bad', 't'], ['-x', 't'], ['a/b', 't'], ['a'.repeat(101), 't'],
    ['ok', '${qaId}'], ['ok', 'two\nlines'], ['ok', ' '], ['ok', 'x'.repeat(121)]]) {
    await assert.rejects(createRecording(store, root, dir, slug, title, never), /slug|title/);
  }
  writeFileSync(join(root, '.env'), '');
  await assert.rejects(createRecording(store, root, dir, 'ok', 'Ok', never), /\.env/);
  rmSync(join(root, '.env'));
  const linked = join(base, 'linked');
  mkdirSync(linked);
  symlinkSync(join(root, 'cases'), join(linked, 'cases'));
  await assert.rejects(createRecording(store, linked, dir, 'ok', 'Ok', never), /cases\//);
  assert.equal(store.list().length, 0);
  assert.equal(existsSync(dir), false);
});

test('refuses a title or slug that redactFull would mask, without quoting it, before touching the store', async (t) => {
  const { root, dir, store } = setup(t);
  for (const [slug, title, secret] of [['ok', 'Check token=hunter2', 'hunter2'], ['case-sk-fake0123456789', 'Ok', 'fake0123456789']]) {
    await assert.rejects(createRecording(store, root, dir, slug, title, never), (error: Error) => {
      assert.match(error.message, /^(slug|title):/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
  assert.equal(store.list().length, 0);
  assert.equal(existsSync(dir), false);
});
