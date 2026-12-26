// Local cases a pack declares: what is accepted, what gives a case its version, how a run ends, and the launch from the page.
// Offline: the child process is real, but a stub writes its files. No browser, no model.
//   pnpm exec tsx --test console/local-cases.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import type { PackLocalCase } from './pack.ts';
import type { Run } from './store.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const home = realpathSync(mkdtempSync(join(tmpdir(), 'local-cases-')));
after(() => rmSync(home, { recursive: true, force: true }));

// PACK is read once per process, so this file names its pack before it loads the engine.
const SLUGS = ['passes', 'no-media', 'hangs', 'fails', 'linked', 'fake-image', 'no-steps', 'unfinished', 'linked-report', 'crashes'];
const pack = join(home, 'pack');
mkdirSync(join(pack, 'cases'), { recursive: true });
writeFileSync(join(pack, 'package.json'), '{ "type": "module" }\n');
const demo = JSON.stringify(join(ROOT, 'packs/demo/midscene.config.ts'));
writeFileSync(join(pack, 'midscene.config.ts'), `export * from ${demo};\nexport { default } from ${demo};
export const localTests = ${JSON.stringify(SLUGS)}.map((slug) => ({
  slug, title: 'Case ' + slug, timeoutMs: slug === 'hangs' ? 1000 : undefined,
  async run() { throw new Error('pack code ran inside the console'); },
}));\n`);
process.env.MSQA_PACK = pack;

const { io, isLocalCase, localCase, localCases, readLocalCases } = await import('./local-cases.ts');
const { automationResponse } = await import('./automation-api.ts');
const { catalog } = await import('./catalog.ts');
const { placement } = await import('./categories.ts');
const { ConsoleState, consoleRoutes } = await import('./http.ts');
const { LOCAL } = await import('./invitations.ts');
const { askIsLocalCasePath, askLocalCaseVerdict, askValidateLocalCase, localRulePath } = await import('./rattle-local.ts');
const { askNeeded } = await import('./rattle.ts');
const { execute } = await import('./runner.ts');
const { runArtifacts, videos } = await import('./screenshots.ts');
const { openStore } = await import('./store.ts');

// Stands for local-case-worker.ts: it leaves in TMPDIR the files a browser would.
const stub = join(home, 'worker.mjs');
writeFileSync(stub, `
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const tmp = process.env.TMPDIR;
const kind = basename(process.argv[2], '.ts');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const report = (steps, more = { done: true }) => writeFileSync(join(tmp, 'steps.json'), JSON.stringify({ steps, ...more }));
const shot = (name, bytes = png) => writeFileSync(join(tmp, 'shots', name + '.png'), bytes);
if (kind === 'crashes') { console.error('no browser here'); process.exit(3); }
mkdirSync(join(tmp, 'shots'));
mkdirSync(join(tmp, 'video'));
const passed = { name: 'Opens', status: 'passed' };
if (kind !== 'no-media') writeFileSync(join(tmp, 'video', 'page@' + 'a'.repeat(32) + '.webm'), Buffer.from('1a45dfa3', 'hex'));
if (kind === 'passes' || kind === 'unfinished') { shot('step-1'); report([passed], { done: kind === 'passes' }); }
if (kind === 'no-media') report([passed]);
if (kind === 'hangs') { report([{ name: 'Waits', status: 'failed' }], { done: false }); setInterval(() => {}, 1000); await new Promise(() => {}); }
if (kind === 'fails') {
  shot('step-1'); shot('failure', Buffer.concat([png, Buffer.alloc(1)]));
  report([passed, { name: 'Saves', status: 'failed', error: 'expected 1, got 2' }], { done: true, error: 'expected 1, got 2' });
  process.exit(1);
}
if (kind === 'linked') { writeFileSync(join(tmp, 'real.png'), png); symlinkSync(join(tmp, 'real.png'), join(tmp, 'shots', 'step-1.png')); report([passed]); }
if (kind === 'fake-image') { shot('step-1', 'not an image'); report([passed]); }
if (kind === 'no-steps') report([]);
if (kind === 'linked-report') { writeFileSync(join(tmp, 'other.json'), '{"steps":[],"done":true}'); symlinkSync(join(tmp, 'other.json'), join(tmp, 'steps.json')); }
`);
const worker = io.worker;
const useStub = (t: TestContext) => {
  io.worker = stub;
  t.after(() => { io.worker = worker; });
};

const queued = (slug: string, more: Partial<Run> = {}): Run => {
  const path = `cases/local/${slug}.ts`;
  return {
    id: randomBytes(16).toString('hex'), casePath: path, title: slug, status: 'running', queuedAt: new Date().toISOString(),
    target: LOCAL, engine: 'playwright', verifyDb: true, hash: localCase(path)?.hash, ...more,
  };
};
const play = async (slug: string, signal = new AbortController().signal, more: Partial<Run> = {}) => {
  const run = await execute(queued(slug, more), home, signal);
  const roots = [join(home, 'runs'), join(home, 'report')];
  return { run, shots: runArtifacts(roots, run).steps.map((step) => step.shots?.length ?? 0), films: videos(roots, run) };
};

const declare = (more: Partial<PackLocalCase> = {}): PackLocalCase => ({ slug: 'smoke', title: 'Smoke', async run() {}, ...more });
const only = (more: Partial<PackLocalCase> = {}) => [...readLocalCases([declare(more)]).values()][0];

test('Rattle resolves the limit and the zone of a declared case, and refuses the others with a reason', () => {
  assert.deepEqual(askValidateLocalCase('smoke', undefined, []), { timeoutMs: 120000, tags: ['zona:Local'] });
  assert.deepEqual(askValidateLocalCase('smoke', 1000, ['grup:Pagini']), { timeoutMs: 1000, tags: ['zona:Local', 'grup:Pagini'] });
  assert.deepEqual(askValidateLocalCase('a-1', 300000, ['x', 'zona:Demo']), { timeoutMs: 300000, tags: ['x', 'zona:Demo'] });
  for (const slug of ['', '-a', 'A', 'a_b', 'a/b', '../a', 'a.ts', 'a'.repeat(101)])
    assert.deepEqual(askValidateLocalCase(slug, undefined, []), { rejected: 'BadSlug' }, slug);
  for (const limit of [0, 999, 300001]) assert.deepEqual(askValidateLocalCase('smoke', limit, []), { rejected: 'BadTimeout' }, String(limit));
  for (const tag of ['', ' \t', 'zona:', 'grup: ', 'x'.repeat(65)]) assert.deepEqual(askValidateLocalCase('smoke', undefined, [tag]), { rejected: 'BadTag' }, tag);
  assert.deepEqual(askValidateLocalCase('smoke', undefined, ['zona:A', 'zona:B']), { rejected: 'DuplicateZone' });
  for (const zone of ['Arhivă', 'Chat', 'Negrupate'])
    assert.deepEqual(askValidateLocalCase('smoke', undefined, ['zona:' + zone]), { rejected: 'ReservedZone' }, zone);
  assert.ok(askIsLocalCasePath('cases/local/smoke.ts'));
  for (const path of ['cases/local/a/b.ts', 'cases/local/../a.ts', 'cases/smoke.ts', 'cases/local/a.yaml']) assert.ok(!askIsLocalCasePath(path), path);
});

test('Rattle names the end of a run: a stop first, then what was left behind, then the steps', () => {
  const ok = { isAborted: false, isTimedOut: false, isClean: true, hasError: false, stepCount: 1, anyStepFailed: false };
  assert.equal(askLocalCaseVerdict(ok), 'passed');
  assert.equal(askLocalCaseVerdict({ ...ok, isAborted: true, isTimedOut: true }), 'interrupted');
  assert.equal(askLocalCaseVerdict({ ...ok, isTimedOut: true, anyStepFailed: true }), 'error');
  assert.equal(askLocalCaseVerdict({ ...ok, isClean: false }), 'error');
  for (const flaw of [{ hasError: true }, { stepCount: 0 }, { anyStepFailed: true }]) assert.equal(askLocalCaseVerdict({ ...ok, ...flaw }), 'failed');
});

test('a pack with a refused, repeated or built-in local case does not load', () => {
  const load = (...tests: unknown[]) => () => readLocalCases(tests as PackLocalCase[]);
  assert.throws(load(declare(), declare({ title: 'Again' })), /"smoke": the slug is declared twice/);
  for (const slug of ['refused', 'invitation-cold']) assert.throws(load(declare({ slug })), /is a built-in scenario/);
  assert.throws(load(declare({ slug: '../up' })), /the slug takes/);
  assert.throws(load(declare({ timeoutMs: 999 })), /out of range/);
  for (const timeoutMs of [-1, 1500.5, '2000']) assert.throws(load({ ...declare(), timeoutMs }));
  for (const more of [{ title: ' ' }, { title: undefined }, { run: 'code' }, { revision: 2 }]) assert.throws(load({ ...declare(), ...more }), /needs a title/);
  assert.equal(readLocalCases([]).size, 0);
});

test('the version of a case changes with its path, title, tags, limit, revision and code, and with nothing else', () => {
  const { hash } = only();
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(only({ timeoutMs: 120000, tags: ['zona:Local'], revision: '' }).hash, hash, 'the defaults spelled out');
  const others = [{ slug: 'other' }, { title: 'Other' }, { tags: ['x'] }, { timeoutMs: 5000 }, { revision: '2' }, { async run() { await Promise.resolve(); } }]
    .map((more) => only(more).hash);
  assert.equal(new Set([hash, ...others]).size, others.length + 1);
});

test('the catalogue lists the cases of the pack under Local, with the version another process reads too', () => {
  const listed = catalog();
  assert.deepEqual(listed, localCases());
  assert.deepEqual(listed.map(({ path }) => path), SLUGS.map((slug) => `cases/local/${slug}.ts`));
  assert.deepEqual(placement(listed[0]), { zone: 'Local', group: '' });
  assert.ok(isLocalCase('cases/local/passes.ts') && isLocalCase('cases/local/refused.ts') && !isLocalCase('cases/local/unknown.ts'));
  const script = "const { localCases } = await import('./console/local-cases.ts'); console.log(JSON.stringify(localCases()));";
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MSQA_OFFLINE: '1', MSQA_PACK: pack },
  });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1) ?? ''), listed);
});

test('a passed run keeps its screenshots and its film', async (t) => {
  useStub(t);
  const { run, shots, films } = await play('passes');
  assert.equal(run.status, 'passed', run.error);
  assert.equal(run.midsceneId, 'local-' + run.id);
  assert.equal(run.steps?.[0].name, 'Opens');
  assert.deepEqual(shots, [1]);
  assert.deepEqual(films.map(({ size }) => size), [4]);
});

test('a pass without its screenshots or film, or with a link or another file in their place, is an error', async (t) => {
  useStub(t);
  for (const slug of ['no-media', 'linked', 'fake-image']) {
    const { run, shots } = await play(slug);
    assert.equal(run.status, 'error', slug);
    assert.match(run.error ?? '', /Lipsesc capturi/);
    assert.deepEqual(shots, [0], slug);
  }
});

test('a failed step fails the run and keeps the screenshot of the failure', async (t) => {
  useStub(t);
  const { run, shots, films } = await play('fails');
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'expected 1, got 2');
  assert.deepEqual(run.steps?.map(({ status }) => status), ['passed', 'failed']);
  assert.deepEqual(shots, [1, 1]);
  assert.equal(films.length, 1);
});

test('no steps and a report that was never finished fail the run', async (t) => {
  useStub(t);
  for (const slug of ['no-steps', 'unfinished']) assert.equal((await play(slug)).run.status, 'failed', slug);
});

test('a child that never starts the case, or links its report elsewhere, is an error', async (t) => {
  useStub(t);
  const { run } = await play('crashes');
  assert.equal(run.status, 'error');
  assert.match(run.error ?? '', /exited with 3 and no steps: no browser here/);
  assert.equal((await play('linked-report')).run.status, 'error');
});

test('a case that hangs is killed at its limit and ends in an error, and a stopped one is interrupted', async (t) => {
  useStub(t);
  const { run } = await play('hangs');
  assert.equal(run.status, 'error');
  assert.equal(run.error, 'timed out after 1 s');
  assert.equal(run.blocked, undefined);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  assert.equal((await play('hangs', controller.signal)).run.status, 'interrupted');
});

test('a run of another version, target or engine never starts', async (t) => {
  useStub(t);
  for (const more of [{ hash: 'b'.repeat(64) }, { target: 'other' }, { engine: undefined }, { verifyDb: false }, { model: 'm' }]) {
    const { run } = await play('passes', undefined, more);
    assert.equal(run.status, 'error');
    assert.match(run.error ?? '', /invalid sau schimbat/);
    assert.ok(!existsSync(join(home, 'runs', run.id)));
  }
});

test('the real worker refuses a pack that changed since the console loaded it, before any browser', async (t) => {
  const it = localCase('cases/local/passes.ts')!;
  const { hash } = it;
  t.after(() => { it.hash = hash; });
  it.hash = 'c'.repeat(64);
  const { run } = await play('passes');
  assert.equal(run.status, 'error');
  assert.match(run.error ?? '', /changed since the console loaded the pack/);
});

test('the page and MCP launch a case of the pack on the local target, without a model', async (t) => {
  const dir = mkdtempSync(join(home, 'state-'));
  const store = openStore(join(dir, 'history.sqlite'));
  const csrf = 'c'.repeat(64);
  const state = ConsoleState.of({
    store, dir, port: 7417, version: '0', csrf, key: randomBytes(32), roots: [join(dir, 'runs')], cases: catalog, models: ['model-1'], targets: ['T1'],
  });
  const pages = HttpRouter.toWebHandler(consoleRoutes.pipe(Layer.provideMerge(Layer.succeed(ConsoleState, state))), { disableLogger: true });
  t.after(async () => { await pages.dispose(); store.close(); });
  const send = (path: string, init: RequestInit = {}) =>
    pages.handler(new Request('http://127.0.0.1:7417' + path, { ...init, headers: { host: '127.0.0.1:7417', ...init.headers as Record<string, string> } }));
  const post = (fields: Record<string, string>) => send('/runs', {
    method: 'POST', headers: { origin: 'http://127.0.0.1:7417', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, requestId: randomUUID(), casePath: 'cases/local/passes.ts', model: 'auto', target: '', ...fields }).toString(),
  });

  const html = await (await send('/cases?zone=Local')).text();
  assert.ok(html.includes('Playwright local') && html.includes('data-group-run'));
  assert.ok((await (await send('/cases?case=cases%2Flocal%2Fpasses.ts')).text()).includes('Rulează local cu Playwright'));
  assert.equal((await post({ verifyDb: 'false' })).status, 409);
  assert.equal((await post({ casePath: 'cases/local/unknown.ts' })).status, 400);
  assert.equal((await post({})).status, 303);
  assert.equal(store.claim('T1'), undefined);
  const run = store.claim(LOCAL)!;
  assert.deepEqual([run.casePath, run.engine, run.model, run.verifyDb, run.requiredReviewModels, run.hash],
    ['cases/local/passes.ts', 'playwright', undefined, true, [], localCase('cases/local/passes.ts')?.hash]);

  const listed = automationResponse(state, new URL('http://127.0.0.1:7417/automation'));
  const { cases } = await new Response((listed.body as unknown as { body: Uint8Array<ArrayBuffer> }).body).json() as { cases: { path: string; requiredModel: string; next?: string }[] };
  const row = cases.find(({ path }) => path === run.casePath)!;
  assert.deepEqual([row.requiredModel, row.next], ['', 'playwright']);
  assert.equal(askNeeded({ asked: undefined, cases: [{ path: localRulePath(row.path), model: row.requiredModel, staged: true }] }).post, 'auto');
});
