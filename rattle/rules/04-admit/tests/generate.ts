// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit f2fef83. The vectors are the
// reference and never follow the new code. To repeat it, extract that commit, link node_modules, copy the installed binary,
// then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/04-admit/tests/generate.ts <extracted dir> > vectors.jsonl
import { join } from 'node:path';
import {
  A, ADMIN, APP, ASTRA, B, BROKEN, CASES, EVAL, EVAL2, GLM, GONE, HAIKU, LUNA, MODELS, NESTED, OPUS, PLAIN, PORTED, ROLE, rules, SHORT, TRIAGE, VISUAL, type Api, type Asked, type Console, type World,
} from './replay.ts';

const old = process.argv[2];
const RULES = rules(Object.assign({}, ...await Promise.all(['automation-api', 'http', 'mcp-client', 'store'].map((file) => import(join(old, 'console', file + '.ts'))))) as Api);

// A fixed seed: the same commit gives the same file.
let seed = 20261226;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
const chance = (p: number) => random() < p;
const some = <T>(items: readonly T[], p = 0.5) => items.filter(() => chance(p));
async function write<K extends keyof typeof RULES>(rule: K, ...input: Parameters<(typeof RULES)[K]>) {
  // The rule sees what the test will read back: null stands for undefined in the arguments, but not inside them.
  const read = JSON.parse(JSON.stringify(input)) as unknown[];
  const expected = await (RULES[rule] as (...args: any[]) => unknown)(...read.map((it) => it ?? undefined));
  console.log(JSON.stringify({ rule, input, expected: expected ?? null }));
}

// ---- The histories of a case
type Runs = NonNullable<World['runs']>;
const at = (minute: number) => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
const run = (casePath: string, name: string, minute: number, over: Partial<Runs[number]> = {}): Runs[number] => ({
  id: `${name}-${casePath.replace(/\W/g, '')}`, casePath, queuedAt: at(minute), startedAt: at(minute), endedAt: at(minute + 1), target: APP, verifyDb: true, ...over,
});
const large = (path: string, over = {}) => run(path, 'large', 0, { stage: 'large', model: OPUS, actualModel: OPUS, ...over });
const small = (path: string, over = {}) => run(path, 'small', 2, { stage: 'small', model: LUNA, actualModel: LUNA, ...over });
const e2e = (path: string, over = {}) => run(path, 'e2e', 4, { engine: 'playwright', ...over });
const waiting = { startedAt: undefined, endedAt: undefined, status: 'queued' } as const;
const HISTORIES: Record<string, (path: string) => Runs> = {
  none: () => [], large: (path) => [large(path)], ready: (path) => [large(path), small(path)], done: (path) => [large(path), small(path), e2e(path)],
  failed: (path) => [large(path, { status: 'failed' })], other: (path) => [large(path, { hash: 'b'.repeat(64) }), small(path, { hash: 'b'.repeat(64) })],
  waiting: (path) => [large(path, waiting)], pending: (path) => [large(path), small(path), e2e(path, waiting)], // One run works on a target at a time.
  working: (path) => [large(path), small(path), e2e(path, { status: 'running', endedAt: undefined, target: 'https://' + path })],
  pendingOther: (path) => [large(path), small(path), e2e(path, { ...waiting, hash: 'b'.repeat(64) })], chain: (path) => [large(path, { ...waiting, mode: 'full', chain: { smallModel: LUNA, playwright: true } })],
  chained: (path) => [large(path), small(path), e2e(path, { ...waiting, mode: 'full', chain: { smallModel: LUNA, playwright: true }, continuedFrom: 'x', batchId: 'other' })],
};
const base: World = {};
const past = (history: keyof typeof HISTORIES, ...paths: string[]) => ({ ...base, runs: paths.flatMap(HISTORIES[history]) });

// ---- Requests
type Fields = Record<string, string | string[] | undefined>;
const listed = (fields: Fields) => Object.entries(fields).flatMap(([name, value]) => value === undefined ? [] : [value].flat().map((one): [string, string] => [name, one]));
const ID = '0123abcd-0123-4567-89ab-0123456789ab';
const launch = (fields: Fields, client?: string, at = '/runs'): Asked => ({ at, fields: listed({ requestId: ID, model: 'auto', target: APP, casePath: A, ...fields }), ...(client !== undefined && { client }) });
const post = (at: string, fields: Fields, client?: string): Asked => ({ at, fields: listed(fields), ...(client !== undefined && { client }) });

// Each field of a launch, on its own and against the modes.
const NONE: Fields = {};
const FIELDS: Record<string, (string | string[] | undefined)[]> = {
  requestId: [undefined, '', ID.toUpperCase(), ID + '\n', ID.slice(1), ID.replaceAll('-', ''), [ID, ID], ID.replace('0', 'g'), ID.replace('-', '0').replace('d0', '-d'), '0123abcd-0123-4567-89ab-0123456789ab0', '`'.repeat(8) + ID.slice(8), ':'.repeat(8) + ID.slice(8)],
  model: [undefined, '', 'auto', 'Auto', LUNA, OPUS, 'unknown', ['auto', 'auto'], [LUNA, OPUS]],
  target: [undefined, '', APP, 'https://other.example', 'https://unknown.example', [APP, APP], 'portal-local'],
  verifyDb: [undefined, 'true', 'false', '', 'TRUE', '1', ['true', 'true'], ['true', 'false']],
  mode: [undefined, 'large', 'small', 'full', 'playwright', '', 'Full', 'auto', ['large', 'large'], ['full', 'small']],
  engine: [undefined, 'playwright', '', 'midscene', ['playwright', 'playwright'], ['playwright', '']],
  playwrightAll: [undefined, '1', '0', '', ['1', '1']],
  parentId: [undefined, 'large-casesayaml', 'missing', '', ['large-casesayaml', 'large-casesayaml']],
  extra: [undefined, 'x', ''],
  casePath: [undefined, A, [A, A], [A, B], [A, B, VISUAL], GONE, [A, GONE], BROKEN, '', PLAIN, [PLAIN, A]],
};
for (const [name, values] of Object.entries(FIELDS)) for (const value of values) for (const over of [NONE, { mode: 'full', verifyDb: 'true' }, { engine: 'playwright' }]) await write('ask', past('ready', A, B, VISUAL), [launch({ ...over, [name]: value })]);
await write('ask', { ...base, targets: [] }, [launch({}), launch({ extra: 'x', requestId: '' }), { at: '/runs/x/rerun' }]);
await write('ask', { ...base, models: [] }, [launch({}), launch({ casePath: EVAL }), launch({ casePath: ADMIN }), launch({ casePath: PLAIN })]);
for (const client of ['stdio', '', 'Stdio', 'web']) for (const mode of [undefined, 'large', 'odd']) await write('ask', base, [launch({ mode }, client)]);
for (const client of [undefined, 'stdio']) await write('ask', past('ready', A), [launch({ mode: 'large' }, client, '/runs/large-casesayaml/rerun'), launch({}, client, '/runs/large-casesayaml/rerun')]);

// Every pair of fields at once: which refusal comes first.
for (let i = 0; i < 260; i++) {
  const fields = Object.fromEntries(some(Object.keys(FIELDS), 0.3).map((name) => [name, pick(FIELDS[name])]));
  const usual = pick<Fields>([NONE, { mode: 'full', verifyDb: 'true' }, { mode: 'small' }, { engine: 'playwright' }, { engine: 'playwright', playwrightAll: '1', casePath: undefined }]);
  await write('ask', past(pick(Object.keys(HISTORIES)), ...some([A, B, VISUAL], 0.7)), [launch({ ...usual, ...fields }, chance(0.1) ? 'stdio' : undefined, chance(0.15) ? '/runs/large-casesayaml/rerun' : '/runs')]);
}

// Each kind of case in each way to launch it, on each history.
const WAYS: Fields[] = [NONE, { verifyDb: 'false' }, { mode: 'large' }, { mode: 'small' }, { mode: 'full', verifyDb: 'true' }, { mode: 'playwright', verifyDb: 'true' }, { engine: 'playwright' }, { model: LUNA }, { model: OPUS }, { model: TRIAGE }, { target: '' }];
for (const way of WAYS) for (const casePath of [A, VISUAL, PLAIN, PORTED, EVAL, ADMIN, NESTED, SHORT, [ADMIN, ROLE], [ADMIN, A], [EVAL, EVAL2], [EVAL, A]]) await write('ask', past('large', ...[casePath].flat().filter((path) => path !== ADMIN && path !== ROLE)), [launch({ ...way, casePath })]);
for (const history of Object.keys(HISTORIES)) for (const way of WAYS) await write('ask', past(history, A), [launch(way)]);
for (const history of Object.keys(HISTORIES)) for (const way of WAYS.slice(2, 7)) await write('ask', past(history, B), [launch({ ...way, casePath: [A, B] })]);
for (const history of Object.keys(HISTORIES)) await write('ask', past(history, A), [launch({ engine: 'playwright', playwrightAll: '1', casePath: undefined })]);
for (let i = 0; i < 30; i++) {
  const world = { ...base, runs: [A, B, VISUAL, NESTED, BROKEN, PLAIN].flatMap((path) => HISTORIES[pick(['ready', 'ready', 'done', ...Object.keys(HISTORIES)])](path)) };
  await write('ask', { ...world, useless: some([A, B, NESTED], 0.15), groups: Object.fromEntries(some([A, B, NESTED], 0.15).map((path) => [path, { zone: pick(['Arhivă', 'Z']), group: '' }])) }, [launch({ engine: 'playwright', playwrightAll: '1', casePath: undefined })]);
}

// Marked or archived cases: by hand, by a tag, or moved out of the archive.
const TAGGED = CASES.map((entry) => ({ ...entry, tags: ['zona:Arhivă'] }));
const SHELVES: World[] = [{ useless: [A, ADMIN, EVAL, VISUAL] }, { groups: { [A]: { zone: 'Arhivă', group: 'G' }, [ADMIN]: { zone: 'Arhivă', group: '' }, [VISUAL]: { zone: 'Arhivă', group: '' } } }, { cases: TAGGED }, { cases: TAGGED, groups: { [A]: { zone: 'Z', group: '' } } }, { cases: TAGGED, useless: [A] }];
for (const shelf of SHELVES) for (const casePath of [A, VISUAL, ADMIN, [ADMIN, A], PORTED, EVAL]) for (const way of [NONE, { mode: 'large' }, { engine: 'playwright' }]) await write('ask', { ...past('ready', A), ...shelf }, [launch({ ...way, casePath })]);

// The settings choose the models.
for (const model of [undefined, LUNA, GLM, OPUS, ASTRA, HAIKU, TRIAGE, 'gone']) for (const way of [NONE, { model: LUNA }, { mode: 'full', verifyDb: 'true' }, { casePath: [A, PLAIN, PORTED, EVAL] }]) {
  await write('ask', { ...base, model }, [launch(way)]);
  await write('ask', { ...base, model: GLM, ...(model !== undefined && { caseModels: { [A]: model } }) }, [launch(way)]);
}
for (let i = 0; i < 60; i++) {
  const world: World = { ...past(pick(['none', 'large', 'ready']), A, VISUAL), models: some(MODELS, 0.6), model: pick([undefined, ...MODELS]), caseModels: Object.fromEntries(some([A, VISUAL, PLAIN, PORTED], 0.3).map((path) => [path, pick([...MODELS, 'gone'])])) };
  await write('ask', world, [launch({ ...pick(WAYS), casePath: pick([[A], [A, VISUAL], [PLAIN], [PORTED, PLAIN], [A, EVAL], [ADMIN, PLAIN]]) })]);
}

// Reruns: the parent's case, engine and checks.
const PARENTS: Runs = [large(A, { verifyDb: false }), small(A), e2e(A), large(B), { ...e2e(ADMIN), target: 'portal-local' }, run(PLAIN, 'plain', 1, { model: LUNA, verifyDb: undefined }), run(EVAL, 'eval', 1, { model: HAIKU, verifyDb: undefined }), run(GONE, 'gone', 1)];
for (const { id } of [...PARENTS, { id: 'missing' }]) for (const casePath of [A, ADMIN, PLAIN, EVAL, [A, B]]) for (const way of [NONE, { verifyDb: 'true' }, { engine: 'playwright' }]) {
  await write('ask', { ...base, runs: PARENTS }, [launch({ ...way, casePath }, undefined, chance(0.5) ? '/runs' : `/runs/${id}/rerun`), launch({ ...way, casePath, parentId: id })]);
}
for (const parentId of ['large-casesayaml', 'small-casesayaml', '', ['small-casesayaml', 'small-casesayaml'], 'missing']) await write('ask', { ...base, runs: PARENTS }, [launch({ parentId }, undefined, '/runs/small-casesayaml/rerun')]);
for (const id of ['large-casesayaml', 'missing', 'wait', 'work']) for (const targets of [[APP], []]) await write('ask', { ...base, targets, runs: [...PARENTS, run(A, 'x', 1, { id: 'wait', status: 'queued' }), run(A, 'x', 1, { id: 'work', status: 'running' }), run(A, 'x', 1, { id: 'odd', status: 'odd' as 'passed' })] }, [{ at: `/runs/${id}/rerun` }, { at: '/runs/odd/rerun' }]);

// The same request again: the same choices, then other ones.
const CHANGES: Fields[] = [NONE, { model: OPUS }, { model: LUNA }, { target: '' }, { target: 'https://other.example' }, { verifyDb: 'true' }, { verifyDb: 'false' }, { casePath: B }, { casePath: [A, B] }, { casePath: EVAL }, { casePath: [EVAL, A] }, { parentId: 'large-casesayaml' }, { mode: 'large' }, { mode: 'full', verifyDb: 'true' }, { engine: 'playwright' }];
for (const first of CHANGES) for (const second of CHANGES) if (first === second || chance(0.55)) await write('ask', past(first.engine ? 'ready' : 'large', A), [launch(first), launch(second)]);
for (const change of [{ hash: 'b'.repeat(64) }, { verifyDb: undefined }, { target: undefined }, { stage: undefined }, { model: ASTRA }, { chain: { smallModel: GLM, playwright: true } }, { chain: undefined }, { mode: undefined }, { continuedFrom: 'x' }, { status: 'passed' as const }, {}]) {
  const stored = { ...large(A, { ...waiting, batchId: ID, mode: 'full', chain: { smallModel: LUNA, playwright: true }, ...change }), id: 'e00e5b4ce7bb0a2a0c5c4cd7b5a62f9b' };
  // The id a launch gives this case, and another one.
  for (const id of [(await import('node:crypto')).createHash('sha256').update(`${ID}\n${A}`).digest('hex').slice(0, 32), stored.id]) await write('ask', { ...base, runs: [{ ...stored, id }] }, [launch({ mode: 'full', verifyDb: 'true' })]);
}

// Lost reviewers, the case's or everyone's.
for (const [reviewers, caseReviewers] of [[['gone'], {}], [['fable'], {}], [['fable', 'gone'], {}], [[], { [A]: ['gone'] }], [['gone'], { [A]: [] }], [['gone'], { [A]: ['fable'] }], [['gone'], { [B]: ['fable'] }]] as [string[], Record<string, string[]>][]) {
  for (const casePath of [A, [B, A], EVAL, ADMIN, [ADMIN, EVAL, PLAIN]]) await write('ask', { ...base, reviewers, caseReviewers }, [launch({ casePath })]);
}

// The plan of a case as a file.
for (const history of Object.keys(HISTORIES)) await write('ask', past(history, A), [{ at: '/cases/playwright?case=' + A }]);
for (const path of [B, VISUAL, PLAIN, PORTED, EVAL, ADMIN, BROKEN, GONE, SHORT]) await write('ask', past('ready', ...CASES.map((entry) => entry.path)), [{ at: '/cases/playwright?case=' + path }]);
for (const shelf of SHELVES) await write('ask', { ...past('ready', A), ...shelf }, [{ at: '/cases/playwright?case=' + A }]);
await write('ask', base, [{ at: '/cases/playwright' }]);

// ---- The small forms of the run list
const BLOCKED: World = { ...base, runs: [run(A, 'b1', 1, { id: 'b1', status: 'error', blocked: true }), run(ADMIN, 'b2', 2, { id: 'b2', status: 'error', blocked: true, target: 'portal-local' })] };
for (const target of [undefined, '', APP, 'https://unknown.example', 'portal-local', [APP, APP]]) for (const runId of [undefined, 'b1', 'b2', '', 'x', ['b1', 'b1']]) await write('ask', BLOCKED, [post('/runs/unblock', { target, runId })]);
for (const archiveKey of [undefined, '', 'a'.repeat(64), '09af'.repeat(16), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 'a'.repeat(64) + '\n', ['a'.repeat(64), 'a'.repeat(64)]]) await write('ask', past('ready', A), [post('/runs/archive', { archiveKey })]);
for (const batchId of [undefined, '', 'x', 'lot', ['lot', 'lot']]) await write('ask', { ...base, runs: [large(A, { ...waiting, batchId: 'lot' })] }, [post('/runs/cancel', { batchId }), post('/runs/cancel', { batchId })]);

// ---- Reviews asked by hand
const FINISHED: World = { ...base, runs: [large(A, { status: 'failed' }), small(A), large(B, waiting), run(EVAL, 'eval', 1)] };
const IDS = ['large-casesayaml', 'small-casesayaml'];
const REVIEW: Record<string, (string | string[] | undefined)[]> = {
  runId: [undefined, IDS[0], IDS, [IDS[0], IDS[0]], 'missing', 'large-casesbyaml', 'eval-casesevaleyaml', '', Array.from({ length: 50 }, (_, n) => 'r' + n), Array.from({ length: 51 }, (_, n) => 'r' + n), Array.from({ length: 51 }, (_, n) => 'r' + n % 50), 'a b/c'],
  model: [undefined, 'fable', ['fable', 'fable'], ['fable', 'gpt-6-astra'], ['fable', 'unknown'], '', LUNA],
  detail: [undefined, '1', '', '0', ['1', '1']], archive: [undefined, '1', '', '0', ['1', '1'], ['1', '0']], extra: [undefined, 'x'],
};
for (const [name, values] of Object.entries(REVIEW)) for (const value of values) for (const over of [NONE, { detail: '1' }, { archive: '1' }, { runId: IDS }]) await write('ask', FINISHED, [post('/runs/review', { runId: IDS[0], model: 'fable', ...over, [name]: value })]);
for (let i = 0; i < 60; i++) await write('ask', FINISHED, [post('/runs/review', { runId: IDS[0], model: 'fable', ...Object.fromEntries(some(Object.keys(REVIEW), 0.5).map((name) => [name, pick(REVIEW[name])])) })]);

// ---- Settings
const SAVED: World = { ...base, model: GLM, caseModels: { [A]: LUNA, [GONE]: LUNA } };
const RUN_MODELS = [undefined, '', LUNA, GLM, OPUS, HAIKU, TRIAGE, ASTRA, 'unknown', [LUNA, LUNA]];
const REVIEWERS = [undefined, 'fable', ['fable', 'gpt-6-astra'], ['fable', 'fable'], 'unknown', ['unknown', 'unknown'], ['fable', 'unknown'], ''];
const SETTINGS: Record<string, (string | string[] | undefined)[]> = { intent: [undefined, 'auto-review', 'case-review', '', ['auto-review', 'auto-review']], runModel: RUN_MODELS, mode: [undefined, 'on', 'off', '', 'inherit', ['on', 'on'], ['on', 'off']], model: REVIEWERS, extra: [undefined, 'x'] };
for (const [name, values] of Object.entries(SETTINGS)) for (const value of values) for (const over of [NONE, { mode: 'on', model: 'fable' }, { runModel: LUNA }]) await write('ask', SAVED, [post('/settings', { intent: 'auto-review', ...over, [name]: value })]);
for (let i = 0; i < 70; i++) await write('ask', { ...SAVED, models: some(MODELS, 0.7) }, [post('/settings', { intent: 'auto-review', ...Object.fromEntries(some(Object.keys(SETTINGS), 0.5).map((name) => [name, pick(SETTINGS[name])])) }, chance(0.05) ? pick(['stdio', '']) : undefined)]);
const RULE: Record<string, (string | string[] | undefined)[]> = {
  intent: [undefined, 'case-review', 'auto-review', ['case-review', 'case-review']], casePath: [undefined, A, [A, A], [A, B], [A, PORTED], PORTED, EVAL, ADMIN, [A, EVAL], [ADMIN, EVAL], [EVAL, ADMIN], GONE, 'cases/never.yaml', [GONE, 'cases/never.yaml'], BROKEN, ''],
  runModel: RUN_MODELS, mode: [undefined, 'on', 'off', 'inherit', 'keep', '', 'On', ['on', 'on']], model: REVIEWERS, extra: [undefined, 'x'],
  back: [undefined, '/cases', '/cases?', '/cases?zone=Z&q=%20~!', '/cases?zone=\u0219', '/cases? x', '/cases/x', 'https://app.example/cases', '//cases', '', '/cases\n', '/cases?a\nb', '/cases?a\u007f', ['/cases', '/cases'], '/case'],
};
for (const [name, values] of Object.entries(RULE)) for (const value of values) for (const over of [{ mode: 'on', model: 'fable' }, { mode: 'inherit' }, { mode: 'keep', runModel: LUNA }, { mode: 'keep', runModel: '', casePath: GONE }]) await write('ask', SAVED, [post('/settings/case-review', { intent: 'case-review', casePath: A, ...over, [name]: value })]);
for (let i = 0; i < 120; i++) await write('ask', { ...SAVED, models: some(MODELS, 0.7) }, [post('/settings/case-review', { intent: 'case-review', mode: pick(['on', 'off', 'inherit', 'keep']), casePath: A, ...Object.fromEntries(some(Object.keys(RULE), 0.35).map((name) => [name, pick(RULE[name])])) }, chance(0.05) ? 'stdio' : undefined)]);

// ---- The adapter
const place = (zone: string, group: string) => ({ zone, group });
const LISTED: NonNullable<Console['cases']> = [
  { path: A, title: 'Șir de Probe', playwright: true, next: 'large', requiredModel: OPUS, ...place('Z', 'G') }, { path: B, playwright: true, next: 'playwright', requiredModel: LUNA, ...place('Z', 'H') },
  { path: VISUAL, playwright: false, next: 'small', requiredModel: LUNA, ...place('Z', 'G') }, { path: PLAIN, requiredModel: LUNA, ...place('Y', 'G') }, { path: PORTED, requiredModel: HAIKU, ...place('Arhivă', 'G') },
  { path: SHORT, playwright: true, next: 'complete', requiredModel: LUNA, ...place('Arhivă', 'H') }, { path: ADMIN, requiredModel: '', ...place('Y', 'L') }, { path: NESTED, playwright: true, next: 'complete', requiredModel: LUNA, ...place('Y', 'H') },
  { path: 'cases/none.yaml', requiredModel: '', ...place('W', 'G') },
];
const long = (length: number, zone = 'Z') => Array.from({ length }, (_, n) => ({ path: `cases/${n}.yaml`, zone: n % 10 === 9 ? 'Arhivă' : zone, group: n % 2 ? 'G' : '' }));
for (const offset of [undefined, 0, 1, 24, 25, 26, 50, 1000, -1, 0.5, Number.MAX_SAFE_INTEGER, 2 ** 53, -(2 ** 60)]) for (const cases of [LISTED, long(28), long(60)]) {
  await write('listCases', { cases }, { offset });
  await write('listCases', { cases }, { offset, q: 'cases' });
}
for (const offset of [undefined, 0, 7, -1, 1.5, 2 ** 53, -0]) for (const batchId of [ID, ID.toUpperCase(), '', 'x', ID + '\n', ID + '0']) await write('batchStatus', {}, { batchId, offset });
for (const zone of [undefined, 'Z', 'Y', 'Arhivă', 'arhivă', 'X', '', ' Z']) for (const group of [undefined, 'G', 'L', '', 'X']) for (const q of [undefined, '', ' ', 'probe', ' ȘIR ', 'y h', 'cases/e2e', 'none ', 'zzz']) if (chance(0.5)) await write('listCases', { cases: LISTED }, { zone, group, q });
for (const catalog of [200, 404, 500]) { await write('listCases', { cases: LISTED, catalog, target: null }, {}); await write('startBatch', { catalog }, { requestId: ID, all: true }); await write('caseReview', { cases: LISTED, catalog }, A); }
for (const path of [A, PORTED, GONE, '']) await write('caseReview', { cases: LISTED }, path);
for (const posted of [303, 409, 400, 403, 200, 500, 302]) { await write('caseCorrection', { posted }, 'cases/a b.yaml'); await write('startBatch', { cases: LISTED, posted }, { requestId: ID, cases: [A] }); await write('startBatch', { cases: LISTED, posted }, { requestId: ID, cases: [B], engine: 'playwright' }); }
for (const batch of [200, 404, 500, 303]) { await write('batchStatus', { batch }, { batchId: ID }); await write('startBatch', { cases: LISTED, batch }, { requestId: ID, cases: [A] }); }
for (const models of [[], [LUNA], [LUNA, OPUS]]) for (const engine of [undefined, 'playwright'] as const) await write('startBatch', { cases: LISTED, saved: { models, engine } }, { requestId: ID, cases: [A] });

type Selection = Parameters<(typeof RULES)['startBatch']>[1];
const CHOICES: Omit<Selection, 'requestId'>[] = [{}, { all: true }, { all: false }, { all: false, zone: 'Z' }, { all: true, zone: 'Z' }, { all: true, cases: [A] }, { zone: 'Z', cases: [A] }, { zone: 'Z' }, { zone: 'Y' }, { zone: 'Arhivă' }, { zone: 'X' }, { zone: '' }, { zone: ' ' }, { zone: '\u00a0' }, { zone: ' Z' },
  { zone: 'Z', group: 'G' }, { zone: 'Z', group: '' }, { zone: 'Z', group: 'X' }, { zone: 'Arhivă', group: 'H' }, { group: 'G' }, { group: 'G', all: true }, { group: 'G', cases: [A] }, { group: '', zone: '' }, { cases: [] }, { cases: [A] }, { cases: [B] }, { cases: [A, B] }, { cases: [B, B] }, { cases: [A, GONE] }, { cases: [GONE] },
  { cases: [B, SHORT] }, { cases: [VISUAL] }, { cases: [PLAIN] }, { cases: [B, VISUAL, A, PLAIN] }, { cases: [ADMIN] }, { cases: [ADMIN, B] }, { cases: [ADMIN, PLAIN] }, { cases: ['cases/none.yaml'] }, { cases: ['cases/none.yaml', A] }, { cases: [PLAIN, PORTED] }, { cases: [PLAIN] }];
for (const choice of CHOICES) {
  await write('startBatch', { cases: LISTED }, { requestId: ID, ...choice });
  await write('startBatch', { cases: LISTED }, { requestId: ID, engine: 'playwright', ...choice });
  await write('startBatch', { cases: LISTED }, { requestId: ID, model: pick([LUNA, OPUS, HAIKU, '', 'unknown']), ...choice });
}
for (const requestId of ['', 'x', ID.toUpperCase(), ID]) for (const engine of [undefined, 'playwright'] as const) for (const model of [undefined, LUNA, '']) for (const verifyDb of [undefined, true, false]) for (const target of [undefined, null, '']) if (chance(0.7)) await write('startBatch', { cases: LISTED, target }, { requestId, engine, model, verifyDb, cases: [B] });
for (let i = 0; i < 60; i++) {
  const cases = some(LISTED, 0.6);
  await write('startBatch', { cases }, { requestId: ID, ...pick([{ all: true }, { zone: pick(['Z', 'Y', 'Arhivă']) }, { cases: some(cases, 0.5).map(({ path }) => path) }]), ...(chance(0.4) && { engine: 'playwright' as const }), ...(chance(0.3) && { model: pick([LUNA, OPUS]) }) });
}

// The run a first launch leaves, stored for another version of its case or with one other choice, then the same launch again.
for (const [history, way] of [['none', NONE], ['none', { mode: 'large' }], ['large', NONE], ['none', { mode: 'full', verifyDb: 'true' }], ['ready', { engine: 'playwright' }], ['none', { casePath: PLAIN }]] as [keyof typeof HISTORIES, Fields][]) {
  const [{ runs: [sent] = [] }] = await RULES.ask(past(history, A), [launch(way)]) as { runs?: Runs }[];
  for (const change of [{}, { hash: 'b'.repeat(64) }, { hash: undefined }, { stage: 'small' as const }, { mode: 'small' as const }, { chain: { smallModel: GLM, playwright: true } }, { target: undefined }, { verifyDb: undefined }, { verifyDb: false }, { parentId: 'x' }]) {
    const world = past(history, A);
    await write('ask', { ...world, runs: [...world.runs, { ...sent, queuedAt: at(9), ...change }] }, [launch(way)]);
  }
}

// A full chain needs the models of both its stages.
for (const models of [[], [OPUS], [TRIAGE], [OPUS, TRIAGE], [ASTRA], [OPUS, HAIKU], [LUNA], [OPUS, LUNA], [OPUS, GLM]]) for (const casePath of [A, VISUAL, [A, VISUAL]]) for (const mode of ['full', 'large']) {
  await write('ask', { ...base, models }, [launch({ mode, verifyDb: 'true', casePath })]);
}
