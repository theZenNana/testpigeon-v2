// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit 4da28f8. The vectors are the
// reference and never follow the new code. Each one plays files, steps or runs on the old functions and reads what they say.
// To repeat it, extract that commit, link node_modules, copy the installed binary, then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/07-result/tests/generate.ts <extracted dir> > vectors.jsonl
// It writes copies of four files, named opened-*, into the extracted directory: they export what the old files keep to
// themselves, and answer in place of the models and of the qualification of a case, which are no part of these rules.
//
// In a vector `=text` is a text, `#hex` are bytes, `12n` is an integer of 64 bits, and any other string names a variant.
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

type Json = any;
const old = resolve(process.argv[2]);
const made: string[] = [];
const fresh = () => {
  made.push(mkdtempSync(join(tmpdir(), 'result-vectors-')));
  return made.at(-1)!;
};
process.on('exit', () => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const text = (it: string) => '=' + it;
const bytes = (it: Uint8Array) => '#' + Buffer.from(it).toString('hex');
const long = (it: number) => it + 'n';
const maybe = <T, R>(it: T | undefined | null, as: (it: T) => R) => (it === undefined || it === null ? null : as(it));
const place = (at: number) => (at < 0 ? null : long(at));
const name = (it: string) => it[0].toUpperCase() + it.slice(1);

// A fixed seed: the same commit gives the same file.
let seed = 20261225;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
const chance = (p: number) => random() < p;
const many = <T>(most: number, make: (at: number) => T) => Array.from({ length: Math.floor(random() * (most + 1)) }, (_, at) => make(at));

const written = new Set<string>();
const counts: Record<string, number> = {};
function emit(rule: string, input: Json, expected: Json, most = Infinity) {
  const line = JSON.stringify({ rule, input, expected });
  if (written.has(line) || (counts[rule] ?? 0) >= most) return;
  written.add(line);
  counts[rule] = (counts[rule] ?? 0) + 1;
  console.log(line);
}
/** What a refusal says, as the variant of the first pattern that it matches. */
function flaw(error: unknown, patterns: [RegExp, Json][]) {
  const said = error instanceof Error ? error.message : JSON.stringify(error);
  const found = patterns.find(([pattern]) => pattern.test(said));
  if (!found) throw new Error('no variant for: ' + said);
  return found[1];
}

// ---- The old code, with its private functions
const pack = fresh();
cpSync(join(old, 'packs/demo'), pack, { recursive: true });
writeFileSync(join(pack, 'package.json'), '{ "type": "module" }');
writeFileSync(join(pack, 'midscene.config.ts'), `
const inputSchema = { parse: (it) => it, safeParse: () => ({ success: true }) };
const node = (name) => ({ name, inputSchema, execute: ({ input }) => globalThis.world.play(input) });
export const playwrightNodes = ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty', 'app.flowStep', 'app.play', 'app.gone'].map(node);
export const setup = { setup: (it) => globalThis.world.setup(it) };
export const fileSetup = { setup: () => ({ page: {} }) };
export default { projects: [{ variables: { baseUrl: 'https://test.example' } }], test: { testTimeout: 60000 } };
`);
mkdirSync(join(pack, 'cases'), { recursive: true });
process.env.MSQA_PACK = pack;
process.env.MIDSCENE_RUN_DIR = fresh();
process.argv = [...process.argv.slice(0, 2), 'midscene.config.ts', 'cases/a.yaml'];
type Played = { throws?: boolean; skipped?: boolean; commit?: string };
const world = {
  steps: [] as Played[], setupError: false, teardownErrors: 0, claude: false, calls: 0,
  play({ at }: { at: number }) {
    const { throws, skipped, commit } = this.steps[at];
    if (throws) throw new Error('thrown');
    return { data: { skipped, commit } };
  },
  setup({ onTeardown }: { onTeardown: (fn: () => void) => void }) {
    for (let at = 0; at < this.teardownErrors; at++) onTeardown(() => { throw new Error('teardown'); });
    if (this.setupError) throw new Error('setup');
    return {};
  },
};
(globalThis as Json).world = world;
async function open(file: string, names: string, edits: [string, string][] = [], end?: string): Promise<Json> {
  let source = readFileSync(join(old, 'console', file), 'utf8');
  if (end) source = source.slice(0, source.indexOf(end));
  for (const [from, to] of edits) {
    if (!source.includes(from)) throw new Error(`${file} has no ${from}`);
    source = source.replace(from, () => to);
  }
  writeFileSync(join(old, 'console', 'opened-' + file), `${source}\nexport { ${names} };\n`);
  return import(join(old, 'console', 'opened-' + file));
}
const load = (file: string): Promise<Json> => import(join(old, 'console', file));
const result = await open('result.ts', 'safeFile');
const { readResult, redact } = result;
const runtime = await open('playwright-runtime.ts', 'resolve');
const config = await import(join(pack, 'midscene.config.ts'));
await load('playwright-plan.ts');
config.playwrightNodes.pop(); // The plan knew `app.gone`, the run does not.
const child = await open('child.ts', 'proveStage', [
  ["import { checkExecution, executionRecord } from '../nodes/haiku.ts';", 'const checkExecution = async () => process.env.MIDSCENE_MODEL_NAME, executionRecord = () => "";'],
  ["import { triage } from '../nodes/triage.ts';", 'const triage = async () => undefined;'],
  ['checkCase, checkClaudeRuns, isNativeCase', 'checkCase, isNativeCase'],
  ['const calls = count > 0;', 'const calls = count > 0, { world } = globalThis as any, checkClaudeRuns = (..._: unknown[]) => { world.claude = true; };\n  world.calls = count;'],
], '// Both paths are relative to the pack');
const invitations = await open('invitations.ts', 'checkpoints, invitationOf');
const { localMedia } = await load('local-media.ts');
const { reviewState, requiredAnswers } = await load('store.ts');
const api = await open('automation-api.ts', 'status, requiredOf');
const views = await open('views.ts', 'describe, dbSkipped, dbSummary, errorSummary, verdict, health', [['!card(view, entry).qualified', '!(entry as any).isQualified']]);
const { OPUS } = await import(join(old, 'nodes/opus-client.ts'));
const { TRIAGE } = await load('models.ts');

// ---- What a summary says
const CASE = 'cases/a.yaml';
type RawStep = { node: string; status: string; output?: unknown; input?: unknown; error?: { message: string } };
type Attempt = { status: string; reason?: string };
type Said = {
  runId?: string; status?: string; paths?: string[]; steps?: RawStep[]; attempts?: (Attempt | null)[];
  collectionError?: string; setupError?: string; notRunReason?: string; metrics?: object;
};
function summarize(dir: string, said: Said, folder = 'one') {
  const at = join(dir, 'test-results', folder);
  mkdirSync(at, { recursive: true });
  const steps = (said.steps ?? []).map((step) => ({ phase: 'steps', ...step }));
  writeFileSync(join(at, 'steps.json'), JSON.stringify({ beforeAll: steps, afterAll: [] }));
  const paths = said.paths ?? [CASE];
  writeFileSync(join(at, 'summary.json'), JSON.stringify({
    schemaVersion: 3, runId: said.runId ?? 'run', status: said.status ?? 'success', startedAt: '2026-12-16T10:00:00.000Z', endedAt: '2026-12-16T10:01:00.000Z', durationMs: 60000,
    metrics: said.metrics,
    projects: [{
      documents: paths.map((sourcePath, index) => ({ sourcePath, ...(index === 0 && { resultFile: 'steps.json' }) })),
      cases: (said.attempts ?? []).map((attempt, index) => attempt
        ? { name: 'c' + index, sourcePath: paths[0], attempts: [{ status: 'failed', retryDecision: { reason: 'infrastructure-error' } }, { status: attempt.status, ...(attempt.reason !== undefined && { retryDecision: { reason: attempt.reason } }) }] }
        : { name: 'c' + index, sourcePath: paths[0], status: 'not-run', notRunReason: said.notRunReason }),
      ...(said.setupError !== undefined && { lifecycle: { setupError: { message: said.setupError } } }),
      ...(said.collectionError !== undefined && { collectionErrors: [{ sourcePath: paths[0], error: { message: said.collectionError } }] }),
    }],
  }));
  return join(at, 'summary.json');
}
const read = (said: Said) => {
  const dir = fresh();
  return readResult(summarize(dir, said), dir);
};

// 1. The status of each step
const NODES = ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty', 'app.flowStep', 'app.browser', 'app.dbRowExist', 'dbRowExists', ''];
const OUTPUTS: unknown[] = [
  undefined, null, 'SKIPPED DB', {}, { data: { skipped: true } }, { data: { skipped: false } }, { data: { skipped: null } }, { data: { skipped: 'true' } },
  { summary: 'SKIPPED DB' }, { summary: 'SKIPPED DB: off' }, { summary: 'skipped db' }, { summary: ' SKIPPED DB' }, { summary: 'SKIPPED D' }, { summary: '' }, { summary: 7 },
  { summary: 'SKIPPED DB', data: {} }, { summary: 'SKIPPED DB', data: { skipped: false } }, { summary: 'checked', data: { skipped: true } },
];
function statuses(steps: RawStep[]) {
  const shown: { status: string }[] = read({ steps }).steps;
  const facts = steps.map(({ node, status, output }) => {
    const said = output as { data?: { skipped?: unknown }; summary?: unknown } | undefined | null;
    const flag = said?.data?.skipped;
    return {
      node: text(node), status: text(status), flag: flag === undefined ? 'Absent' : flag === true ? 'Yes' : 'Other',
      summary: typeof said?.summary === 'string' ? text(said.summary) : null,
    };
  });
  emit('step_statuses', facts, steps.map(({ status }, at) => {
    const now = shown[at].status;
    if (status !== 'success' && now !== status) throw new Error('a status that changed: ' + status);
    return status !== 'success' ? 'AsWritten' : now === 'skipped' ? 'Skipped' : 'Passed';
  }));
}
statuses([]);
for (const output of OUTPUTS) statuses([{ node: 'app.dbRowExists', status: 'success', output }]);
for (const node of NODES) statuses([{ node, status: 'success', output: { data: { skipped: true } } }]);
for (const status of ['skipped', 'passed', 'failed', 'Success', '']) statuses([{ node: 'app.dbRowAbsent', status, output: { summary: 'SKIPPED DB' } }]);
for (let i = 0; i < 3; i++) statuses(many(5, () => ({ node: pick(NODES), status: pick(['success', 'success', 'failed', 'skipped']), output: pick(OUTPUTS) })));

// 3. The status of a run, and which of its reasons are worth showing
const REASONS = [undefined, 'passed', 'attempt-failed', 'budget-exhausted', 'interrupted', 'infrastructure-error', 'fatal-error', 'other', ''];
function ends(status: string, attempts: (Attempt | null)[]) {
  const run = read({ status, attempts });
  const cases = attempts.map((it) => ({ status: maybe(it?.status, text), reason: maybe(it?.reason, text) }));
  emit('run_end', { is_success: status === 'success', cases }, {
    status: name(run.status), diagnostics: attempts.map((it, at) => (run.warnings ?? []).includes(`c${at}: ${it?.reason}`)),
  });
}
for (const status of ['success', 'failed']) {
  ends(status, []);
  ends(status, [null]);
  for (const reason of REASONS) ends(status, [{ status: 'failed', reason }]);
}
for (const status of ['passed', 'Failed', '']) ends('failed', [{ status, reason: 'attempt-failed' }]);
for (let i = 0; i < 3; i++) ends('failed', many(4, () => (chance(0.2) ? null : { status: pick(['failed', 'failed', 'passed']), reason: pick(REASONS) })));

// 4. Which error stands for the run
for (let bits = 0; bits < 16; bits++) {
  const [step, collection, setup, reason] = [1, 2, 4, 8].map((bit) => (bits & bit) !== 0);
  const { error } = read({
    status: 'failed', attempts: [null], steps: [{ node: 'app.play', status: 'failed', ...(step && { error: { message: 'Step' } }) }],
    ...(collection && { collectionError: 'Collection' }), ...(setup && { setupError: 'Setup' }), ...(reason && { notRunReason: 'NotRun' }),
  });
  emit('failure_source', { has_step: step, has_collection: collection, has_setup: setup, has_reason: reason }, error ?? null);
}

// 5. The commit and the target
const HEX = '0123456789abcdef0123456789abcdef01234567';
const COMMITS = [HEX, HEX.slice(0, 7), HEX.slice(0, 6), HEX + '8', HEX.toUpperCase(), 'main', '', HEX.slice(0, 7) + 'g'];
const PROTOCOLS = ['https:', 'http:', 'ftp:', 'ws:', 'wss:'];
function evidence(commits: string[], protocols: string[]) {
  const run = read({ steps: [
    ...commits.map((commit) => ({ node: 'app.play', status: 'success', output: { data: { commit } } })),
    ...protocols.map((protocol, at) => ({ node: 'app.play', status: 'success', input: { url: `${protocol}//host${at}/` } })),
  ] });
  emit('run_evidence', { commits: commits.map(text), protocols: protocols.map(text) }, {
    commit: maybe(run.commit, (it: string) => place(commits.indexOf(it))), target: maybe(run.target, (it: string) => long(Number(/host(\d+)$/.exec(it)![1]))),
  });
}
evidence([], []);
for (const commit of COMMITS) evidence([commit], []);
for (const protocol of PROTOCOLS) evidence([], [protocol]);
for (let i = 0; i < 2; i++) evidence(many(4, () => pick(COMMITS)), many(4, () => pick(PROTOCOLS)));

// 6. Which files may be read
const root = join(fresh(), 'root');
mkdirSync(join(root, 'dir'), { recursive: true });
mkdirSync(join(root, '..dots'));
mkdirSync(join(root, '...'));
for (const file of ['file', '..file', 'dir/file', '..dots/file', '.../file', '../beside']) writeFileSync(join(root, file), '');
symlinkSync(join(root, 'file'), join(root, 'link'));
symlinkSync(join(root, 'dir'), join(root, 'linked'));
symlinkSync(join(root, 'none'), join(root, 'dangling'));
for (const at of ['', '.', 'file', '..file', '..dots/file', '.../file', 'dir/file', 'dir', '...', 'none', 'dir/none', 'none/file', 'link', 'linked', 'linked/file', 'dangling', '..', '../beside', '../none', '../root2/file', '../..', 'dir/../file', 'dir/../../beside', '../root/file', '..none']) {
  const file = root + '/' + at;
  const entry = lstatSync(file, { throwIfNoEntry: false });
  const real = entry && existsSync(file) ? realpathSync(file) === join(realpathSync(root), relative(root, file)) : false;
  let expected: Json = null;
  try {
    result.safeFile(root, file);
  } catch (error) {
    expected = flaw(error, [[/^outside root$/, 'Outside'], [/^missing$/, 'Missing'], [/^symlink$/, 'Symlink'], [/^not a file$/, 'NotFile']]);
  }
  emit('safe_file', { relative: text(relative(root, resolve(file))), is_there: !!entry, is_link: !!entry?.isSymbolicLink(), is_real: real, is_file: !!entry?.isFile() }, expected);
}

// 7. The names in a summary
function names(runId: string, paths: string[]) {
  let expected: Json = null;
  try {
    read({ runId, paths });
  } catch (error) {
    expected = flaw(error, [[/^bad run id/, { tag: 'BadRunId' }], [/names no case file$/, { tag: 'NoPath' }],
      [/^bad case path/, { tag: 'BadPath', value: place(paths.findIndex((path) => (error as Error).message === `bad case path ${redact(path)}`)) }]]);
  }
  emit('summary_names', { run_id: text(runId), paths: paths.map(text) }, expected);
}
for (const runId of ['run', 'playwright-0_A', '', 'a b', 'a/b', 'a.b', '..', 'ă', 'run\n']) names(runId, [CASE]);
for (const path of ['cases/a.yml', 'cases/dir/a.yaml', 'cases/../a.yaml', '/cases/a.yaml', 'cases/a.txt', 'a.yaml', 'cases/', '', 'cases/.yaml', 'cases/a b.yaml', 'cases//a.yaml']) names('run', [path]);
names('run', []);
names('', []);
for (const paths of [[CASE, 'cases/b.yaml'], [CASE, '../b.yaml'], [CASE, 'cases/b.yaml', 'b', 'c'], ['b', CASE]]) names('run', paths);

// ---- A run without a model
type Planned = Played & { phase?: 'beforeAll' | 'case' | 'afterAll'; node?: string };
async function plays(planned: Planned[], over: { hash?: string; verifyDb?: string; setupError?: boolean; teardownErrors?: number } = {}) {
  const part = (phase: string) => planned.flatMap((it, at) => ((it.phase ?? 'case') === phase ? [{ [it.node ?? 'app.play']: { at } }] : []));
  const source = JSON.stringify({ beforeAll: part('beforeAll'), cases: [{ name: 'A case', steps: part('case') }], afterAll: part('afterAll') });
  writeFileSync(join(pack, CASE), source);
  const hash = createHash('sha256').update(source).digest('hex');
  const dir = fresh();
  Object.assign(world, { steps: planned, setupError: !!over.setupError, teardownErrors: over.teardownErrors ?? 0 });
  process.env.MIDSCENE_RUN_DIR = dir;
  if (over.verifyDb === undefined) delete process.env.MSQA_VERIFY_DB;
  else process.env.MSQA_VERIFY_DB = over.verifyDb;
  let error: unknown;
  try {
    await runtime.runPlaywright(CASE, over.hash ?? hash, pack);
  } catch (caught) {
    error = caught;
  }
  delete process.env.MSQA_VERIFY_DB;
  if (!existsSync(join(dir, 'test-results'))) return { hash, error };
  const at = join(dir, 'test-results', readdirSync(join(dir, 'test-results'))[0]);
  const file = JSON.parse(readFileSync(join(at, 'steps.json'), 'utf8'));
  return { hash, error, summary: JSON.parse(readFileSync(join(at, 'summary.json'), 'utf8')), steps: [...file.beforeAll, ...file.steps, ...file.afterAll] as Json[] };
}

// 8. When it may start
for (const queued of [undefined, 'a'.repeat(64)]) for (const verifyDb of [undefined, 'true', 'false', '', 'TRUE']) for (const steps of [[], [{}, {}]]) {
  const { hash, error } = await plays(steps, { hash: queued, verifyDb });
  emit('playwright_start', { hash: text(hash), queued_hash: text(queued ?? hash), verify_db: maybe(verifyDb, text), steps: steps.length },
    error === undefined ? null : flaw(error, [[/ changed since /, 'Changed'], [/database checks on$/, 'DatabaseOff'], [/not a Playwright case with steps$/, 'NoSteps']]));
}
// 9. Which of its nodes it knows
const variables = config.default.projects[0].variables;
for (const baseUrl of [variables.baseUrl, undefined]) {
  for (const known of [[true], [false], [true, true], [true, false], [false, true], [false, false], [true, true, true, false, true, false], [true, true, true, true, true, true]]) {
    variables.baseUrl = baseUrl;
    const { error } = await plays(known.map((it) => ({ node: it ? 'app.play' : 'app.gone' })));
    emit('playwright_nodes', { has_base_url: baseUrl !== undefined, are_known: known }, error === undefined ? null : flaw(error, [
      [/no baseUrl variable$/, { tag: 'NoBaseUrl' }], [/^step \d+: /, { tag: 'Unknown', value: long(Number(/^step (\d+)/.exec((error as Error).message)?.[1]) - 1) }],
    ]));
  }
  variables.baseUrl = 'https://test.example';
}
// 10. The variables in its texts
const TEXTS = [
  '', 'plain', '${qaId}', '${baseUrl}', '${baseUrl}/a?id=${qaId}', '${qaId}${qaId}', '${qaId}${baseUrl}', '${other}', '${{qaId}}', '${qaId', '$qaId', '$', '${', '$${qaId}', '${qaId}}', '${QAID}',
  '${qaId} ${env}', '${baseUrl', 'a ${qa${qaId}Id}', '{qaId}', '${qaIdbaseUrl}', 'ă${qaId}ț', '${baseUrl}${', '$${baseUrl}{qaId}',
];
for (const it of TEXTS) for (const [qaId, baseUrl] of [['0123abcd', 'https://test.example'], ...(it.length > 20 ? [['$', '{'], ['${qaId}', '']] : [])]) {
  let expected: Json = null;
  try {
    expected = text(runtime.resolve(it, { qaId, baseUrl }));
  } catch (error) {
    flaw(error, [[/a variable other than/, null]]);
  }
  emit('fill_text', { text: text(it), qa_id: text(qaId), base_url: text(baseUrl) }, expected);
}
// 11-13. Which steps run, how each one ends and how the run ends
const DATABASE = ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty'];
const PHASES = ['beforeAll', 'case', 'afterAll'] as const;
async function whole(steps: Planned[], over: { setupError?: boolean; teardownErrors?: number } = {}) {
  const planned = PHASES.flatMap((phase) => steps.filter((it) => (it.phase ?? 'case') === phase));
  const ran = await plays(planned, over);
  if (!ran.steps) throw ran.error;
  const failed: string[] = [];
  planned.forEach(({ phase = 'case', node = 'app.play', throws = false, skipped = false, commit }, at) => {
    const step = ran.steps[at];
    if (!over.setupError) emit('step_runs', { phase: text(phase), failed: failed.map(text) }, step.status !== 'skipped');
    if (step.status === 'skipped') return;
    if (step.status === 'failed' && !failed.includes(phase)) failed.push(phase);
    emit('step_end', { node: text(node), has_thrown: throws, is_skipped: skipped, commit: maybe(commit, text) },
      step.error ? flaw(new Error(step.error.message), [[/^thrown$/, 'Threw'], [/ skipped the database$/, 'SkippedDatabase']]) : step.output ? 'PassedOnCommit' : 'Passed');
  });
  emit('playwright_end', { steps: ran.steps.map((it) => ({ success: 'Passed', failed: 'Failed', skipped: 'Skipped' })[it.status as string]), has_setup_error: !!over.setupError, teardown_errors: over.teardownErrors ?? 0 },
    { is_success: ran.summary.status === 'success' && ran.error === undefined, is_infrastructure: !!ran.summary.projects[0].lifecycle }, 15);
}
for (const node of [...DATABASE, 'app.flowStep', 'app.play']) for (const throws of [false, true]) for (const skipped of [false, true]) await whole([{ node, throws, skipped }]);
for (const commit of COMMITS) await whole([{ node: pick(DATABASE), commit }]);
await whole([{ node: 'app.dbRowExists', skipped: true, commit: HEX }]);
await whole([{ throws: true, commit: HEX }]);
for (const setupError of [false, true]) for (const teardownErrors of [0, 1, 2]) for (const throws of [false, true]) await whole([{}, { throws }], { setupError, teardownErrors });
for (let bits = 0; bits < 8; bits++) await whole(PHASES.flatMap((phase, at) => [{ phase, throws: (bits & (1 << at)) !== 0 }, { phase }]));
for (let i = 0; i < 6; i++) await whole([{}, ...many(5, () => ({ phase: pick(PHASES), throws: chance(0.3), node: pick([...DATABASE, 'app.play']), skipped: chance(0.2) }))]);

// 14. What proves a stage
const LITE = 'sub/glm-5.3-flash';
const LUNA = 'gpt-6-luna';
type Stage = { summaries?: number; path?: string; asked?: string; ends?: string; model?: string; stage?: string; hasPlan?: boolean; calls?: number; models?: [string, number?][] };
async function stage({ summaries = 1, path = CASE, asked = CASE, ends = 'passed', model = LUNA, stage = 'large', hasPlan = false, calls, models = [] }: Stage) {
  const source = JSON.stringify({ cases: [{ name: 'A case', steps: [hasPlan ? { 'app.play': { at: 0 } } : { ai: 'look' }] }] });
  writeFileSync(join(pack, asked), source);
  const dir = fresh();
  mkdirSync(join(dir, 'test-results'));
  const said: Said = {
    paths: [path], status: ends === 'passed' ? 'success' : 'failed', attempts: [{ status: 'failed', reason: { interrupted: 'interrupted', error: 'fatal-error' }[ends] }],
    metrics: { modelCallCount: calls, models: models.map(([modelName, callCount]) => ({ modelName, callCount })) },
  };
  for (let at = 0; at < summaries; at++) summarize(dir, said, 'run' + at);
  writeFileSync(join(dir, 'haiku.jsonl'), '');
  Object.assign(process.env, { MIDSCENE_MODEL_NAME: model, MSQA_STAGE: stage, MSQA_HASH: createHash('sha256').update(source).digest('hex') });
  Object.assign(world, { claude: false, calls: 0 });
  let expected: Json;
  try {
    await child.proveStage(pack, dir, asked);
    const { kind } = JSON.parse(readFileSync(join(dir, 'stage-proof.json'), 'utf8'));
    expected = { tag: 'Proven', value: { kind: { visual: 'Visual', execution: 'Execution', 'agent-visual': 'AgentVisual', triage: 'Triage' }[kind as string], needs_agent_runs: world.claude, calls: long(world.calls) } };
  } catch (error) {
    expected = { tag: flaw(error, [[/^no summary$/, 'NoSummary'], [/^several summaries$/, 'SeveralSummaries'], [/is not a pass of/, 'NotPassed'], [/were not all on/, 'OtherCalls'], [/^triage: /, 'NoTriagePlan'],
      [/another model than/, 'OtherMetric'], [/^no Midscene model call and .* has no deterministic plan$/, 'NoPlan']]) };
  }
  emit('prove_stage', {
    summaries, path: text(path), asked_path: text(asked), status: name(ends), model: text(model), stage: text(stage), has_plan: hasPlan,
    calls: maybe(calls, long), models: models.map(([it, count]) => ({ name: text(it), calls: maybe(count, long) })),
  }, expected);
}
const good: Stage = { calls: 3, models: [[LUNA, 3]] };
for (const summaries of [0, 1, 2]) await stage({ ...good, summaries });
for (const ends of ['failed', 'error', 'interrupted']) await stage({ ...good, ends });
await stage({ ...good, path: 'cases/b.yaml' });
await stage({ ...good, asked: 'cases/b.yaml', path: 'cases/b.yaml' });
for (const model of [LUNA, LITE, OPUS, TRIAGE]) for (const hasPlan of [false, true]) {
  for (const [calls, models] of [
    [undefined, []], [2, [[model, 2]]], [1, [[model, 1], [model, 1]]], [1, [['other', 1]]], [0, [[model, 0], ['other']]],
  ] as [number | undefined, [string, number?][]][]) await stage({ model, hasPlan, calls, models });
  if (hasPlan) await stage({ model, hasPlan, stage: 'small' });
}
await stage({ calls: 1, models: [[LUNA, 9007199254740991]] });
await stage({ calls: -1, models: [[LUNA, -5]] });
await stage({ calls: 2 });
await stage({ models: [[LUNA, 1]] });
await stage({ model: '', hasPlan: true });

// ---- The local scenarios
const SCENARIOS = ['invitation-shared', 'invitation-auto', 'invitation-multiple', 'invitation-cold', 'refused', 'client', 'admin', 'reader'].map((it) => `cases/local/${it}.ts`);
const MODES = new Map<string, string>(SCENARIOS.map((path) => [path, invitations.invitationOf(path).mode]));
const keysOf = (path: string): string[] => invitations.checkpoints(MODES.get(path)).steps;
for (const path of [...SCENARIOS, 'cases/local/other.ts', 'cases/a.yaml', '', 'cases/local/admin.ts ']) emit('invitation_steps', text(path), invitations.invitationOf(path) ? keysOf(path).map(text) : null);

function finishes(path: string, stderr: string, over: { code?: number | null; stopped?: string; clean?: boolean } = {}) {
  const outcome = { code: 0, clean: true, ...over, stderr };
  const input = {
    path: text(path), lines: stderr.split(/\r?\n/).map(text), code: maybe(outcome.code, long), stopped: maybe(outcome.stopped, name), is_clean: outcome.clean,
  };
  let run: Json;
  try {
    run = invitations.result({ casePath: path, queuedAt: '2026-12-16T10:00:00.000Z' }, outcome);
  } catch {
    return emit('invitation_end', input, null);
  }
  emit('invitation_end', input, {
    status: name(run.status), steps: run.steps.map((it: Json) => it.status === 'passed'), is_blocked: run.blocked === true,
    flaw: run.error === undefined ? null : run.error === outcome.stopped ? 'Stopped' : /^Proces local/.test(run.error) ? 'LeftRunning' : 'Unproved',
  });
}
const marks = (path: string) => keysOf(path).map((key) => `invitation:${MODES.get(path)}:${key}`);
for (const path of SCENARIOS) finishes(path, marks(path).join('\n'));
finishes(SCENARIOS[0], ['noise', ...marks(SCENARIOS[0]).slice(0, -1), ' ' + marks(SCENARIOS[0]).at(-1)].join('\r\n'));
const [shared, , , , , client] = SCENARIOS;
const full = marks(client);
for (const lines of [[], full.slice(1), [...full, full[2]], [full[1], full[0], full[2]], [full[0], full[0], full[2]], [...full, 'invitation:'], [full[0], 'invitation:client:', full[2]], marks(shared), full.map((it) => it + ' '), ['x' + full[0], ...full]]) finishes(client, lines.join('\n'));
for (const code of [0, 1, null]) for (const stopped of [undefined, 'aborted', 'timeout']) finishes(client, full.join('\n'), { code, stopped });
for (const code of [0, 1]) for (const stopped of [undefined, 'aborted', 'timeout']) finishes(client, full.slice(0, 2).join('\n'), { code, stopped, clean: false });
finishes(client, full.join('\n'), { clean: false });
finishes('cases/local/other.ts', full.join('\n'));

// 17-20. The screenshots and the films
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const WEBM = Buffer.from('1a45dfa3', 'hex');
const id = () => randomBytes(16).toString('hex');
const local = (run: object, tmp: string, keys: string[], clean = true): { run: Json; steps: Json[]; films: string[] } => {
  const [dir, runId] = [fresh(), id()];
  const done = localMedia({ id: runId, casePath: 'cases/local/admin.ts', status: 'failed', ...run }, dir, tmp, keys, clean);
  const films = join(dir, 'runs', runId, 'video');
  // Only the summary names the screenshots of the steps.
  const { projects: [{ cases: [{ steps }] }] } = JSON.parse(readFileSync(join(dir, 'runs', runId, 'test-results', done.midsceneId, 'summary.json'), 'utf8'));
  return { run: done, steps, films: existsSync(films) ? readdirSync(films).filter((it) => it !== '.complete') : [] };
};
for (const it of [HEX.slice(0, 32), 'f'.repeat(32), HEX.slice(0, 31), HEX.slice(0, 33), HEX.slice(0, 32).toUpperCase(), 'g' + HEX.slice(0, 31), '', '../' + HEX.slice(0, 29), HEX.slice(0, 31) + '\n', 'ă' + HEX.slice(0, 30)]) {
  let expected = true;
  try {
    localMedia({ id: it, casePath: '', status: 'failed' }, fresh(), fresh(), [], true);
  } catch (error) {
    expected = flaw(error, [[/^ID local/, false]]);
  }
  emit('is_media_id', text(it), expected);
}
type Kept = { kind: 'Shot' | 'Film'; file?: string; content?: Buffer; size?: number; clean?: boolean; as?: 'link' | 'directory' | 'missing' | 'linked' };
function keeps({ kind, file = kind === 'Shot' ? 'key.png' : HEX.slice(0, 32) + '.webm', content = kind === 'Shot' ? PNG : WEBM, size, clean = true, as }: Kept) {
  const tmp = fresh();
  const folder = join(tmp, kind === 'Shot' ? 'shots' : 'video');
  const actual = as === 'linked' ? join(tmp, 'actual') : folder;
  mkdirSync(actual);
  if (as === 'linked') symlinkSync(actual, folder);
  const path = join(folder, file);
  if (as === 'link') {
    writeFileSync(join(tmp, 'target'), content);
    symlinkSync(join(tmp, 'target'), path);
  } else if (as === 'directory') mkdirSync(path);
  else if (as !== 'missing') writeFileSync(path, content);
  if (size !== undefined) truncateSync(path, size);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const { steps, films } = local({ steps: [{ name: 'a', status: 'passed' }] }, tmp, ['key'], clean);
  emit('accepts_media', {
    kind, is_clean: clean, name: text(file), is_file: !!entry?.isFile(), size: long(entry?.isFile() ? entry.size : 0), is_real: !!entry && realpathSync(path) === path,
    head: bytes(entry?.isFile() ? readFileSync(path).subarray(0, 64) : Buffer.alloc(0)),
  }, kind === 'Shot' ? 'uiContext' in steps[0] : films.length === 1);
}
for (const kind of ['Shot', 'Film'] as const) {
  for (const clean of [true, false]) keeps({ kind, clean });
  for (const as of ['link', 'directory', 'linked'] as const) keeps({ kind, as });
  const whole = kind === 'Shot' ? PNG : WEBM;
  for (const content of [Buffer.alloc(0), whole.subarray(0, whole.length - 1), Buffer.concat([whole, Buffer.from('more')]), Buffer.concat([Buffer.from([0]), whole]), kind === 'Shot' ? WEBM : PNG]) keeps({ kind, content });
  for (const size of [64 * 1024 * 1024, 64 * 1024 * 1024 + 1]) keeps({ kind, size });
}
keeps({ kind: 'Shot', as: 'missing' });
for (const file of ['page@' + HEX.slice(0, 32) + '.webm', 'page@page@' + HEX.slice(0, 32) + '.webm', 'Page@' + HEX.slice(0, 32) + '.webm', HEX.slice(0, 31) + '.webm', HEX.slice(0, 33) + '.webm', HEX.slice(0, 32).toUpperCase() + '.webm', HEX.slice(0, 32) + '.WEBM', HEX.slice(0, 32) + '.webm2', HEX.slice(0, 32) + 'xwebm', 'page@.webm', 'g' + HEX.slice(1, 32) + '.webm', HEX.slice(0, 32) + '.webm\n']) keeps({ kind: 'Film', file });

function shots(steps: string[], count: number) {
  const tmp = fresh();
  mkdirSync(join(tmp, 'shots'));
  const keys = Array.from({ length: count }, (_, at) => 'k' + at);
  const names = new Map(['failure', ...keys].map((key) => {
    const image = Buffer.concat([PNG, Buffer.from(key)]);
    writeFileSync(join(tmp, 'shots', key + '.png'), image);
    return [createHash('sha256').update(image).digest('hex'), key];
  }));
  const kept = local({ steps: steps.map((status) => ({ name: 'a', status })) }, tmp, keys).steps;
  emit('shot_names', { statuses: steps.map(text), keys: count }, kept.map((it: Json, at: number) => {
    const file = it.uiContext?.screenshot.path.replace(/^.*\/|\.png$/g, '');
    if (file === undefined) return 'Missing';
    const key = names.get(file);
    if (key !== 'failure' && key !== 'k' + at) throw new Error('a screenshot of another step');
    return key === 'failure' ? 'Failure' : 'Own';
  }));
}
for (const steps of [[], ['passed'], ['failed'], ['error'], ['Failed', ''], ['passed', 'passed', 'failed'], ['failed', 'passed']]) for (const count of [0, 2]) shots(steps, count);

function lacks(casePath: string, status: string, films: number, keys: number, shown: boolean[]) {
  const tmp = fresh();
  for (const folder of ['shots', 'video']) mkdirSync(join(tmp, folder));
  for (let at = 0; at < films; at++) writeFileSync(join(tmp, 'video', id() + '.webm'), WEBM);
  // A step without a key of its own looks for `undefined.png`.
  const names = Array.from({ length: keys }, (_, at) => 'k' + at);
  shown.forEach((is, at) => { if (is) writeFileSync(join(tmp, 'shots', names[at] + '.png'), PNG); });
  const { run } = local({ casePath, status, steps: shown.map(() => ({ name: 'a', status: 'passed' })) }, tmp, names);
  emit('lacks_media', { path: text(casePath), status: name(status), films, keys, have_shots: shown }, run.error !== undefined);
}
for (const path of ['cases/local/invitation-cold.ts', 'cases/local/invitation-shared.ts', 'cases/local/admin.ts', 'invitation-cold.ts', 'a/invitation-cold.tsx']) for (const films of [0, 1, 2, 3]) lacks(path, 'passed', films, 2, [true, true]);
for (const status of ['failed', 'error', 'interrupted']) lacks('cases/local/admin.ts', status, 0, 2, []);
for (const shown of [[], [true], [true, false], [false, true], [true, true, true]]) lacks('cases/local/admin.ts', 'passed', 1, 2, shown);
lacks('cases/local/admin.ts', 'passed', 1, 0, []);

// ---- The answer about a batch
const STATUSES = ['queued', 'running', 'passed', 'failed', 'error', 'interrupted'];
const REVIEWERS = ['one', 'two', 'three'];
const HELD = 'https://held.example';
type Row = { id: string; casePath: string; status: string; target: string; blocked?: boolean; requiredReviewModels?: string[] };
const row = (status: string, requiredReviewModels?: string[]): Row => ({ id: 'run', casePath: CASE, status, target: 'https://free.example', requiredReviewModels });
const asked = STATUSES.flatMap((status) => [undefined, [], ['one'], REVIEWERS].map((models) => row(status, models)));
for (const runs of [[], asked, ...many(6, () => [pick(asked), pick(asked)])]) emit('asks_reviews', runs.map((it) => ({ status: name(it.status), required: it.requiredReviewModels?.length ?? 0 })), runs.map((it) => api.requiredOf(it) !== undefined));

type Opinion = { id: number; runId: string; model: string; status: string; requestedAt: string };
async function batch(rows: { run: Row; opinions?: [string, string][] }[], offset = 0) {
  const runs = rows.map(({ run }, at) => ({ ...run, id: 'r' + at, steps: [] }));
  const reviews = new Map<string, Opinion[]>(rows.map(({ opinions = [] }, at) => ['r' + at, opinions.map(([model, status], index) => ({ id: index + 1, runId: 'r' + at, model, status, requestedAt: '2026-12-16T10:00:00.000Z' }))]));
  const held = (target: string) => target === HELD;
  const state = { store: { batch: () => runs, reviews: () => reviews, isBlocked: held, list: () => runs }, cases: () => [] };
  const said = JSON.parse(new TextDecoder().decode(api.status(state, 'batch', offset).body.body));
  const facts = runs.map((run) => {
    const required: string[] = run.requiredReviewModels ?? [];
    const opinions = reviews.get(run.id)!;
    return {
      status: name(run.status), required: required.length, review: STATE[reviewState(opinions, api.requiredOf(run)) as keyof typeof STATE],
      answers: required.length ? requiredAnswers(required, opinions) : 0, is_blocked: !!run.blocked, is_target_held: held(run.target),
    };
  });
  emit('batch_status', { runs: facts, offset: long(offset) }, {
    counts: Object.fromEntries(STATUSES.map((it) => [it, long(said.counts[it])])),
    reviews: { unasked: long(said.reviews.none), pending: long(said.reviews.pending), attention: long(said.reviews.attention), validated: long(said.reviews.validated) },
    unverified: long(said.unverified), is_done: said.done, is_stopped_unverified: said.stoppedUnverified, is_blocked: said.blocked,
    failures: said.failures.map((it: Json) => long(Number(/r(\d+)$/.exec(it.url)![1]))), next_offset: maybe(said.nextOffset, long),
  });
}
const STATE = { none: 'Unasked', pending: 'Pending', attention: 'Attention', validated: 'Validated' };
for (const status of STATUSES) {
  await batch([{ run: row(status) }]);
  await batch([{ run: row(status, ['one', 'two']), opinions: [['one', 'confirmed']] }]);
  await batch([{ run: { ...row(status), target: HELD } }]);
  await batch([{ run: { ...row(status), blocked: true } }]);
}
for (const status of ['queued', 'running', 'confirmed', 'disputed', 'unclear', 'error']) {
  await batch([{ run: row('error', ['one', 'two']), opinions: [['one', 'confirmed'], ['two', status]] }]);
}
for (const [count, offset] of [[19, 0], [20, 0], [21, 0], [40, 20], [41, 20], [41, 40], [41, 41], [3, 1], [3, 2], [3, 3], [3, 9007199254740991]]) await batch(Array.from({ length: count }, (_, at) => ({ run: row(['failed', 'error', 'interrupted'][at % 3]) })), offset);
for (let i = 0; i < 8; i++) {
  await batch([{ run: row(pick(STATUSES)) }, ...many(7, () => ({
    run: { ...row(pick(STATUSES), pick([undefined, [], ['one'], REVIEWERS])), target: chance(0.1) ? HELD : 'https://free.example', blocked: chance(0.05) || undefined },
    opinions: many(4, (): [string, string] => [pick(REVIEWERS), pick(['queued', 'running', 'confirmed', 'confirmed', 'disputed', 'unclear', 'error'])]),
  }))], pick([0, 0, 1, 2]));
}
// 2. The step that a batch names is the first one that failed.
for (const steps of [[], ['passed'], ['failed'], ['error'], ['passed', 'skipped', 'error', 'failed'], ['passed', 'failed', 'error'], ['Failed', 'errors', ''], ['passed', 'passed', 'passed', 'failed'], ['success', 'interrupted'], ['running', 'error']]) {
  const run = { ...row('failed'), steps: steps.map((status, at) => ({ name: 's' + at, status })) };
  const state = { store: { batch: () => [run], reviews: () => new Map(), isBlocked: () => false, list: () => [run] }, cases: () => [] };
  const { step } = JSON.parse(new TextDecoder().decode(api.status(state, 'batch', 0).body.body)).failures[0];
  emit('first_failed', steps.map(text), maybe(step, (it: string) => long(Number(it.slice(1)))));
}

// ---- What the pages say
// 23. The database checks
type Shown = { name: string; status: string; input?: string };
const CHECK = JSON.stringify({ index: 0, raw: { check: { cube: 'a' } } });
const OTHER = JSON.stringify({ index: 0, raw: { check: { cube: 'a' }, see: 'b' } });
function database(verifyDb: boolean | undefined, status: string, steps: Shown[]) {
  const run = { verifyDb, status };
  const said: string = views.dbSummary(run, steps);
  const count = /\d+/.exec(said)?.[0];
  const mode = said.startsWith('Oprite') ? (count ? { tag: 'OffSkipped', value: long(Number(count)) } : { tag: 'Off' })
    : count ? { tag: 'On', value: long(Number(count)) } : { tag: said === 'Pornite' ? 'OnSoFar' : 'OnWithoutSteps' };
  emit('db_summary', { verify_db: verifyDb ?? null, status: name(status), steps: steps.map((it) => ({ name: text(it.name), status: text(it.status), is_check: it.input === CHECK })) }, {
    mode, steps: steps.map((it) => { const { db } = views.describe(it); return !db ? 'Other' : views.dbSkipped(run, it, db) ? 'Skipped' : 'Check'; }),
  });
}
for (const verifyDb of [undefined, true, false]) {
  if (verifyDb !== true) for (const status of STATUSES) database(verifyDb, status, []);
  for (const status of ['skipped', 'passed']) database(verifyDb, 'passed', [{ name: 'app.dbRowExists', status }, { name: 'beforeAll app.dbRowAbsent', status }, { name: 'a case: app.dbFieldEmpty', status }]);
  for (const input of [CHECK, OTHER, undefined]) database(verifyDb, 'running', [{ name: 'app.flowStep', status: 'skipped', input }, { name: 'app.browser', status: 'skipped', input }]);
}
for (const it of ['app.dbRowExists ', 'app.dbRowExists app.browser', ' app.dbRowExists', 'xapp.dbRowExists', 'app.dbRowExists2', '']) database(false, 'failed', [{ name: it, status: 'skipped' }, { name: it, status: 'Skipped' }]);
database(false, 'passed', Array.from({ length: 25 }, () => ({ name: 'app.dbRowExists', status: 'skipped' })));

// 24. The short form of an error
const plain = (it: string) => it.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
function short(step: string | undefined, run: string | undefined) {
  const said = views.errorSummary(step, run);
  const page: string = said === '' ? '' : said.text;
  const shown = [...page.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((it) => plain(it[1]));
  const rest = /<pre>([\s\S]*)<\/pre>/.exec(page);
  const all = rest ? plain(rest[1]) : shown.join('\n');
  const [a, b] = [(step ?? '').trim(), (run ?? '').trim()];
  const isCut = (it: string) => it.length > 180;
  const at = all.split('\n').findIndex((line, index) => index > 0 && (line.trim() === shown[1] || (isCut(shown[1] ?? '') && line.trim().slice(0, 180) + '…' === shown[1])));
  if ((at < 0) !== (shown.length < 2)) throw new Error('a line that is not in the text');
  emit('error_summary', { step: text(step ?? ''), run: text(run ?? '') }, {
    whole: all === '' ? 'Nothing' : all === a ? 'Step' : all === b ? 'Run' : 'Both', is_first_cut: isCut(shown[0] ?? ''),
    next: shown.length < 2 ? null : { at: long(at), is_cut: isCut(shown[1]) }, has_more: !!rest,
  });
}
const PAIRS: [string?, string?][] = [
  [], ['a'], [undefined, 'a'], ['a', 'a'], ['a', 'b'], ['a and more', 'a'], ['a and more', 'a an…'], ['a', 'a and more'], ['a', '…'], [undefined, '…'], ['a', 'a……'], ['a…', 'a…'], ['  a  ', '\n\ta '], [' ', '\u00a0\u2003'], ['b', 'a…'],
];
for (const [step, run] of PAIRS) short(step, run);
const FIRST = ['Expected the title', 'it got lost', 'GOT', 'got_it', 'unexpected', 'expected:', 'é' + 'got', '7got', 'got', 'nothing here'];
for (const first of FIRST) short(first + '\nsecond line\nthird', undefined);
for (const second of ['  got 3', 'EXPECTED 2', '    at run (a.ts:1)\n  got 3', '\n\n  ^\n got 3', '^\ngot', 'at got', '\tat got\nnone', '  att got', '\u00a0at got\nwas expected', '   ', ' ^ ^ got', 'nothing\ngot 3', 'got 3\r', '\r\ngot 3', '  at\n got', 'gotten']) short('Values differ\n' + second, undefined);
for (const size of [180, 181]) {
  short('a'.repeat(size), undefined);
  short('a'.repeat(size - 1) + '…', undefined);
  short('got\n' + 'b'.repeat(size - 1) + '…', undefined);
  short('got\n ' + 'b'.repeat(size) + '\nmore', undefined);
}
for (const size of [89, 90, 91]) short('😀'.repeat(size), undefined);
short('ă'.repeat(180), undefined);
short('ă'.repeat(181), undefined);
short('a'.repeat(180) + '…\ngot', undefined);
short('a'.repeat(181) + '\ngot', undefined);
short('got\nb', 'got\nb and more');
short('step\n  got 1', 'run\nexpected 2');

// 25. The health of the cases
const CASES = [undefined, ...STATUSES].flatMap((status) => [true, false].map((isQualified) => ({ status, isQualified })));
function healthOf(cases: typeof CASES) {
  const entries = cases.map((it, at) => ({ path: `c${at}`, isQualified: it.isQualified }));
  const history = new Map(cases.flatMap(({ status }, at) => (status ? [[`c${at}`, [{ status }]] as const] : [])));
  const sum = views.health({}, entries, history);
  emit('health', cases.map((it) => ({ last: maybe(it.status, name), is_qualified: it.isQualified })), {
    ...Object.fromEntries(['passed', 'failed', 'error', 'active', 'other'].map((it) => [it, long(sum[it])])),
    verdicts: entries.map((entry) => name(views.verdict({}, entry, history.get(entry.path)?.[0]))),
  });
}
healthOf([]);
healthOf(CASES);
for (let i = 0; i < 4; i++) healthOf(many(9, () => pick(CASES)));

console.error(written.size, JSON.stringify(counts));
process.exit(0);
