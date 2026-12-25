// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit e736e80. The vectors are
// the reference and never follow the new code. The lots at the end came later, from the same commit; the lines before
// them did not change. To repeat it, extract that commit, link node_modules, copy the installed binary, put `export`
// before `function failed` in console/scheduler.ts, then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/02-queue/tests/generate.ts <extracted dir>/console > vectors.jsonl
import { join } from 'node:path';
import { rules, type Step } from './replay.ts';

const old = process.argv[2];
const store = await import(join(old, 'store.ts'));
const { reviewNext } = await import(join(old, 'reviews.ts'));
const { failed } = await import(join(old, 'scheduler.ts'));

const RealDate = Date;
const at = (time: number) => class extends RealDate {
  constructor() { super(time); }
};
const RULES = rules({
  ...store, reviewNext,
  elapsed: (run, end) => {
    globalThis.Date = at(end) as DateConstructor;
    try {
      const { durationMs } = failed(run, 'stop');
      return Number.isNaN(durationMs) ? null : durationMs;
    } finally {
      globalThis.Date = RealDate;
    }
  },
});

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
const range = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const times = (n: number, work: (i: number) => void) => { for (let i = 0; i < n; i++) work(i); };
// JSON has no -0, NaN or infinity, so they go as their IEEE-754 bits; the test turns them back into the numbers.
const exact = (_: string, value: unknown) => {
  if (typeof value !== 'number' || (Number.isFinite(value) && !Object.is(value, -0))) return value;
  const bits = Buffer.alloc(8);
  bits.writeDoubleBE(value);
  return { $bits: '0x' + bits.toString('hex') };
};
async function write<K extends keyof typeof RULES>(rule: K, ...input: Parameters<(typeof RULES)[K]>) {
  // The rule sees what the test will read back: null stands for undefined in the arguments, but not inside them.
  const read = JSON.parse(JSON.stringify(input, exact), (_, value) =>
    (typeof value === 'object' && value !== null && '$bits' in value ? Buffer.from(value.$bits.slice(2), 'hex').readDoubleBE() : value)) as unknown[];
  const expected = await (RULES[rule] as (...args: any[]) => unknown)(...read.map((it) => it ?? undefined));
  console.log(JSON.stringify({ rule, input, expected: expected ?? null }, exact));
}

const OPUS = 'claude-opus-5-5', LUNA = 'sub/gpt-5.6-luna', GLM = 'sub/glm-5.3-flash', ASTRA = 'sub/gpt-6-astra';
const REVIEWERS = ['fable', 'gpt-6-astra', OPUS];
const HASH = 'a'.repeat(64);
const LOCAL = 'portal-local', INVITATION = 'cases/local/admin.ts';
const CASES = ['cases/a.yaml', 'cases/b.yaml', 'cases/eval/e.yaml'];
const ENDED = ['passed', 'failed', 'error', 'interrupted'];
const minute = (n: number) => `2026-12-16T10:${String(n).padStart(2, '0')}:00.000Z`;
const queued = (id: string, n: number, over: object = {}): any => ({ id, casePath: CASES[0], title: `Caz ${id}`, status: 'queued', queuedAt: minute(n), ...over });
const saved = (): Step => ['settle', {
  ...(chance(0.3) && { model: pick([OPUS, LUNA]) }), reviews: some(REVIEWERS, 0.4),
  policies: chance(0.4) ? [[[pick(CASES.slice(0, 2))], { ...(chance(0.6) && { runModel: pick([OPUS, LUNA, 'm1']) }), ...(chance(0.6) && { reviews: some(REVIEWERS, 0.4) }) }]] : [],
}];

// ---- One batch: every field an entry may get wrong, and runs that only collide with an earlier one of the same batch
const chain = () => ({ smallModel: pick([LUNA, LUNA, GLM, OPUS]), playwright: chance(0.5) });
const staged = () => pick<() => object>([
  () => ({ stage: 'large', model: OPUS }), () => ({ stage: 'large', model: OPUS, mode: 'large' }), () => ({ stage: 'small', model: LUNA }),
  () => ({ stage: 'small', model: GLM, mode: 'small' }), () => ({ engine: 'playwright' }), () => ({ stage: 'large', model: OPUS, mode: 'full', chain: chain() }),
  () => ({ stage: 'large', model: OPUS, mode: 'full', chain: { smallModel: LUNA, playwright: true } }), () => ({ stage: 'large', model: OPUS, mode: 'large' }),
  () => pick([{ stage: 'large', model: LUNA }, { mode: 'large' }, { chain: chain() }, { engine: 'other' }]),
])();
const invited = (over: object = {}) => ({ casePath: INVITATION, target: LOCAL, engine: 'playwright', verifyDb: true, hash: HASH, ...over });
const entry = (id: string): any => queued(id, pick([1, 5, 5, 9]), pick<() => object>([
  () => ({ casePath: pick(CASES), ...(chance(0.5) && { model: pick([OPUS, LUNA, 'm1']) }) }),
  () => ({ casePath: pick(CASES.slice(0, 2)), hash: HASH, verifyDb: true, target: 't', ...staged() }),
  () => ({ casePath: CASES[0], hash: HASH, verifyDb: true, target: 't', ...staged() }),
  () => invited(),
])());
const past = (id: string, n: number, over: object) => queued(id, n, { status: 'passed', hash: HASH, verifyDb: true, startedAt: minute(n), endedAt: minute(n + 1), ...over });
const large = (n: number, over = {}) => past(`l${n}`, n, { stage: 'large', model: OPUS, actualModel: OPUS, ...over });
const small = (n: number, over = {}) => past(`s${n}`, n, { stage: 'small', model: LUNA, actualModel: LUNA, ...over });
const replay = (n: number, over = {}) => past(`p${n}`, n, { engine: 'playwright', ...over });
const HISTORIES = [[], [large(1)], [large(1), small(3)], [large(1), small(3), replay(6)], [large(1), small(3), large(6)], [large(1), small(3, { status: 'failed' })],
  [large(1), small(3), large(6), small(8)]];
for (const [at, over] of [{ target: 't' }, { engine: undefined }, { verifyDb: false }, { verifyDb: undefined }, { model: LUNA }, { stage: 'large' }, { mode: 'full' },
  { chain: chain() }, { recording: true }, { recording: false }, { hash: undefined }, { hash: '' }, { hash: 'A'.repeat(64) }, { hash: 'a'.repeat(63) }, { casePath: 'cases/local/other.ts' }, {}].entries()) {
  await write('enqueueBatch', at % 2 ? [['settle', { model: OPUS, reviews: ['fable'] }]] : [], [queued('ok', 1), queued('x', 2, invited(over))]);
}
for (let i = 0; i < 330; i++) {
  const before: Step[] = [saved(), ['import', pick(HISTORIES)]];
  if (chance(0.3)) before.push(['enqueue', [entry('old')]], ...(chance(0.5) ? [['claim', 't'] as Step] : []));
  const batch = range(pick([1, 2, 2, 3, 4]), (n) => entry(chance(0.06) ? 'n0' : chance(0.05) ? 'old' : `n${n}`));
  if (chance(0.08)) Object.assign(pick(batch), pick<object>([{ status: 'running' }, { status: 'passed' }, { continuedFrom: 'f' }, { hash: 'x' }, { casePath: 'cases/x/a.yaml' }]));
  await write('enqueueBatch', before, batch);
}

// ---- Recordings
const recording = (over: object = {}): any => queued('rec', 2, { casePath: 'cases/new.yaml', status: 'running', recording: true, verifyDb: true, target: 't', startedAt: minute(2), ...over });
for (const over of [{}, { status: 'queued' }, { recording: false }, { recording: undefined }, { verifyDb: false }, { target: undefined }, { target: '' }, { target: 7 }, { startedAt: undefined },
  { startedAt: 'soon' }, { startedAt: 5 }, { hash: HASH }, { model: OPUS }, { mode: 'full' }, { chain: chain() }, { continuedFrom: 'x' }, { stage: 'large' }, { casePath: 'cases/eval/x.yaml' },
  { casePath: 'cases/X.yaml' }, { casePath: 'cases/x.yml' }, { casePath: 7 }, { casePath: `cases/${'a'.repeat(100)}.yaml` }, { casePath: `cases/${'a'.repeat(101)}.yaml` },
  { target: LOCAL }, { status: 'queued', target: '', casePath: 'x' }, { target: '', startedAt: '' }, { startedAt: '', hash: HASH }, { hash: HASH, casePath: 'x' }, { id: 'q' }]) {
  await write('beginRecording', [saved()], recording(over));
  await write('beginRecording', [['enqueue', [queued('q', 1, { target: 't' })]]], recording(over));
  await write('beginRecording', [['settle', { reviews: ['fable'], policies: [[['cases/new.yaml'], { reviews: some(REVIEWERS) }]] }],
    ['enqueue', [queued('q', 1, chance(0.5) ? { target: pick(['t', 'u']) } : {})]], ...(chance(0.4) ? [['claim', pick(['t', 'u'])] as Step] : [])], recording(over));
}

// ---- The queue: claims, endings, batches, cancels, blocks and the archive in any order
const TARGETS = ['t', 'u', LOCAL];
const ended = () => pick<object>([
  { status: 'passed' }, { status: 'passed', actualModel: OPUS, endedAt: minute(30) }, { status: 'failed', error: 'picat' }, { status: 'error' }, { status: 'interrupted' }, { status: 'interrupted', error: 'oprit' },
  { status: 'passed', blocked: true }, { status: 'failed', blocked: true }, { status: 'running' }, { status: 'queued' }, { status: 'failed', hash: 'b'.repeat(64), requiredReviewModels: [], model: 'm2' },
]);
for (let i = 0; i < 260; i++) {
  const ids = range(pick([2, 3, 4, 5]), (n) => `r${n}`);
  const runs = ids.map((id, n) => {
    const over = pick<() => object>([
      () => ({ casePath: pick(CASES) }), () => ({ casePath: `cases/${id}.yaml` }), () => ({ casePath: `cases/${id}.yaml`, target: pick(TARGETS) }),
      () => ({ casePath: `cases/${id}.yaml`, hash: HASH, verifyDb: true, target: 't', stage: 'large', model: OPUS, mode: 'full', chain: { smallModel: LUNA, playwright: chance(0.5) } }),
      () => invited(),
    ])();
    return queued(id, pick([n, 3, 7]), { ...over, title: pick(['Zi', 'Abc', 'ăsta', 'abc']), ...(chance(0.6) && { batchId: pick(['b1', 'b2', 'r1']) }) });
  });
  const script: Step[] = [['settle', { reviews: some(REVIEWERS) }], ['enqueue', runs]];
  if (chance(0.2)) script.push(['record', recording({ batchId: pick(['b1', undefined]) })]);
  times(pick([4, 7, 10]), () => script.push(pick<() => Step>([
    () => ['claim', pick(TARGETS)], () => ['claim', 't'], () => ['finish', pick([...ids, 'rec']), ended()], () => ['finish', pick(ids), ended()], () => ['cancel', pick(['b1', 'b2', 'r0', 'r1', 'x'])],
    () => ['interrupt'], () => ['unblock', pick([null, 't', 'u']), pick([null, null, 'r0', 'r1'])], () => ['batches'], () => ['archive'], () => ['archiveIds', some([...ids, 'x'], 0.3)],
  ])()));
  await write('queue', [...script, ['batches'], ['archive']]);
}

// ---- Settings
const LISTS = [[], ['fable'], ['fable', 'gpt-6-astra'], ['fable', 'fable'], ['gpt-4'], ['fable', 'gone'], [42], ['fable', null], 'fable', {}, 7, ['Fable'], ['fable ']];
const NAMES = ['m1', '', ' ', 'two words', 'a\tb', 'a\n', '\u00a0', 'a\u00a0b', 'a\u1680', 'a\u180e', 'a\u2000', 'a\u200a', 'a\u200b', 'a\u2028', 'a\u2029', 'a\u202f', 'a\u205f', 'a\u3000', '\ufeffa', 'șț', '模型', 'a\u0085b',
  'a\u000b', 'a\u000cb', 'a\rb', 'a\u001fb', '😀', 'a\u2030', 'a\u2060', 'a\u3001', 'a\ufefe', 7, {}, [], true];
const PATHS = ['cases/a.yaml', 'cases/', 'cases', 'cases/eval/x.yaml', 'cases/eval', 'cases/eval/', 'cases/evals/x', 'other/x.yaml', '', 'Cases/a.yaml', 7, null];
for (const runModel of NAMES) {
  await write('policies', ['cases/a.yaml'], { runModel });
  await write('defaults', runModel, ['gpt-6-astra']);
}
for (const reviews of LISTS) {
  await write('policies', ['cases/a.yaml', 'cases/b.yaml'], { reviews });
  await write('defaults', 'm1', reviews);
}
for (const path of PATHS) await write('policies', ['cases/b.yaml', path], { runModel: 'm1', reviews: [] });
for (const paths of ['cases/a.yaml', {}, 7, []]) await write('policies', paths, { runModel: 'm1' });
for (const update of [{}, { runModel: null }, { reviews: null }, { runModel: null, reviews: ['fable'] }, { runModel: '', reviews: ['gone'] }]) {
  await write('policies', ['cases/a.yaml'], update);
  await write('policies', ['cases/eval/a.yaml'], update);
}

// ---- Notes, corrections and verdicts: lengths in UTF-16 units, blanks as JavaScript trims them
const texts = (most: number): unknown[] => ['text', '', ' \n\t', '\u00a0\u2003\ufeff\u3000', ' a ', 'x'.repeat(most), 'x'.repeat(most + 1), 'ș'.repeat(most), 'ș'.repeat(most + 1), '模'.repeat(most), '😀'.repeat(most / 2),
  '😀'.repeat(most / 2) + 'x', ' '.repeat(most) + 'x', ' ' + 'x'.repeat(most), 'x'.repeat(most - 1) + ' ', '\u200b', '\ud800'.repeat(most), '\u0085', undefined, null, 42, {}, ['a']];
const done: Step = ['import', [...ENDED, 'odd'].map((status) => queued(status, 1, { status }))];
const NOTED: Step[] = [done, ['enqueue', [queued('running', 1), queued('queued', 2)]], ['claim', 't']];
for (const body of texts(2000)) await write('analysis', NOTED, 'passed', { body, author: 'QA' });
for (const author of texts(100)) await write('analysis', NOTED, 'passed', { body: 'text', author });
for (const videoSec of [0, -0, 12.5, 5e-324, -5e-324, -1, NaN, Infinity, -Infinity, 1.7976931348623157e308, '3', true, {}]) await write('analysis', NOTED, 'failed', { body: 'text', author: 'QA', videoSec });
for (const id of [...ENDED, 'odd', 'running', 'queued', 'missing']) for (const over of [{}, { body: '' }, { author: '' }, { videoSec: -1 }]) await write('analysis', NOTED, id, { body: 'text', author: 'QA', ...over });
for (const path of ['cases/a.yaml', 'cases/a/b.yaml', 'cases/A_b-c.d.yaml', 'cases/.yaml', 'cases/..yaml', 'cases/...yaml', 'cases/../x.yaml', 'cases//x.yaml', 'cases/./x.yaml', 'cases/x/..yaml', 'cases/.../x.yaml',
  '/cases/x.yaml', 'cases/x .yaml', 'cases/ș.yaml', 'cases/x.yml', 'cases/x.yaml\n', 'cases/x.yaml/', 'cases/x.yaml/y.yaml', 'cases/eval/x.yaml', 'other/x.yaml', 'cases/', '', INVITATION, 'cases/local/other.ts', 42, null]) {
  await write('correction', path, HASH, 'QA', 'text');
}
for (const hash of [HASH, '0123456789abcdef'.repeat(4), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', null, 7]) await write('correction', 'cases/a.yaml', hash, 'QA', 'text');
for (const author of texts(100)) await write('correction', 'cases/a.yaml', HASH, author, 'text');
for (const body of texts(1200)) await write('correction', 'cases/a.yaml', HASH, 'QA', body);
await write('correction', 'x', 'x', '', '');
await write('correction', 'cases/a.yaml', 'x', '', '');
await write('correction', 'cases/a.yaml', HASH, '', '');

const UUIDS = ['123e4567-e89b-12d3-a456-426614174000', '123E4567-E89B-12D3-A456-426614174000', '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', '123e4567-e89b-02d3-a456-426614174000',
  '123e4567-e89b-92d3-a456-426614174000', '123e4567-e89b-82d3-c456-426614174000', '123e4567-e89b-82d3-b456-426614174000', '123e4567e89b12d3a456426614174000', '123e4567-e89b-12d3-a456-42661417400', '123e4567-e89b-12d3-a456-4266141740000',
  'g23e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-12d3-a456-426614174000\n', '', 'x', 7, {}];
const WAITING: Step[] = [done, ['request', ['passed'], ['fable']]];
for (const traceId of [...UUIDS, undefined]) {
  await write('traceId', traceId);
  for (const status of ['confirmed', 'error']) await write('finishReview', WAITING, status, 'text', traceId);
}
for (const status of ['confirmed', 'disputed', 'unclear', 'error', 'queued', 'running', 'passed', '', undefined, 7]) await write('finishReview', WAITING, status, 'text', UUIDS[0]);
for (const body of texts(1200)) for (const status of ['disputed', 'error']) await write('finishReview', WAITING, status, body, UUIDS[0]);
await write('finishReview', WAITING, 'queued', '', 'x');
await write('finishReview', WAITING, 'confirmed', '', 'x');

// ---- Reviews: which pairs a request adds, and the one retry of a mandatory reviewer
const reviewed = (): Step[] => {
  const runs = range(4, (n) => queued(`d${n}`, n, { status: pick(['passed', 'failed', 'error', 'failed', 'interrupted']), casePath: pick(CASES.slice(0, 2)), ...(chance(0.7) && { requiredReviewModels: some(REVIEWERS, 0.6) }) }));
  const script: Step[] = [['import', [...runs, queued('e', 5, { status: 'failed', casePath: CASES[2] })]], ['enqueue', [queued('q', 6)]]];
  times(pick([2, 4, 6]), () => script.push(pick<() => Step>([
    () => ['request', some(runs.map(({ id }) => id), 0.5), some(REVIEWERS)], () => ['answer', pick(['confirmed', 'disputed', 'unclear', 'error', 'error'])], () => ['answer', 'error'], () => ['interruptReviews'],
  ])()));
  return script;
};
const MANY = range(51, (n) => `m${n}`);
const many: Step = ['import', MANY.map((id) => queued(id, 1, { status: 'passed' }))];
for (const ids of [[], MANY, MANY.slice(1), [...MANY.slice(1), 'm1']]) await write('requestReviews', [many], ids, ['fable']);
for (const id of [...ENDED, 'odd', 'running', 'queued', 'missing']) await write('requestReviews', NOTED, ['passed', id], ['fable']);
for (let i = 0; i < 110; i++) await write('requestReviews', reviewed(), chance(0.9) ? some(['d0', 'd1', 'd2', 'd3']) : ['d0', pick(['e', 'q', 'x'])], chance(0.9) ? [...some(REVIEWERS), ...some(REVIEWERS, 0.1)] : ['fable', 'gone']);
for (let i = 0; i < 60; i++) await write('finishReview', [...reviewed(), ['request', ['d0', 'd1', 'd2', 'd3'], REVIEWERS], ['settle', {}]].concat([['import', [queued('z', 9, { status: 'failed', casePath: 'cases/z.yaml', requiredReviewModels: ['fable'] })]], ['request', ['z'], ['fable']]]) as Step[], pick(['error', 'error', 'confirmed']), 'text', UUIDS[0]);
for (let i = 0; i < 40; i++) await write('reviewers', reviewed());

// ---- Durations
const DATES = [undefined, '', 'soon', '1969-12-31T23:59:59.999Z', '2026-12-16T10:00:00.000Z', '2026-12-16T10:00:00+02:00', '2026-12-16', '9999-12-31T23:59:59.999Z'];
for (const startedAt of DATES) for (const queuedAt of ['2026-12-16T09:00:00.000Z', 'soon']) await write('elapsed', queued('x', 0, { status: 'running', startedAt, queuedAt }), RealDate.parse('2026-12-16T10:01:00.000Z'));
const NOW = RealDate.parse('2026-12-16T10:01:00.000Z');
for (const casePath of ['cases/a.yaml', 'cases/eval/a.yaml', 'cases/evals.yaml']) {
  for (const durationMs of [0, 1, 59999, 60000, 60000.5, 60001, 59999.9, 1e12, -1, null, undefined]) for (const status of ['passed', 'running']) await write('isSlow', queued('x', 0, { casePath, status, durationMs, startedAt: '2026-12-16T09:00:00.000Z' }), NOW);
  for (const startedAt of [...DATES, '2026-12-16T10:00:00.001Z', '2026-12-16T09:59:59.999Z']) for (const status of ['running', 'queued', 'interrupted']) await write('isSlow', queued('x', 0, { casePath, status, startedAt }), NOW);
}

// ---- History
const KINDS = ['browser', 'eval', 'Eval', ''], ZONES = ['Chat', 'Evaluri', 'Arhivă', 'Negrupate', 'chat', ''];
for (const kind of [undefined, ...KINDS]) for (const zone of [undefined, ...ZONES]) for (const path of [undefined, '', 'cases/a.yaml', 'cases/eval/a.yaml', 'cases/eval']) await write('pageKind', { kind, zone, case: path });
for (const evals of [true, false]) for (const filter of [undefined, ...ZONES]) for (const zone of ZONES) await write('zoneMatches', evals, filter, zone);
const catalog = [{ path: CASES[0], tags: ['zona:Z', 'grup:G'] }, { path: CASES[1], tags: ['zona:Chat'] }, { path: CASES[2], tags: ['grup:R'] }, { path: 'cases/e2e/o.yaml', tags: [] }, { path: 'cases/none.yaml', tags: ['zona:Z'] }];
const STATUSES = ['passed', 'failed', 'error', 'interrupted'];
const shelf = (count: number): Step[] => {
  const paths = [...catalog.map(({ path }) => path), 'cases/gone.yaml', 'cases/eval/gone.yaml'];
  const ids = range(count, (n) => `h${n}`);
  const runs = ids.map((id, n) => queued(id, pick([n % 60, 5]), {
    casePath: pick([...paths, CASES[0], CASES[0], CASES[2]]), status: pick(STATUSES), model: pick([OPUS, LUNA, undefined]), target: pick(['t', '', undefined]), error: pick([undefined, 'Butonul LIPSEȘTE', '100%_a']),
    ...(chance(0.7) && { durationMs: pick([10, 60000, 60001, 90000]) }), ...(chance(0.5) && { requiredReviewModels: some(REVIEWERS) }),
  }));
  const live = [queued('w1', 40, { casePath: CASES[0], target: 'u' }), queued('w2', 41, { casePath: CASES[2], target: 'v' }), queued('w3', 42, { casePath: CASES[1], target: 'w' })];
  const script: Step[] = [['import', runs], ['enqueue', live], ...some<Step>([['claim', 'u'], ['claim', 'v']]), ...(chance(0.3) ? [['interrupt'] as Step] : []),
    ['media', some([...ids, 'w1', 'w2'], 0.5).map((id) => [id, { screenshotCount: pick([0, 0, 2]), hasVideo: chance(0.4) }])]];
  const browser = runs.filter(({ casePath }) => !casePath.startsWith('cases/eval/')).map(({ id }) => id).slice(0, 40);
  times(pick([0, 2, 3]), () => script.push(['request', some(browser, 0.6), some(REVIEWERS)], ...range(pick([1, 4, 9]), (): Step => ['answer', pick(['confirmed', 'confirmed', 'disputed', 'error'])])));
  if (chance(0.7)) script.push(['archiveIds', some(ids, 0.3)]);
  return script;
};
const filters = () => ({
  ...(chance(0.5) && { status: pick([...STATUSES, 'queued', 'running', 'active', 'slow', 'slow', 'odd', '', 'toString']) }), ...(chance(0.25) && { kind: pick(KINDS) }), ...(chance(0.2) && { zone: pick([...ZONES, 'Z']) }), ...(chance(0.1) && { group: pick(['G', 'R', '']) }),
  ...(chance(0.15) && { media: pick(['1', true, '0', false]) }), ...(chance(0.15) && { video: pick(['1', true, '0', 'true']) }), ...(chance(0.15) && { photo: pick(['1', true, '']) }), ...(chance(0.15) && { archive: pick(['1', '0']) }),
  ...(chance(0.3) && { review: pick(['none', 'pending', 'validated', 'attention', 'odd', '']) }), ...(chance(0.1) && { case: pick(CASES) }), ...(chance(0.1) && { model: OPUS }), ...(chance(0.1) && { target: pick(['@auto', 't']) }),
  ...(chance(0.1) && { q: pick(['lipsește', '%', 'h1', ' ']) }), ...(chance(0.4) && { page: pick([1, 2, '2', '3', 99, 0, -1, 1.9, 'x', '', '1e400', '-1e400']) }),
});
for (let i = 0; i < 230; i++) await write('listRuns', shelf(pick([0, 4, 8, 8, 16])), filters(), catalog);
for (const count of [49, 50, 51, 100, 101]) for (const page of [undefined, 1, 2, 3, 4]) {
  await write('listRuns', [['import', range(count, (n) => queued(`h${n}`, n % 60, { status: n % 7 ? 'passed' : 'failed' }))]], { page, ...(chance(0.3) && { status: 'passed' }) }, catalog);
}
for (let i = 0; i < 40; i++) await write('totals', shelf(pick([4, 8, 12])));

// ---- A history in lots: the runs the old page lists, each under the lot it came from
const inLots = (page: unknown, listed: number[]) => {
  const db = store.openStore(':memory:');
  // Of runs queued together, the last one written comes first.
  for (const id of listed.flatMap((count, lot) => range(count, (at) => `${lot} ${at}`)).reverse()) db.importRun(queued(id, 1, { status: 'passed' }));
  const shown = db.listRuns({ page }, catalog);
  db.close();
  const found = shown.runs.map(({ id }: { id: string }) => id.split(' ').map(Number));
  const places = listed.map((_, at) => found.filter(([lot]: number[]) => lot === at).map(([, place]: number[]) => place));
  console.log(JSON.stringify({ rule: 'lots', input: [page, listed], expected: { pages: shown.pages, page: shown.page, places } }));
};
for (const listed of [[], [0], [50], [51], [49, 1], [49, 2], [0, 0, 50, 1], [20, 20, 20, 20], [120, 3, 0, 80], range(60, () => 1)]) for (const page of [undefined, 1, 2, 3, 99, -1, '2']) inLots(page, listed);
for (let i = 0; i < 28; i++) inLots(pick([1, 2, 3, 4, 1.9, 'x', '1e400', '-1e400']), range(pick([2, 3, 5]), () => pick([0, 1, 30, 50, 77])));
