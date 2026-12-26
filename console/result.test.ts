// Offline, read-only: synthetic Midscene runs in a temp dir, plus the historic runs in midscene_run when present.
//   pnpm exec tsx --test console/result.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalNode, readResult, redact, scanResults, skippedDb as isDbSkipped } from './result.ts';
import { timeline } from './steps.ts';

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'midscene-result-')));
after(() => rmSync(temp, { recursive: true, force: true }));

const commit = '0123456789abcdef0123456789abcdef01234567';
type FakeAttempt = { status: string; reason: string; steps: unknown[] };
type FakeCase = { name: string; sourcePath?: string; attempts: FakeAttempt[] };
type FakeOptions = { status?: 'success' | 'failed'; cases?: FakeCase[]; report?: string; writeReport?: boolean; collectionErrors?: unknown[] };

function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

const passedCase: FakeCase = {
  name: 'Case A',
  attempts: [{
    status: 'success',
    reason: 'passed',
    steps: [
      { phase: 'steps', node: 'gotoUrl', status: 'success', durationMs: 20, input: { url: 'https://app-test.example/settings#token=abc' } },
      { phase: 'steps', node: 'assert', status: 'success', durationMs: 30 },
    ],
  }],
};

// One run the way midscene-test writes it: summary.json v3, a file per attempt, a document file, the HTML report.
function fakeRun(root: string, runId: string, options: FakeOptions = {}): string {
  const dir = join(root, 'test-results', runId);
  const cases = options.cases ?? [passedCase];
  const status = options.status ?? 'success';
  write(join(dir, 'project-0/document.json'), {
    status: 'success',
    beforeAll: [{ phase: 'beforeAll', node: 'app.pairLogin', status: 'success', durationMs: 10, output: { data: { commit, account: 'a' } } }],
    afterAll: [],
  });
  cases.forEach((fake, i) => fake.attempts.forEach((attempt, j) =>
    write(join(dir, `project-0/cases/c${i}/a${j}.json`), { status: attempt.status, steps: attempt.steps })));
  if (options.writeReport !== false) write(join(root, `report/midscene-e2e-${runId}.html`), '<html></html>');
  write(join(dir, 'summary.json'), {
    schemaVersion: 3,
    runId,
    status,
    exitCode: status === 'success' ? 0 : 1,
    startedAt: '2026-12-16T19:00:00.000+02:00',
    endedAt: '2026-12-16T17:00:05.000Z',
    durationMs: 5000,
    report: options.report ?? `../../report/midscene-e2e-${runId}.html`,
    factsRoot: '.',
    metrics: { models: [{ modelName: 'sub/glm-5.3-flash', callCount: 2 }] },
    projects: [{
      name: 'web',
      status,
      documents: cases.length ? [{ sourcePath: 'cases/01-a.yaml', status: 'success', resultFile: 'project-0/document.json' }] : [],
      cases: cases.map((fake, i) => ({
        caseId: `c${i}`,
        name: fake.name,
        sourcePath: fake.sourcePath ?? 'cases/01-a.yaml',
        status: fake.attempts.at(-1)?.status,
        attempts: fake.attempts.map((attempt, j) => ({
          attemptIndex: j,
          status: attempt.status,
          resultFile: `project-0/cases/c${i}/a${j}.json`,
          retryDecision: { scope: 'case', retryCount: j, decision: attempt.reason === 'attempt-failed' ? 'retry' : 'stop', reason: attempt.reason },
        })),
      })),
      collectionErrors: options.collectionErrors ?? [],
    }],
  });
  return join(dir, 'summary.json');
}

test('maps a passed run: UTC dates, model, commit, target origin, absolute report, steps', () => {
  const root = join(temp, 'passed');
  const run = readResult(fakeRun(root, 'r1'), root);
  assert.deepEqual(run, {
    id: 'r1',
    midsceneId: 'r1',
    casePath: 'cases/01-a.yaml',
    title: 'Case A',
    status: 'passed',
    queuedAt: '2026-12-16T17:00:00.000Z',
    startedAt: '2026-12-16T17:00:00.000Z',
    endedAt: '2026-12-16T17:00:05.000Z',
    durationMs: 5000,
    model: 'sub/glm-5.3-flash',
    target: 'https://app-test.example',
    commit,
    report: join(root, 'report/midscene-e2e-r1.html'),
    retries: 0,
    steps: [
      { name: 'beforeAll app.pairLogin', status: 'passed', durationMs: 10 },
      { name: 'gotoUrl', status: 'passed', durationMs: 20 },
      { name: 'assert', status: 'passed', durationMs: 30 },
    ],
  });
});

test('aggregates several cases in one file: a failed case fails the run, retries count, error comes from the step', () => {
  const root = join(temp, 'multi');
  const failing = { phase: 'steps', node: 'assert', status: 'failed', durationMs: 40, error: { name: 'NodeExecutionError', message: 'Assertion failed: no row\nurl#token=secret123' } };
  const run = readResult(fakeRun(root, 'r2', {
    status: 'failed',
    cases: [passedCase, {
      name: 'Case B',
      attempts: [
        { status: 'failed', reason: 'attempt-failed', steps: [failing] },
        { status: 'failed', reason: 'budget-exhausted', steps: [failing] },
      ],
    }],
  }), root);
  assert.equal(run.status, 'failed');
  assert.equal(run.title, 'Case A; Case B');
  assert.equal(run.retries, 1);
  assert.equal(run.error, 'Assertion failed: no row\nurl#token=[redacted]');
  assert.deepEqual(run.steps?.at(-1), { name: 'Case B: assert', status: 'failed', durationMs: 40, error: run.error });
  assert.equal(run.steps?.filter((step) => step.name === 'Case B: assert').length, 1, 'only the last attempt counts');
});

test('a missing report HTML is a warning, never a failure', () => {
  const root = join(temp, 'no-report');
  const run = readResult(fakeRun(root, 'r3', { writeReport: false }), root);
  assert.equal(run.status, 'passed');
  assert.equal(run.report, undefined);
  assert.match(run.warnings?.join('\n') ?? '', /report missing/);
});

test('interrupted and infrastructure failures keep their own status', () => {
  const root = join(temp, 'statuses');
  const one = (reason: string): FakeCase[] => [{ name: 'C', attempts: [{ status: 'failed', reason, steps: [] }] }];
  assert.equal(readResult(fakeRun(root, 'i1', { status: 'failed', cases: one('interrupted') }), root).status, 'interrupted');
  assert.equal(readResult(fakeRun(root, 'i2', { status: 'failed', cases: one('infrastructure-error') }), root).status, 'error');
  const collection = readResult(fakeRun(root, 'i3', {
    status: 'failed',
    cases: [],
    collectionErrors: [{ sourcePath: 'cases/02-bad.yaml', error: { message: 'YAML: bad indent' } }],
  }), root);
  assert.equal(collection.status, 'error');
  assert.equal(collection.casePath, 'cases/02-bad.yaml');
  assert.equal(collection.error, 'YAML: bad indent');
});

// The shape midscene-test writes when project setup fails: the case is not-run, with no attempts and no document.
function setupFailedRun(root: string, runId: string, project: Record<string, unknown>, notRunCase: Record<string, unknown>): string {
  const dir = join(root, 'test-results', runId);
  write(join(root, `report/midscene-e2e-${runId}.html`), '<html></html>');
  write(join(dir, 'summary.json'), {
    schemaVersion: 3,
    runId,
    status: 'failed',
    startedAt: '2026-12-16T18:49:06.009Z',
    endedAt: '2026-12-16T18:49:06.814Z',
    durationMs: 805,
    report: `../../report/midscene-e2e-${runId}.html`,
    factsRoot: '.',
    metrics: { modelCallCount: 0 },
    projects: [{
      name: 'web',
      status: 'failed',
      ...project,
      cases: [{ caseId: 'c0', sourcePath: 'cases/02-b.yaml', name: 'Case B', ...notRunCase }],
      documents: [],
      collectionErrors: [],
    }],
  });
  return join(dir, 'summary.json');
}

test('a project setup failure imports as error with the setup message, without launch args', () => {
  const root = join(temp, 'setup-failed');
  const setupError = {
    name: 'ProjectSetupError',
    message: [
      'Project "web" setup failed: browserType.launch: Target page, context or browser has been closed',
      'Browser logs:',
      '',
      `<launching> /home/FixtureQa/.cache/ms-playwright/chrome --disable-sync --proxy-server=http://qa:pw@proxy ${'--flag '.repeat(300)}`,
      '<launched> pid=1',
      '[pid=1][err] [1:1:1216/204906.605577:FATAL:chrome/browser/process_singleton_posix.cc:313] Socket path too long: /home/FixtureQa/x',
    ].join('\n'),
  };
  const run = readResult(setupFailedRun(root, 'f1', { lifecycle: { status: 'failed', setupError } }, { status: 'not-run', notRunReason: 'project-setup-failed' }), root);
  assert.equal(run.id, 'f1');
  assert.equal(run.status, 'error');
  assert.equal(run.casePath, 'cases/02-b.yaml');
  assert.equal(run.report, join(root, 'report/midscene-e2e-f1.html'));
  assert.equal(run.retries, 0);
  assert.deepEqual(run.steps, []);
  assert.match(run.error ?? '', /^Project "web" setup failed: browserType\.launch/);
  assert.match(run.error ?? '', /\n\[pid=1\]\[err\] .*FATAL:.* Socket path too long: x$/);
  assert.doesNotMatch(run.error ?? '', /--disable-sync|--flag|qa:pw/);
  assert.equal(run.warnings, undefined);
});

test('a not-run case without a setup message falls back to notRunReason; other cases still need attempts', () => {
  const root = join(temp, 'not-run');
  assert.equal(readResult(setupFailedRun(root, 'f2', {}, { status: 'not-run', notRunReason: 'project-setup-failed' }), root).error, 'project-setup-failed');
  assert.throws(() => readResult(setupFailedRun(root, 'f3', {}, { status: 'failed' }), root), /summary\.json.*attempts/s);
});

test('refuses symlinks and paths that leave root: summary, report, step files, case path', () => {
  const root = join(temp, 'guard');
  const outside = join(temp, 'outside');
  const real = fakeRun(root, 's1');
  mkdirSync(join(root, 'test-results/link'), { recursive: true });
  symlinkSync(real, join(root, 'test-results/link/summary.json'));
  assert.throws(() => readResult(join(root, 'test-results/link/summary.json'), root), /symlink/);
  assert.throws(() => readResult(fakeRun(outside, 's2'), root), /outside root/);

  write(join(outside, 'leak.html'), 'x');
  const escaped = readResult(fakeRun(root, 's3', { report: '../../../outside/leak.html' }), root);
  assert.equal(escaped.report, undefined);
  assert.match(escaped.warnings?.join('\n') ?? '', /report outside root/);
  symlinkSync(join(outside, 'leak.html'), join(root, 'report/linked.html'));
  const linked = readResult(fakeRun(root, 's4', { report: '../../report/linked.html' }), root);
  assert.equal(linked.report, undefined);
  assert.match(linked.warnings?.join('\n') ?? '', /report symlink/);

  const stepsLinked = fakeRun(root, 's5');
  const attemptFile = join(dirname(stepsLinked), 'project-0/cases/c0/a0.json');
  rmSync(attemptFile);
  write(join(outside, 'a0.json'), { steps: [{ phase: 'steps', node: 'leak', status: 'success' }] });
  symlinkSync(join(outside, 'a0.json'), attemptFile);
  const run = readResult(stepsLinked, root);
  assert.deepEqual(run.steps?.map((step) => step.name), ['beforeAll app.pairLogin']);
  assert.match(run.warnings?.join('\n') ?? '', /Case A: steps symlink/);

  const badCase = fakeRun(root, 's6', { cases: [{ ...passedCase, sourcePath: 'cases/../../etc/x.yaml' }] });
  assert.throws(() => readResult(badCase, root), /case path/);
});

test('scanResults imports every run dir, including new manual ones, and skips broken or symlinked ones', () => {
  const root = join(temp, 'scan');
  fakeRun(root, '20261216170000-bbbb');
  fakeRun(root, '20261216160000-aaaa');
  write(join(root, 'test-results/20261216180000-half/summary.json'), '{"schemaVersion":3');
  symlinkSync(join(root, 'test-results/20261216170000-bbbb'), join(root, 'test-results/20261216190000-link'));
  assert.deepEqual(scanResults(root).map((run) => run.id), ['20261216160000-aaaa', '20261216170000-bbbb']);
  assert.deepEqual(scanResults(join(temp, 'empty')), []);
});

test('redact hides secrets, strips control chars and caps the length', () => {
  assert.equal(redact('at run (file:///home/FixtureAlice/app/main.ts:12:8)\n    at /home/FixtureBob/runner.ts:7'),
    'at run (main.ts:12:8)\n    at runner.ts:7');
  assert.equal(redact('https://app.example/home/FixtureProfile'), 'https://app.example/home/FixtureProfile');
  assert.equal(redact('open https://x.example/pair#token=abc123 now'), 'open https://x.example/pair#token=[redacted] now');
  assert.equal(redact('Authorization: Basic cWE6cHc=\nnext'), 'Authorization: [redacted]\nnext');
  assert.equal(redact('sent Bearer abc.def-ghi'), 'sent Bearer [redacted]');
  assert.equal(redact('OPENAI_API_KEY=sk-proj-abcdefghijklmnop'), 'OPENAI_API_KEY=[redacted]');
  assert.equal(redact('"password": "hunter2"'), '"password": "[redacted]"');
  assert.equal(redact('db postgres://qa:pw@host/db'), 'db postgres://[redacted]@host/db');
  assert.equal(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'), 'jwt [redacted]');
  assert.equal(redact('\u001b[31mred\u001b[0m\u0000\u0007\r\u202eok\n\tnext'), 'redok\n\tnext');
  assert.equal(redact('promptTokens: 12, steps: 3'), 'promptTokens: 12, steps: 3');
  assert.equal(redact('x'.repeat(5000)).length, 2001);
});

const historic = fileURLToPath(new URL('../midscene_run', import.meta.url));
const historicIds = [
  '20261215173116-34be819e',
  '20261216193422-ea5eea2d',
  '20261216193431-8944ba49',
  '20261216193816-50152b8e',
  '20261216194045-ecc11e1e',
  '20261216194312-c14c8fef',
];

test('reads the 6 historic runs from midscene_run: 4 passed, 2 failed', { skip: !existsSync(join(historic, 'test-results')) && 'no midscene_run' }, () => {
  const runs = scanResults(historic).filter((run) => historicIds.includes(run.id));
  assert.deepEqual(runs.map((run) => run.id), historicIds);
  assert.deepEqual(runs.map((run) => run.status), ['failed', 'failed', 'passed', 'passed', 'passed', 'passed']);
  assert.deepEqual(runs.map((run) => run.model), ['sub/glm-5.3-flash', undefined, 'sub/glm-5.3-flash', 'sub/gpt-5.6-luna', 'claude-haiku-5-5', 'sub/gpt-5.6-luna']);
  for (const run of runs) {
    assert.match(run.casePath, /^cases\/0\d-[\w-]+\.yaml$/);
    assert.ok(run.report && existsSync(run.report), `${run.id}: report`);
    assert.match(run.commit ?? '', /^[0-9a-f]{40}$/);
    assert.match(run.startedAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(run.steps?.length, `${run.id}: steps`);
    assert.deepEqual(run.warnings, undefined, `${run.id}: ${run.warnings}`);
  }
  assert.equal(runs[0].steps?.length, 16);
  assert.match(runs[0].error ?? '', /^Node "assert" failed: Assertion failed/);
  assert.match(runs[1].error ?? '', /^Node "gotoUrl" failed: page\.goto: Navigation/);
  assert.equal(runs[1].steps?.find((step) => step.status === 'failed')?.name, 'gotoUrl');
  assert.match(runs[5].target ?? '', /^https:\/\/[^/]+$/);
});

test('step dates become epoch milliseconds and invalid timing does not discard the step', () => {
  const root = join(temp, 'step-times');
  const file = fakeRun(root, 'r1', { cases: [{ name: 'Timed', attempts: [{
    status: 'failed', reason: 'failed', steps: [
      { phase: 'steps', node: 'first', status: 'failed', startedAt: '2026-12-16T19:00:00+02:00', endedAt: 1797440400123 },
      { phase: 'steps', node: 'second', status: 'skipped', startedAt: 'bad-date' },
    ],
  }] }] });
  const steps = readResult(file, root).steps!;
  assert.equal(steps[1].startedAt, Date.parse('2026-12-16T17:00:00Z'));
  assert.equal(steps[1].endedAt, 1797440400123);
  assert.deepEqual(steps[2], { name: 'second', status: 'skipped' });
});

// What the app.db* nodes and a flow check step return with MSQA_VERIFY_DB=false.
const skippedDb = (node: string) => ({ summary: `SKIPPED DB check: MSQA_VERIFY_DB=false, ${node} did not read crm_contact`, data: { skipped: true } });
const dbOffCase: FakeCase = {
  name: 'DB off',
  attempts: [{
    status: 'failed',
    reason: 'budget-exhausted',
    steps: [
      { phase: 'steps', node: 'app.dbRowExists', status: 'success', output: skippedDb('app.dbRowExists') },
      { phase: 'steps', node: 'app.dbFieldEmpty', status: 'success', output: skippedDb('app.dbFieldEmpty') },
      { phase: 'steps', node: 'app.dbRowAbsent', status: 'success', output: skippedDb('app.dbRowAbsent') },
      { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'SKIPPED DB check: MSQA_VERIFY_DB=false, flow proforma step 0 {"check":"org"}', data: { name: 'proforma', index: 0 } } },
      { phase: 'steps', node: 'app.dbRowExists', status: 'success', output: { summary: 'Found 1 row: ORG-1', data: { count: 1 } } },
      { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'Flow proforma: step 1 passed', data: { name: 'proforma', index: 1 } } },
      { phase: 'steps', node: 'assert', status: 'success', output: { summary: 'SKIPPED DB check: text the page shows' } },
      { phase: 'steps', node: 'app.dbRowAbsent', status: 'failed', output: skippedDb('app.dbRowAbsent'), error: { message: 'row still there' } },
    ],
  }],
};
const dbOffStatuses = [
  ['beforeAll app.pairLogin', 'passed'],
  ['app.dbRowExists', 'skipped'],
  ['app.dbFieldEmpty', 'skipped'],
  ['app.dbRowAbsent', 'skipped'],
  ['app.flowStep', 'skipped'],
  ['app.dbRowExists', 'passed'],
  ['app.flowStep', 'passed'],
  ['assert', 'passed'],
  ['app.dbRowAbsent', 'failed'],
];

test('readResult shows a passed DB check skipped by MSQA_VERIFY_DB=false as skipped; failed steps and other nodes keep their status', () => {
  const root = join(temp, 'db-off');
  const run = readResult(fakeRun(root, 'd1', { status: 'failed', cases: [dbOffCase] }), root);
  assert.deepEqual(run.steps?.map((step) => [step.name, step.status]), dbOffStatuses);
  assert.equal(run.error, 'row still there');
});

test('timeline shows the same skipped DB checks, with and without the saved steps', () => {
  const root = join(temp, 'db-off-timeline');
  const file = fakeRun(root, 'd2', { status: 'failed', cases: [dbOffCase] });
  const read = (name: unknown) => (typeof name === 'string' ? JSON.parse(readFileSync(join(dirname(file), name), 'utf8')) : undefined);
  const run = readResult(file, root);
  const statuses = (steps: { name: string; status: string }[]) => steps.map((step) => [step.name, step.status]);
  assert.deepEqual(statuses(timeline(run, read, new Map())), dbOffStatuses, 'raw steps joined to the saved ones');
  assert.deepEqual(statuses(timeline({ ...run, steps: [] }, read, new Map())), dbOffStatuses, 'raw steps with no saved step');
});

// Statuses of these steps after the beforeAll login, read from disk by readResult; the timeline must agree.
function flagStatuses(runId: string, steps: unknown[]): string[] {
  const root = join(temp, `db-flag-${runId}`);
  const file = fakeRun(root, runId, { status: 'failed', cases: [{ name: 'Flag', attempts: [{ status: 'failed', reason: 'budget-exhausted', steps }] }] });
  const read = (name: unknown) => (typeof name === 'string' ? JSON.parse(readFileSync(join(dirname(file), name), 'utf8')) : undefined);
  const run = readResult(file, root);
  const shown = run.steps!.slice(1).map((step) => step.status);
  assert.deepEqual(timeline(run, read, new Map()).slice(1).map((step) => step.status), shown, 'timeline agrees');
  return shown;
}

test('a DB node with data.skipped true is skipped whatever its summary says', () => {
  assert.deepEqual(flagStatuses('f1', [
    { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'Flow proforma: step 0 check, comparison off', data: { name: 'proforma', index: 0, skipped: true } } },
    { phase: 'steps', node: 'app.dbRowExists', status: 'success', output: { summary: 'no database today', data: { skipped: true } } },
  ]), ['skipped', 'skipped']);
});

test('in a mixed run only the flagged DB steps are skipped', () => {
  assert.deepEqual(flagStatuses('f2', [
    { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'SKIPPED DB: flow proforma step 0 check', data: { name: 'proforma', index: 0, skipped: true } } },
    { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'Flow proforma: step 1 passed, page only', data: { name: 'proforma', index: 1 } } },
    { phase: 'steps', node: 'app.dbRowExists', status: 'success', output: { summary: '1 row(s) in crm_contact: C-1', data: { count: 1 } } },
  ]), ['skipped', 'passed', 'passed']);
});

test('a failed DB step stays failed even with data.skipped true', () => {
  assert.deepEqual(flagStatuses('f3', [
    { phase: 'steps', node: 'app.flowStep', status: 'failed', output: { summary: 'SKIPPED DB: flow proforma step 0 check', data: { skipped: true } }, error: { message: 'engine failed' } },
  ]), ['failed']);
});

test('a database check of any pack counts as one, by the end of its name', () => {
  assert.deepEqual(['demo.dbRowExists', 'my-crm_2.browser', 'app.flowOpen', 'Demo.browser', 'demo.browsers', 'a.b.browser', 'browser', 'demo.reload',
    'Demo.dbRowExists', 'a.b.dbRowExists', '.browser', 'a b.browser'].map(canonicalNode),
    ['app.dbRowExists', 'app.browser', 'app.flowOpen', 'app.browser', 'demo.browsers', 'app.browser', 'browser', 'demo.reload',
      'app.dbRowExists', 'app.dbRowExists', '.browser', 'a b.browser']);
  const skipped = { summary: 'SKIPPED DB check', data: { skipped: true } };
  for (const node of ['demo.dbRowExists', 'Demo.dbRowExists', 'a.b.dbRowExists']) assert.equal(isDbSkipped({ node, status: 'success', output: skipped }), true, node);
  assert.equal(isDbSkipped({ node: 'demo.reload', status: 'success', output: skipped }), false);
});

test('another node is never skipped, with data.skipped true or a SKIPPED DB summary', () => {
  assert.deepEqual(flagStatuses('f4', [
    { phase: 'steps', node: 'assert', status: 'success', output: { summary: 'SKIPPED DB check: text the page shows', data: { skipped: true } } },
    { phase: 'steps', node: 'app.flowCheck', status: 'success', output: { summary: 'confirmed', data: { skipped: true } } },
  ]), ['passed', 'passed']);
});

test('a legacy SKIPPED DB summary without the flag is still skipped; an explicit data.skipped false is not', () => {
  assert.deepEqual(flagStatuses('f5', [
    { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'SKIPPED DB: flow f step 0 check, rows found but not compared', data: { name: 'f', index: 0 } } },
    { phase: 'steps', node: 'app.dbRowAbsent', status: 'success', output: { summary: 'SKIPPED DB check: MSQA_VERIFY_DB=false' } },
    { phase: 'steps', node: 'app.flowStep', status: 'success', output: { summary: 'SKIPPED DB: flow f step 1 check', data: { name: 'f', index: 1, skipped: false } } },
  ]), ['skipped', 'skipped', 'passed']);
});
