// Runner contract offline: model selection, child env, case refusals, process cleanup, and the real Playwright Test CLI
// on a fixture spec. No browser, no model, no target.
//   pnpm exec tsx --test console/runner.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { actualModel, checkCase, checkClaudeRuns, childEnv, execute, io, leftovers, runChild, stageMarker, targets } from './runner.ts';
import { site } from './site.ts';
import { TRIAGE, GEMINI, STUDIO } from './models.ts';
import type { Run } from './store.ts';

const tempDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'console-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
// Alive and not a zombie, read straight from /proc rather than through the runner.
const running = (pid: number) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'latin1'));
  } catch {
    return false;
  }
};
const pidIn = (tmp: string) => Number(readFileSync(join(tmp, 'pid'), 'utf8'));

test('LiteLLM models keep their family on the gateway, Claude gets an endpoint that never answers, others are refused', () => {
  const env = (model: string) => childEnv(model, '/state/runs/r1', '/tmp/msqa-r1', {}, 'k', { PATH: '/bin' });
  for (const model of ['sub/gpt-5.6-luna', 'sub/gpt-6', 'sub/gpt-6.1-mini']) {
    assert.equal(env(model).MIDSCENE_MODEL_FAMILY, 'gpt-5');
    assert.match(env(model).MIDSCENE_MODEL_BASE_URL, /:4000\/v1$/);
  }
  assert.match(env('sub/glm-5.3-flash').MIDSCENE_MODEL_BASE_URL, /:4000\/v1$/);
  assert.equal(env('sub/glm-5.3-flash').MIDSCENE_MODEL_FAMILY, 'glm-v');
  // Claude, fable included, answers only through agent-run; no bridge, no fallback to another endpoint.
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'fable']) {
    assert.equal(env(model).MIDSCENE_MODEL_BASE_URL, 'http://127.0.0.1:0/v1');
    assert.equal(env(model).MIDSCENE_MODEL_FAMILY, 'glm-v');
    assert.equal(env(model).MIDSCENE_MODEL_NAME, model);
  }
  for (const model of ['gpt-4o', 'constructor', 'gemini-4-neon', 'gpt-6-astra', 'sub/free-router', 'sub/glm-5.3', ''])
    assert.throws(() => env(model), /unknown model/, model);
});

test('the child env keeps only allowed host variables, the target TARGET_* ones and the run model', () => {
  const host = {
    PATH: '/bin', HOME: '/home/FixtureU', OPENAI_API_KEY: 'leak', AWS_SECRET_ACCESS_KEY: 'leak', NODE_OPTIONS: '--inspect',
    MIDSCENE_MODEL_NAME: 'other', MIDSCENE_RUN_DIR: '/elsewhere', TARGET_BASE_URL: 'https://prod.example',
  };
  const env = childEnv('claude-haiku-5-5', '/state/runs/r1', '/tmp/msqa-r1', { TARGET_BASE_URL: 'http://127.0.0.1:4701' }, 'dummy', host);
  assert.equal(Object.values(env).includes('leak'), false);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.TARGET_BASE_URL, 'http://127.0.0.1:4701');
  assert.equal(env.MIDSCENE_MODEL_NAME, 'claude-haiku-5-5');
  assert.equal(env.MIDSCENE_RUN_DIR, '/state/runs/r1');
  assert.equal(env.TMPDIR, '/tmp/msqa-r1');
  assert.equal(env.HEADLESS, 'false');
  assert.equal(env.SLOW_MO, '300');
  assert.ok(env.WAYLAND_DISPLAY && env.XDG_RUNTIME_DIR);
  assert.equal(childEnv('sub/glm-5.3-flash', '/r', '/tmp/msqa-r', {}, 'k', { HEADLESS: 'true', SLOW_MO: '0' }).WAYLAND_DISPLAY, undefined);
  assert.throws(() => childEnv('sub/glm-5.3-flash', '/r', '/tmp/msqa-r', { NODE_OPTIONS: 'x' }, 'k', {}), /outside TARGET_/);
  assert.throws(() => childEnv('sub/glm-5.3-flash', '/r', '/tmp/msqa-r', {}, 'k', { SLOW_MO: '1;rm' }), /SLOW_MO/);
  assert.throws(() => childEnv('sub/glm-5.3-flash', '/r', '/tmp/msqa-r', {}, 'k', { HEADLESS: 'yes' }), /HEADLESS/);
  assert.throws(() => childEnv('sub/glm-5.3-flash', '/r', '', {}, 'k', {}), /TMPDIR/);
});

test('MSQA_VERIFY_DB is false only for an explicit verifyDb false, never from the host', () => {
  const verify = (host: NodeJS.ProcessEnv, verifyDb?: boolean) => childEnv('sub/glm-5.3-flash', '/r', '/tmp/msqa-r', {}, 'k', host, verifyDb).MSQA_VERIFY_DB;
  assert.equal(verify({ MSQA_VERIFY_DB: 'false' }), 'true', 'absent');
  assert.equal(verify({ MSQA_VERIFY_DB: 'false' }, true), 'true', 'explicit true');
  assert.equal(verify({ MSQA_VERIFY_DB: 'true' }, false), 'false', 'explicit false');
});

test('without a model the child env has no MIDSCENE_MODEL_* variable and no key', () => {
  const env = childEnv(undefined, '/state/runs/r1', '/tmp/msqa-r1', { TARGET_BASE_URL: 'https://t.example' }, 'secret-key', { PATH: '/bin' }, true);
  assert.deepEqual(Object.keys(env).filter((name) => name.startsWith('MIDSCENE_')), ['MIDSCENE_RUN_DIR']);
  assert.equal(Object.values(env).includes('secret-key'), false);
  assert.equal(env.MSQA_VERIFY_DB, 'true');
  assert.equal(env.TARGET_BASE_URL, 'https://t.example');
});

test('checkCase accepts the queued file and refuses symlinks, escapes, edits and .env', (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, 'cases'));
  writeFileSync(join(root, 'cases/a.yaml'), 'a');
  writeFileSync(join(root, 'outside.yaml'), 'a');
  symlinkSync(join(root, 'outside.yaml'), join(root, 'cases/link.yaml'));
  mkdirSync(join(root, 'real'));
  writeFileSync(join(root, 'real/b.yaml'), 'b');
  symlinkSync(join(root, 'real'), join(root, 'cases/dir'));

  checkCase(root, 'cases/a.yaml', sha('a'));
  assert.throws(() => checkCase(root, 'cases/a.yaml', sha('edited')), /changed since it was queued/);
  assert.throws(() => checkCase(root, 'cases/a.yaml', undefined), /without a hash/);
  assert.throws(() => checkCase(root, 'cases/link.yaml', sha('a')), /not a regular file/);
  assert.throws(() => checkCase(root, 'cases/dir/b.yaml', sha('b')), /not a regular file/);
  assert.throws(() => checkCase(root, 'cases/missing.yaml', sha('a')), /not a regular file/);
  assert.throws(() => checkCase(root, 'cases/../outside.yaml', sha('a')), /bad case path/);
  assert.throws(() => checkCase(root, `${root}/cases/a.yaml`, sha('a')), /bad case path/);
  assert.throws(() => checkCase(root, 'cases/a.json', sha('a')), /bad case path/);
  writeFileSync(join(root, '.env'), 'MIDSCENE_MODEL_NAME=x');
  assert.throws(() => checkCase(root, 'cases/a.yaml', sha('a')), /\.env exists/);
});

test('execute refuses before preparing a target and records an error run', async (t) => {
  const dir = tempDir(t);
  const run: Run = {
    id: 'r1', casePath: 'cases/01-org-and-contact.yaml', title: 'r1', status: 'running', queuedAt: '2026-12-16T10:00:00.000Z',
    startedAt: '2026-12-16T10:01:00.000Z', target: 't1', model: 'sub/glm-5.3-flash', hash: 'not-the-hash', batchId: 'b1',
  };
  const edited = await execute(run, dir, new AbortController().signal);
  assert.equal(edited.status, 'error');
  assert.match(edited.error ?? '', /changed since it was queued/);
  assert.equal(edited.blocked, undefined);
  assert.equal(edited.target, 't1');
  assert.equal(edited.batchId, 'b1');
  assert.ok(Date.parse(edited.endedAt ?? '') >= Date.parse(run.startedAt ?? ''));
  const unknown = await execute({ ...run, model: 'sub/fallback' }, dir, new AbortController().signal);
  assert.match(unknown.error ?? '', /unknown model/);
  assert.equal((await execute({ ...run, verifyDb: false }, dir, new AbortController().signal)).verifyDb, false);
  assert.deepEqual(readdirSync(dir), []);
});

test('execute refuses Claude on a browser case and anything but Haiku on an eval before any work', async (t) => {
  const dir = tempDir(t);
  const e2e = 'cases/e2e/contact-then-organization.yaml';
  const evalCase = `cases/eval/${readdirSync(new URL('../packs/demo/cases/eval', import.meta.url)).find((name) => name.endsWith('.yaml'))}`;
  const run: Run = { id: 'r1', casePath: 'cases/01-org-and-contact.yaml', title: 'r1', status: 'running', queuedAt: '2026-12-16T10:00:00.000Z', target: 't1', hash: 'not-the-hash' };
  const error = async (casePath: string, model?: string) => (await execute({ ...run, casePath, model }, dir, new AbortController().signal)).error ?? '';
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'fable']) assert.match(await error(run.casePath, model), /may not run cases\/01-org-and-contact/);
  for (const model of ['claude-sonnet-5-5', 'fable', 'sub/glm-5.3-flash']) assert.match(await error(evalCase, model), /may not run cases\/eval\//);
  for (const [casePath, model] of [[e2e, 'gpt-6-astra'], [e2e, 'gemini-4-neon'], [e2e, undefined], [run.casePath, 'gpt-4o']])
    assert.match(await error(casePath as string, model), /unknown model/);
  assert.deepEqual(readdirSync(dir), []);
  // Allowed pairs get past the model gate and stop at the case check.
  for (const [casePath, model] of [[e2e, 'claude-sonnet-5-5'], [e2e, 'fable'], [e2e, 'sub/glm-5.3-flash'], [evalCase, 'claude-haiku-5-5'], [run.casePath, 'sub/gpt-5.6-luna']])
    assert.match(await error(casePath, model), /changed since it was queued/);
});

test('execute lets claude-opus-5-5 run a native case at stage large only, and no other Claude model', async (t) => {
  const dir = tempDir(t);
  const run: Run = {
    id: 'r1', casePath: 'cases/01-org-and-contact.yaml', title: 'r1', status: 'running', queuedAt: '2026-12-18T10:00:00.000Z',
    target: 't1', hash: 'not-the-hash', model: 'claude-opus-5-5', stage: 'large',
  };
  const error = async (change: Partial<Run>) => (await execute({ ...run, ...change }, dir, new AbortController().signal)).error ?? '';
  // Past the model gate, it stops at the case check.
  assert.match(await error({}), /changed since it was queued/);
  const refused: Partial<Run>[] = [
    { stage: 'small' }, { stage: undefined }, { model: 'claude-haiku-5-5' }, { model: 'claude-sonnet-5-5' }, { model: 'fable' },
    { casePath: 'cases/nested/01-org-and-contact.yaml' }, { casePath: 'cases/01-org-and-contact.json' },
  ];
  for (const change of refused) assert.match(await error(change), /may not run/, JSON.stringify(change));
  assert.deepEqual(readdirSync(dir), []);
});

test('stageMarker turns a refused stage proof into a fixed marker and a code, never the error text', () => {
  const RUN = '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f';
  const cases: [string, string][] = [
    // checkExecution on a LiteLLM route, as the deterministic Astra runs reached it, or on Opus through agent-run.
    ['checkExecution: the model refused the run: SECRET step 4 took no time, model invalid_value', 'model-refused'],
    ['checkExecution: no pass, the verdict is invalid: reason invalid_type', 'invalid-reply'],
    ['checkExecution verdict is not JSON', 'invalid-reply'],
    ['checkExecution: the LiteLLM reply is invalid: id invalid_format', 'invalid-reply'],
    ['the haiku content under a JSON response_format is not JSON', 'invalid-reply'],
    ['the haiku reply has neither content nor tool_calls', 'invalid-reply'],
    ['the haiku reply calls pass, not a tool of the request', 'invalid-reply'],
    ['checkExecution: LiteLLM answered HTTP 502', 'litellm-failed'],
    ['checkExecution: the LiteLLM request failed (TypeError)', 'litellm-failed'],
    ['checkExecution: MIDSCENE_MODEL_API_KEY is not set', 'litellm-failed'],
    ['checkExecution: LiteLLM answered for another model', 'wrong-model'],
    ['checkExecution: claude-opus-5-5 is not a LiteLLM route', 'wrong-model'],
    ['checkExecution: fable is neither claude-opus-5-5 nor a LiteLLM route', 'wrong-model'],
    [`agent-run attach ${RUN} output is invalid: model invalid_value`, 'wrong-model'],
    ['agent-run --wait-alive output is invalid: runner invalid_value', 'wrong-model'],
    ['the Midscene calls were not all on claude-opus-5-5', 'wrong-model'],
    ['haiku.jsonl names another model than claude-opus-5-5', 'wrong-model'],
    ['agent-run midscene-haiku failed (1)', 'agent-run-failed'],
    [`agent-run attach ${RUN} output is not JSON`, 'agent-run-failed'],
    [`checkExecution run ${RUN} ended failed without a reply`, 'agent-run-failed'],
    ['checkExecution gave no answer within 210 s', 'no-answer'],
    ['haiku.jsonl missing', 'missing-proof'],
    ['haiku.jsonl has a line that proves no run', 'missing-proof'],
    ['haiku.jsonl has 1 agent-run runs of claude-opus-5-5 for 3 calls', 'missing-proof'],
    ['checkExecution: 3 observed steps for 4 planned', 'step-mismatch'],
    ['checkExecution: step 2 is not the planned app.signIn', 'step-mismatch'],
    ['checkExecution: step 2 did not pass', 'step-mismatch'],
    ['no Midscene model call and cases/a.yaml has no deterministic plan', 'no-plan'],
    ['no summary', 'no-summary'],
    ['the summary is not a pass of cases/a.yaml', 'no-summary'],
    ['cases/a.yaml changed since it was queued', 'case-changed'],
    ["EEXIST: file already exists, open '/state/runs/r1/stage-proof.json'", 'error'],
  ];
  for (const [text, code] of cases) assert.equal(stageMarker(new Error(text)), `MSQA_STAGE_REFUSED ${code}`, text);
  assert.equal(stageMarker('SECRET'), 'MSQA_STAGE_REFUSED error');
});

test('checkClaudeRuns wants its own agent-run run of exactly the model for each call in haiku.jsonl and refuses any other line', (t) => {
  const runDir = tempDir(t);
  const file = join(runDir, 'haiku.jsonl');
  const OPUS = 'claude-opus-5-5';
  const [A, B] = ['0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', '1c7f9d4e-6e3b-4a2c-8d8f-2b3c4d5e6f70'];
  const claude = (run_id: string, model = OPUS) => JSON.stringify({ run_id, model, runner: 'claude' });

  assert.throws(() => checkClaudeRuns(runDir, OPUS, 0), /haiku\.jsonl missing/);
  writeFileSync(file, `${claude(A)}\n`);
  // No Midscene call: the execution check is still one run.
  checkClaudeRuns(runDir, OPUS, 0);
  checkClaudeRuns(runDir, OPUS, 1);
  assert.throws(() => checkClaudeRuns(runDir, OPUS, 2), /has 1 agent-run runs of claude-opus-5-5 for 2 calls/);
  // The same run logged twice is one run.
  writeFileSync(file, `${claude(A)}\n${claude(A)}\n`);
  assert.throws(() => checkClaudeRuns(runDir, OPUS, 2), /has 1 agent-run runs/);
  writeFileSync(file, `${claude(A)}\n${claude(B)}\n`);
  checkClaudeRuns(runDir, OPUS, 2);
  // Any line of another model or an unprovable line beside a good one refuses the run.
  const lite = JSON.stringify({ run_id: 'chatcmpl-9f2a7c', model: 'sub/gpt-6-astra', runner: 'litellm' });
  for (const extra of [claude(B, 'claude-haiku-5-5'), claude(B, 'fable'), lite]) {
    writeFileSync(file, `${claude(A)}\n${extra}\n`);
    assert.throws(() => checkClaudeRuns(runDir, OPUS, 1), /names another model than claude-opus-5-5/, extra);
  }
  for (const extra of ['not json', claude('run-1'), claude(B, 'sub/gpt-6-astra'), JSON.stringify({ run_id: B, model: OPUS, runner: 'codex' })]) {
    writeFileSync(file, `${claude(A)}\n${extra}\n`);
    assert.throws(() => checkClaudeRuns(runDir, OPUS, 1), /a line that proves no run/, extra);
  }
  // A symlink is not the run's own log.
  rmSync(file);
  writeFileSync(join(runDir, 'elsewhere.jsonl'), `${claude(A)}\n`);
  symlinkSync(join(runDir, 'elsewhere.jsonl'), file);
  assert.throws(() => checkClaudeRuns(runDir, OPUS, 1), /haiku\.jsonl missing/);
});

// A child as child.ts would leave a staged native run: a passing summary, the checks' log, then either stage-proof.json and
// exit 0 or `stderr` and exit 1. It records the model env it got in runDir/observed.json.
const stageChild = (stderr: string, proof?: Record<string, unknown>) => `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const runDir = process.env.MIDSCENE_RUN_DIR;
const out = join(runDir, 'test-results', 'case');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'steps.json'), JSON.stringify({ steps: [{ phase: 'steps', node: 'browser.open', status: 'success', durationMs: 1 }] }));
const at = new Date().toISOString();
writeFileSync(join(out, 'summary.json'), JSON.stringify({
  schemaVersion: 3, runId: 'stage-fixture', status: 'success', startedAt: at, endedAt: at, durationMs: 1,
  projects: [{ documents: [], cases: [{ name: 'fixture', sourcePath: process.argv[3], attempts: [{ status: 'passed', resultFile: 'steps.json' }] }] }],
}));
writeFileSync(join(runDir, 'haiku.jsonl'), JSON.stringify({ run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', model: 'claude-opus-5-5', runner: 'claude' }) + '\\n');
const env = process.env;
writeFileSync(join(runDir, 'observed.json'), JSON.stringify({ model: env.MIDSCENE_MODEL_NAME, baseUrl: env.MIDSCENE_MODEL_BASE_URL, key: env.MIDSCENE_MODEL_API_KEY, stage: env.MSQA_STAGE }));
${proof ? `writeFileSync(join(runDir, 'stage-proof.json'), ${JSON.stringify(JSON.stringify(proof))});` : `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1;`}
`;

test('the console records a double rejection as a failure even after a successful deterministic summary', async t => {
  const dir = tempDir(t);
  const original = io.child;
  targets.push(site.testUrl);
  t.after(() => { io.child = original; targets.pop(); });
  const casePath = 'cases/26-settings-fields-inspect.yaml';
  const hash = sha(readFileSync(new URL(`../packs/demo/${casePath}`, import.meta.url), 'utf8'));
  const decision = { id: 'gen-123', score: 0.1, mode: 'record', model: GEMINI, provider: STUDIO,
    opusTrace: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', opusAccepted: false };
  io.child = join(dir, 'reject.mjs');
  writeFileSync(io.child, stageChild('', { model: TRIAGE, hash, kind: 'triage', decision }) +
    "writeFileSync(join(runDir, 'triage-text-only'), '');");
  const run = await execute({ id: 'reject', casePath, title: 'test', status: 'running', queuedAt: new Date().toISOString(),
    target: site.testUrl, hash, model: TRIAGE, stage: 'large' }, dir, new AbortController().signal);
  assert.equal(run.status, 'failed', run.error);
  assert.deepEqual(run.decision, decision);
  assert.equal(run.actualModel, TRIAGE);
});

test('a staged Opus run gets the dummy key and an endpoint that never answers, and a missing proof names only the child marker', async (t) => {
  const dir = tempDir(t);
  const signal = new AbortController().signal;
  targets.push(site.testUrl);
  t.after(() => targets.pop());
  const saved = io.child;
  t.after(() => (io.child = saved));
  const casePath = 'cases/01-org-and-contact.yaml';
  const hash = sha(readFileSync(new URL(`../packs/demo/${casePath}`, import.meta.url), 'utf8'));
  const run = (id: string): Run => ({
    id, casePath, title: id, status: 'running', queuedAt: '2026-12-18T10:00:00.000Z', target: site.testUrl, hash, model: 'claude-opus-5-5', stage: 'large',
  });
  const child = (id: string, text: string) => {
    io.child = join(dir, `${id}.mjs`);
    writeFileSync(io.child, text);
  };

  child('s1', stageChild('', { model: 'claude-opus-5-5', hash, kind: 'execution' }));
  const passed = await execute(run('s1'), dir, signal);
  assert.equal(passed.error, undefined);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.actualModel, 'claude-opus-5-5');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'runs', 's1', 'observed.json'), 'utf8')), {
    model: 'claude-opus-5-5', baseUrl: 'http://127.0.0.1:0/v1', key: 'dummy', stage: 'large',
  });

  // The deterministic Astra runs: log present, proof missing; now the error says why, with nothing of the raw stderr.
  const cases: [string, string, string][] = [
    ['s2', 'checkExecution: the model refused the run: SECRET\nMSQA_STAGE_REFUSED model-refused\n', 'child.ts: the model refused the run'],
    ['s3', 'MSQA_STAGE_REFUSED agent-run-failed\nMSQA_STAGE_REFUSED missing-proof\n', 'child.ts: haiku.jsonl lacks an agent-run run of the model for each call'],
    ['s4', 'SECRET raw stack\n', 'child exited with 1 and gave no stage reason'],
    ['s5', 'MSQA_STAGE_REFUSED secret-code\n', 'child exited with 1 and gave no stage reason'],
  ];
  for (const [id, stderr, reason] of cases) {
    child(id, stageChild(stderr));
    const failed = await execute(run(id), dir, signal);
    assert.equal(failed.status, 'error', id);
    assert.equal(failed.error, `stage large unproven: stage-proof.json missing; ${reason}`, id);
    assert.equal(failed.actualModel, undefined);
  }
});

test('execute gives each run its own short 0700 TMPDIR under /tmp and removes it when the run fails before spawn', async (t) => {
  // Under this runDir, Chromium's SingletonSocket would pass the 108-byte socket path limit.
  const dir = join(tempDir(t), 'state-'.repeat(20));
  const created: { path: string; mode: number }[] = [];
  const original = fs.mkdtempSync;
  const spy = mock.method(fs, 'mkdtempSync', (prefix: string) => {
    const path = original(prefix);
    created.push({ path, mode: statSync(path).mode & 0o777 });
    return path;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  const casePath = 'cases/01-org-and-contact.yaml';
  const run: Run = {
    id: 'r1', casePath, title: 'r1', status: 'running', queuedAt: '2026-12-16T10:00:00.000Z', target: 'nowhere',
    model: 'sub/glm-5.3-flash', hash: sha(readFileSync(new URL(`../packs/demo/${casePath}`, import.meta.url), 'utf8')),
  };
  for (const id of ['r1', 'r2']) {
    const failed = await execute({ ...run, id }, dir, new AbortController().signal);
    assert.match(failed.error ?? '', /not an enabled probe target/);
    assert.equal(failed.blocked, undefined);
  }
  assert.equal(created.length, 2);
  assert.notEqual(created[0]?.path, created[1]?.path);
  for (const { path, mode } of created) {
    assert.match(path, /^\/tmp\/msqa-\w{6}$/);
    assert.equal(mode, 0o700);
    assert.equal(existsSync(path), false);
  }
  const runDir = join(dir, 'runs', 'r1');
  assert.ok(`${runDir}/tmp/.org.chromium.Chromium.XXXXXX/SingletonSocket`.length > 108);
  assert.deepEqual(readdirSync(runDir), []);
  const env = childEnv('claude-haiku-5-5', runDir, created[0]?.path ?? '', {}, 'dummy', {});
  assert.equal(env.MIDSCENE_RUN_DIR, runDir);
  assert.ok(`${env.TMPDIR}/.org.chromium.Chromium.XXXXXX/SingletonSocket`.length < 108);
});

const PLAYWRIGHT_CASE = 'cases/01-org-and-contact.yaml';
const playwrightRun = (id: string, hash: string): Run => ({
  id, casePath: PLAYWRIGHT_CASE, title: id, status: 'running', queuedAt: '2026-12-18T10:00:00.000Z', target: site.testUrl, hash,
  verifyDb: true, engine: 'playwright',
});

test('execute refuses a playwright run with a model, without verifyDb true, off app-test or refused by the plan, before any work', async (t) => {
  const dir = tempDir(t);
  const signal = new AbortController().signal;
  const plan = t.mock.method(io, 'playwrightPlan', () => ({ title: 'fixture', steps: [] }));
  const run = playwrightRun('pw0', 'not-the-hash');
  for (const change of [{ model: 'sub/glm-5.3-flash' }, { model: 'claude-haiku-5-5' }, { verifyDb: undefined }, { verifyDb: false }, { target: 'qa-1' }]) {
    const refused = await execute({ ...run, ...change }, dir, signal);
    assert.equal(refused.status, 'error');
    assert.match(refused.error ?? '', /playwright runs need no model, verifyDb true and target/, JSON.stringify(change));
  }
  // Past the gate, the case check still comes before the plan.
  assert.match((await execute(run, dir, signal)).error ?? '', /changed since it was queued/);
  assert.equal(plan.mock.callCount(), 0);
  plan.mock.mockImplementation(() => undefined);
  const source = readFileSync(new URL(`../packs/demo/${PLAYWRIGHT_CASE}`, import.meta.url), 'utf8');
  const refused = await execute(playwrightRun('pw0', sha(source)), dir, signal);
  assert.equal(refused.engine, 'playwright');
  assert.match(refused.error ?? '', /cases\/01-org-and-contact\.yaml has no playwright plan/);
  assert.deepEqual(plan.mock.calls[0]?.arguments, [PLAYWRIGHT_CASE, source]);
  assert.deepEqual(readdirSync(dir), []);
});

// A spec as the real runtime would leave it: summary v3 and steps.json in MIDSCENE_RUN_DIR/test-results/playwright, plus
// what the test saw in runDir/observed.json. Imports go through absolute file URLs, a TS module of this repo included,
// as playwrightSpec(path, hash, true) writes them.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixtureSpec = (steps: unknown[], after = '') => `
import { test } from ${JSON.stringify(import.meta.resolve('playwright/test'))};
import { redact } from ${JSON.stringify(new URL('./result.ts', import.meta.url).href)};
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
test('fixture', () => {
  const runDir = process.env.MIDSCENE_RUN_DIR;
  const out = join(runDir, 'test-results', 'playwright');
  const spec = fileURLToPath(import.meta.url);
  writeFileSync(join(runDir, 'observed.json'), JSON.stringify({
    cwd: process.cwd(), midscene: Object.keys(process.env).filter((name) => name.startsWith('MIDSCENE_')), verifyDb: process.env.MSQA_VERIFY_DB,
    specMode: statSync(spec).mode & 0o777, specDir: readdirSync(dirname(spec)), redact: redact('ok'),
  }));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'steps.json'), JSON.stringify({ steps: ${JSON.stringify(steps)} }));
  const at = new Date().toISOString();
  writeFileSync(join(out, 'summary.json'), JSON.stringify({
    schemaVersion: 3, runId: 'pw-fixture', status: 'success', startedAt: at, endedAt: at, durationMs: 1,
    projects: [{ documents: [], cases: [{ name: 'fixture', sourcePath: '${PLAYWRIGHT_CASE}', attempts: [{ status: 'passed', resultFile: 'steps.json' }] }] }],
  }));
  ${after}
});
`;

test('a playwright run starts the real Playwright Test CLI on its private spec and passes only with exit 0 and passed steps', async (t) => {
  const dir = tempDir(t);
  const signal = new AbortController().signal;
  // The existing app-test needs no container: prepare returns its env and release does nothing.
  targets.push(site.testUrl);
  t.after(() => targets.pop());
  const source = readFileSync(new URL(`../packs/demo/${PLAYWRIGHT_CASE}`, import.meta.url), 'utf8');
  const plan = t.mock.method(io, 'playwrightPlan', () => ({ title: 'fixture', steps: [] }));
  const open ={ phase: 'steps', node: 'browser.open', status: 'success', durationMs: 1 };
  const spec = t.mock.method(io, 'playwrightSpec', () => fixtureSpec([open]));

  const passed = await execute(playwrightRun('pw1', sha(source)), dir, signal);
  assert.equal(passed.error, undefined);
  assert.equal(passed.status, 'passed');
  assert.deepEqual(passed.steps, [{ name: 'browser.open', status: 'passed', durationMs: 1 }]);
  assert.equal(passed.engine, 'playwright');
  assert.equal(passed.verifyDb, true);
  assert.equal(passed.model, undefined);
  assert.equal(passed.actualModel, undefined);
  // No HTML report and that is no warning.
  assert.equal(passed.warnings, undefined);
  assert.deepEqual(plan.mock.calls[0]?.arguments, [PLAYWRIGHT_CASE, source]);
  assert.deepEqual(spec.mock.calls[0]?.arguments, [PLAYWRIGHT_CASE, sha(source), true]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'runs', 'pw1', 'observed.json'), 'utf8')), {
    cwd: resolve(ROOT), midscene: ['MIDSCENE_RUN_DIR'], verifyDb: 'true', specMode: 0o600, specDir: ['case.spec.mts'], redact: 'ok',
  });

  // A summary that says success is not enough.
  const cases: [string, string, RegExp][] = [
    ['pw2', fixtureSpec([open], "throw new Error('after the summary');"), /playwright exited with 1 after a passing summary/],
    ['pw3', fixtureSpec([]), /playwright summary has no steps/],
    ['pw4', fixtureSpec([open, { phase: 'steps', node: 'app.dbRowExists', status: 'success', output: { data: { skipped: true } } }]), /playwright step app\.dbRowExists is skipped/],
  ];
  for (const [id, text, error] of cases) {
    spec.mock.mockImplementation(() => text);
    const failed = await execute(playwrightRun(id, sha(source)), dir, signal);
    assert.equal(failed.status, 'error', id);
    assert.match(failed.error ?? '', error);
    assert.equal(failed.actualModel, undefined);
  }
});

test('a ported case without a summary model takes it from a Claude Code run or a LiteLLM completion in runDir/haiku.jsonl', (t) => {
  const runDir = tempDir(t);
  const file = join(runDir, 'haiku.jsonl');
  const line = (fields: Record<string, unknown>) =>
    JSON.stringify({ runner: 'claude', run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', model: 'claude-haiku-5-5', state: 'done', ...fields });
  const lite = (fields: Record<string, unknown>) => JSON.stringify({ runner: 'litellm', run_id: 'chatcmpl-9f2a7c', model: 'sub/glm-5.3-flash', ...fields });

  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir), undefined);
  // Lines that prove nothing: not JSON, another runner, a bad or missing id, a model its runner does not serve.
  writeFileSync(file, [
    'not json', line({ runner: 'codex' }), line({ run_id: 'run-1' }), line({ run_id: undefined }), line({ model: 'gpt-6-astra' }),
    line({ model: 'sub/glm-5.3-flash' }), lite({ run_id: '' }), lite({ run_id: 'chatcmpl 1' }), lite({ run_id: undefined }),
    lite({ model: 'claude-haiku-5-5' }), lite({ model: 'sub/free-router' }), '', '',
  ].join('\n'));
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir), undefined);
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir, 'claude-haiku-5-5'), undefined);
  writeFileSync(file, `not json\n${line({})}\n`);
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir), 'claude-haiku-5-5');
  assert.equal(actualModel('cases/eval/catalogue/one.yaml', undefined, runDir, 'claude-haiku-5-5'), 'claude-haiku-5-5');
  writeFileSync(file, `${line({ model: 'fable' })}\n${line({ model: 'fable' })}\n`);
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir, 'fable'), 'fable');
  writeFileSync(file, `${lite({})}\n${lite({ run_id: 'gen-1734-xY.z:1' })}\n`);
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir, 'sub/glm-5.3-flash'), 'sub/glm-5.3-flash');
  // Other cases, or a summary that names its model, keep the summary's value.
  assert.equal(actualModel('cases/e2e/smoke.yaml', 'glm-v', runDir), 'glm-v');
  assert.equal(actualModel('cases/01-org-and-contact.yaml', undefined, runDir), undefined);
  assert.equal(actualModel('cases/01-org-and-contact.yaml', 'glm-v', runDir), 'glm-v');
  // A symlink is not the run's own log.
  rmSync(file);
  writeFileSync(join(runDir, 'elsewhere.jsonl'), `${line({})}\n`);
  symlinkSync(join(runDir, 'elsewhere.jsonl'), file);
  assert.equal(actualModel('cases/e2e/smoke.yaml', undefined, runDir), undefined);
});

test('a model other than the requested one, named by the summary or proved by the log, never passes', (t) => {
  const runDir = tempDir(t);
  const file = join(runDir, 'haiku.jsonl');
  const claude = (model: string) => JSON.stringify({ runner: 'claude', run_id: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', model });
  const lite = (model: string) => JSON.stringify({ runner: 'litellm', run_id: 'chatcmpl-9f2a7c', model });
  const e2e = 'cases/e2e/smoke.yaml';

  assert.throws(() => actualModel('cases/01-org-and-contact.yaml', 'sub/gpt-5.6-luna', runDir, 'sub/glm-5.3-flash'), /used sub\/gpt-5\.6-luna, not the requested sub\/glm-5\.3-flash/);
  assert.equal(actualModel('cases/01-org-and-contact.yaml', 'sub/glm-5.3-flash', runDir, 'sub/glm-5.3-flash'), 'sub/glm-5.3-flash');
  writeFileSync(file, `${claude('claude-sonnet-5-5')}\n`);
  assert.equal(actualModel(e2e, undefined, runDir), 'claude-sonnet-5-5');
  assert.throws(() => actualModel(e2e, undefined, runDir, 'claude-haiku-5-5'), /used claude-sonnet-5-5/);
  assert.throws(() => actualModel('cases/eval/catalogue/one.yaml', undefined, runDir, 'claude-haiku-5-5'), /used claude-sonnet-5-5/);
  // The summary's model wins over the log, and a mismatch there fails even when the log agrees with the request.
  assert.throws(() => actualModel(e2e, 'claude-haiku-5-5', runDir, 'claude-sonnet-5-5'), /used claude-haiku-5-5/);
  // One requested run beside another model's fails, in either order.
  writeFileSync(file, `${lite('sub/glm-5.3-flash')}\n${claude('claude-haiku-5-5')}\n`);
  assert.throws(() => actualModel(e2e, undefined, runDir, 'sub/glm-5.3-flash'), /used claude-haiku-5-5/);
  assert.throws(() => actualModel(e2e, undefined, runDir, 'claude-haiku-5-5'), /used sub\/glm-5\.3-flash/);
});

test('runChild kills a child and its detached descendant on timeout', async (t) => {
  const tmp = tempDir(t);
  const outcome = await runChild(['sh', '-c', 'setsid sleep 300 & echo $! > "$TMPDIR/pid"; exec sleep 300'], {
    cwd: tmp, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp }, signal: new AbortController().signal, timeoutMs: 300, graceMs: 300,
  });
  assert.equal(outcome.stopped, 'timeout');
  assert.equal(outcome.clean, true);
  assert.equal(running(pidIn(tmp)), false);
});

test('runChild escalates to SIGKILL when the child ignores SIGTERM on abort', async (t) => {
  const tmp = tempDir(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const outcome = await runChild(['sh', '-c', 'trap "" TERM; echo $$ > "$TMPDIR/pid"; sleep 300; sleep 300'], {
    cwd: tmp, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp }, signal: controller.signal, timeoutMs: 60_000, graceMs: 300,
  });
  assert.equal(outcome.stopped, 'aborted');
  assert.equal(outcome.clean, true);
  assert.equal(running(pidIn(tmp)), false);
});

test('runChild kills what a child left running after a normal exit', async (t) => {
  const tmp = tempDir(t);
  const outcome = await runChild(['sh', '-c', 'setsid sleep 300 & echo $! > "$TMPDIR/pid"; echo boom >&2; exit 3'], {
    cwd: tmp, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp }, signal: new AbortController().signal, timeoutMs: 60_000,
  });
  assert.equal(outcome.code, 3);
  assert.equal(outcome.stopped, undefined);
  assert.equal(outcome.clean, true);
  assert.match(outcome.stderr, /boom/);
  assert.equal(running(pidIn(tmp)), false);
  assert.deepEqual(leftovers(-1, tmp), []);
});
