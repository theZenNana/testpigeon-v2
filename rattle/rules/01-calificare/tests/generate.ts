// Writes vectors.jsonl from the TypeScript rules as they were before Rattle, at commit 76a550a. It ran once; the vectors are
// the reference and never follow the new code. To repeat it, extract that commit, link node_modules, then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/01-calificare/tests/generate.ts <extracted dir>/console > vectors.jsonl
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const old = process.argv[2];
const models = await import(join(old, 'models.ts'));
const proofs = await import(join(old, 'stage-proof.ts'));
const store = await import(join(old, 'store.ts'));
const page = await import(join(old, 'scenario-page.ts'));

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
const some = <T>(items: readonly T[], p = 0.5) => items.filter(() => chance(p));
const times = (n: number, work: () => void) => { for (let i = 0; i < n; i++) work(); };
// JSON writes -0 as 0, so it goes as its IEEE-754 bits; the test turns them back into the number.
const exact = (_: string, value: unknown) => (Object.is(value, -0) ? { $bits: '0x8000000000000000' } : value);
const write = (rule: string, input: unknown, expected: unknown) => console.log(JSON.stringify({ rule, input, expected: expected ?? null }, exact));

const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5', LUNA = 'sub/gpt-5.6-luna', GLM = 'sub/glm-5.3-flash', ASTRA = 'sub/gpt-6-astra';
const TRIAGE = models.TRIAGE as string;
const IDS = [
  OPUS, HAIKU, LUNA, GLM, ASTRA, TRIAGE, 'fable', 'claude-sonnet-5-5', 'gpt-6-astra', 'gpt-5.6-sol', 'model-1', '', ' ', 'sub/', 'sub/gpt-5', 'sub/gpt-5.',
  'sub/gpt-5.a', 'sub/gpt-5.4', 'sub/gpt-5.4-mini', 'sub/gpt-5.4-min', 'sub/gpt-5.5', 'sub/gpt-5.6-sol', 'sub/gpt-5.6-terra', 'sub/gpt-6.1-sol', 'sub/gpt-6',
  'sub/gpt-6.', 'sub/gpt-6-', 'sub/gpt-6--', 'sub/gpt-60', 'sub/gpt-6-A', 'sub/gpt-5.6 luna', 'sub/gpt-5.6-luna\n', 'sub/glm-5.3-flash:low', 'sub/glm-5a3-flash',
  'Sub/gpt-6', 'xsub/gpt-6', 'sub/gpt-5.ș', '-a', '.a', '9', 'a'.repeat(64), 'a'.repeat(65), 'a_b', 'a.-', 'Bad Id', 'fable ',
];
const PATHS = [
  'cases/a.yaml', 'cases/05-thread-create.yaml', 'cases/a.yml', 'cases/', 'cases', 'cases/.yaml', 'cases/.yml', 'cases/a.json', 'cases/x/a.yaml', 'cases/A.yaml',
  'cases/-a.yaml', 'cases/ș.yaml', 'cases/a.yaml.yaml', 'cases/a.yaml\n', 'cases/eval/a.yaml', 'cases/eval/', 'cases/eval', 'cases/e2e/login.yaml', 'cases/e2e/',
  `cases/${'a'.repeat(100)}.yaml`, `cases/${'a'.repeat(101)}.yaml`, 'e2e/a.yaml', '', 'cases/local/admin.ts',
];

// ---- models.ts
for (const id of [...IDS, 42]) for (const rule of ['isLiteModel', 'isFlowModel'] as const) if (rule === 'isFlowModel' || typeof id === 'string') write(rule, [id], models[rule](id));
const routes = mkdtempSync(join(tmpdir(), 'vectors-'));
mkdirSync(join(routes, 'runners'));
const names = IDS.filter(id => id.trim());
writeFileSync(join(routes, 'models.yaml'), JSON.stringify({ route: Object.fromEntries(names.map(id => [id, 'claude'])) }));
writeFileSync(join(routes, 'runners/claude.yaml'), JSON.stringify({ models: { allow: names } }));
write('readRoutes', names, [...models.readRoutes(routes).keys()]);
rmSync(routes, { recursive: true });
for (const path of PATHS) {
  write('eligibleModels', [path, IDS], models.eligibleModels(path, IDS));
  for (const offered of [IDS, [OPUS, HAIKU, 'fable'], ['model-2', LUNA], ['fable', 'model-2', 'model-1'], []]) write('executionModel', [path, offered], models.executionModel(path, offered));
  times(8, () => {
    const input = [path, some(IDS), chance(0.6) ? pick(IDS) : undefined, chance(0.4) ? pick(IDS) : undefined];
    write('executionModel', input, models.executionModel(...input));
  });
}

// ---- stage-proof.ts
const UUID = '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f';
const UUIDS = [UUID, UUID.toUpperCase(), '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12), 'ffffffff-FFFF-ffff-ffff-ffffffffffff', UUID.replace('-4f1b', '-9f1b'),
  UUID.replace('-4f1b', '-0f1b'), UUID.replace('-9c7e', '-7c7e'), UUID.replace('-9c7e', '-Bc7e'), UUID.slice(1), UUID + '0', UUID.replace('-', '0'), UUID.replace('e', 'g'), ''];
const SCORES = [0, -0, 0.4996, 0.49999999999999994, 0.5, 0.5000000000000001, 1, 1.0000000000000002, -0.1, 5e-324, 2];
const DIGESTS = ['a'.repeat(64), 'b'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), ''];
const GEN = ['gen-1', 'gen-', 'gen-' + 'a'.repeat(150), 'gen-' + 'a'.repeat(151), 'gen-a_B-9', 'gen-a.b', 'Gen-1', ''];
const decisionOf = (score: number, viewport: boolean, over: object = {}) => ({
  id: 'gen-1', model: models.GEMINI, provider: models.STUDIO, score, mode: viewport ? 'viewport' : 'record', ...(viewport && { digest: 'a'.repeat(64) }),
  ...(score < 0.5 && { opusTrace: UUID, opusAccepted: true }), ...over,
});
const DECISIONS: unknown[] = [undefined, 'x', 7, [], {}];
for (const score of SCORES) for (const viewport of [true, false]) for (const over of [{}, { opusAccepted: false }, { opusAccepted: undefined }, { opusTrace: undefined },
  { opusTrace: UUID }, { opusTrace: UUID, opusAccepted: true }, { digest: undefined }, { digest: 'a'.repeat(64) }]) DECISIONS.push(decisionOf(score, viewport, over));
for (const id of GEN) DECISIONS.push(decisionOf(0.9, true, { id }));
for (const digest of DIGESTS) DECISIONS.push(decisionOf(0.9, true, { digest }));
for (const opusTrace of UUIDS) DECISIONS.push(decisionOf(0.1, false, { opusTrace }));
for (const over of [{ model: 'x' }, { provider: 'x' }, { mode: 'other' }, { score: '0.9' }, { id: 1 }, { opusAccepted: 'yes' }, { extra: 1 }]) DECISIONS.push(decisionOf(0.9, true, over));
for (const decision of DECISIONS) write('acceptedDecision', [decision], proofs.acceptedDecision(decision));

const HASH = 'a'.repeat(64);
const outcome = (work: () => unknown) => { try { return { value: work() }; } catch (error) { return { error: (error as Error).message }; } };
export type ProofFiles = { proof: unknown; log?: string; capture?: 'jpeg' | 'text' | 'bad' };
const { createHash } = await import('node:crypto');
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const JPEG = Buffer.from([255, 216, 1, 2, 3]);
const inRun = (files: ProofFiles, work: (dir: string) => unknown) => {
  const dir = mkdtempSync(join(tmpdir(), 'vectors-'));
  try {
    writeFileSync(join(dir, 'stage-proof.json'), JSON.stringify(files.proof));
    if (files.log !== undefined) writeFileSync(join(dir, 'haiku.jsonl'), files.log);
    if (files.capture === 'text') writeFileSync(join(dir, 'triage-text-only'), '');
    else if (files.capture) writeFileSync(join(dir, 'triage.jpeg'), files.capture === 'jpeg' ? JPEG : 'no');
    return outcome(() => work(dir));
  } finally {
    rmSync(dir, { recursive: true });
  }
};
times(350, () => {
  const kind = pick(['execution', 'visual', 'agent-visual', 'triage', 'triage', 'triage', 'other']);
  const model = kind === 'triage' && chance(0.85) ? TRIAGE : kind === 'agent-visual' && chance(0.8) ? OPUS : pick([OPUS, LUNA, TRIAGE]);
  const viewport = chance(0.5);
  const decision = kind === 'triage' ? (chance(0.9) ? decisionOf(pick(SCORES), viewport, pick([{}, {}, {}, viewport ? { digest: sha(JPEG) } : {}, viewport ? { digest: sha(JPEG) } : {}, { opusAccepted: false }])) : undefined)
    : chance(0.05) ? decisionOf(0.9, viewport) : undefined;
  const files: ProofFiles = {
    proof: { model, hash: chance(0.95) ? HASH : 'b'.repeat(64), kind, decision, runLogSha256: kind === 'agent-visual' && chance(0.8) ? sha('log') : undefined },
    log: pick(['log', 'log', 'changed', undefined]), capture: kind === 'triage' ? pick([viewport ? 'jpeg' : 'text', viewport ? 'jpeg' : 'text', 'bad', undefined]) : undefined,
  };
  const expected = { model: chance(0.95) ? model : 'model-1', hash: HASH };
  const summary = kind === 'visual' ? pick([model, model, undefined, LUNA]) : pick([undefined, undefined, undefined, model, LUNA]);
  write('readStageProof', [files, expected, summary], inRun(files, dir => proofs.readStageProof(dir, expected, summary)));
});
for (const metrics of [[], [OPUS], [OPUS, OPUS], [OPUS, LUNA], ['']]) {
  write('agentVisualProof', [metrics], inRun({ proof: null, log: 'log' }, dir => proofs.agentVisualProof(dir, HASH, metrics)));
}

// ---- store.ts: reviews
const REVIEWERS = ['fable', 'gpt-6-astra', 'claude-opus-5-5'];
times(200, () => {
  const count = Math.floor(random() * 6);
  const reviews = Array.from({ length: count }, () => ({
    id: 1 + Math.floor(random() * 8), runId: 'r', model: pick(REVIEWERS), status: pick(['queued', 'running', 'confirmed', 'confirmed', 'confirmed', 'disputed', 'unclear', 'error']), requestedAt: '',
  }));
  const required = some([...REVIEWERS, 'fable'], 0.35);
  write('reviews', [reviews, required], {
    latest: [...store.latestReviews(reviews).values()].map(review => reviews.indexOf(review)), answers: store.requiredAnswers(required, reviews), state: store.reviewState(reviews, required),
  });
});

// ---- store.ts: stages
for (const id of IDS) write('modelStage', [id], store.modelStage(id));
for (const next of ['large', 'small', 'playwright', 'complete']) write('nextStage', [{ next }], store.nextStage({ next }));
const CLASSED = [OPUS, ASTRA, LUNA, GLM, TRIAGE, 'sub/gpt-5.5', HAIKU, 'model-1'];
times(300, () => {
  const entry = chance(0.7) ? { path: chance(0.7) ? 'cases/a.yaml' : pick(PATHS), tags: [], playwright: pick([true, true, false, undefined]),
    ...(chance(0.2) && { placement: { zone: 'Arhivă', group: '' } }) } : undefined;
  const input = [pick(['large', 'small']), some(CLASSED, 0.6), chance(0.6) ? pick(CLASSED) : undefined, entry];
  write('stageModel', input, store.stageModel(...input));
});

const DATES = ['2026-12-16T10:00:00.000Z', '2026-12-16T10:01:00.000Z', '2026-12-16T10:01:00.000Z', '2026-12-16T10:02:00.000Z', '2026-12-16T12:02:00+02:00', 'invalid', undefined];
const PATH = 'cases/a.yaml';
let serial = 0;
// Mostly good runs, each field spoiled now and then, so every branch of the rule is reached.
const runOf = (kind: 'large' | 'small' | 'playwright', start: number, spoil = 0.08) => {
  const model = kind === 'large' ? pick([OPUS, TRIAGE, ASTRA]) : kind === 'small' ? pick([LUNA, GLM]) : undefined;
  const at = (minute: number) => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
  return {
    id: `r${serial++}`, casePath: chance(spoil / 2) ? 'cases/b.yaml' : PATH, queuedAt: at(start), hash: chance(spoil / 2) ? 'b'.repeat(64) : HASH,
    status: chance(spoil * 2) ? pick(['failed', 'error', 'interrupted']) : 'passed',
    startedAt: chance(spoil) ? pick(DATES) : at(start), endedAt: chance(spoil) ? pick(DATES) : at(start + pick([0, 1, 1])),
    ...(kind === 'playwright' ? { engine: 'playwright', verifyDb: !chance(spoil) } : { stage: kind, model: chance(spoil / 2) ? undefined : model, actualModel: chance(spoil) ? pick(CLASSED) : model }),
    ...(kind === 'playwright' && chance(spoil) && { model: LUNA }),
    ...((model === TRIAGE || chance(spoil)) && { decision: chance(0.75) ? pick([decisionOf(0.9, true), decisionOf(0.5, false), decisionOf(0.4996, false), decisionOf(0, true)]) : pick(DECISIONS) }),
    ...(chance(spoil / 2) && { recording: true }),
  };
};
const historyOf = (spoil?: number) => {
  const runs = [];
  let minute = 0;
  for (const kind of ['large', 'small', 'playwright'] as const) {
    for (let n = pick([0, 1, 1, 1, 1, 2]); n > 0; n--) { runs.push(runOf(kind, minute, spoil)); minute += pick([0, 1, 1, 2]); }
  }
  if (chance(0.15)) runs.push(runOf(pick(['large', 'small', 'playwright']), minute, spoil));
  return runs.reverse(); // newest first
};
const indices = (state: Record<string, unknown>, runs: unknown[]) => ({
  large: state.large && runs.indexOf(state.large), small: state.small && runs.indexOf(state.small), playwright: state.playwright && runs.indexOf(state.playwright), next: state.next, complete: state.complete,
});
const busy = (runs: ReturnType<typeof historyOf>) => chance(0.2) && runs[0] ? [{ ...runs[0], status: pick(['queued', 'running']), endedAt: undefined }, ...runs.slice(1)] : runs;
times(500, () => {
  const runs = busy(historyOf(pick([0, 0.05, 0.15])));
  const entry = { path: PATH, hash: HASH, playwright: pick([true, true, true, false, undefined]) };
  write('scenarioState', [entry, runs], indices(store.scenarioState(entry, runs), runs));
});

// ---- scenario-page.ts
const { site } = await import(join(old, 'site.ts'));
times(250, () => {
  const path = chance(0.85) ? PATH : pick(['cases/eval/a.yaml', 'cases/local/admin.ts', 'cases/e2e/a.yaml', 'cases/x/a.yaml']);
  const runs = busy(historyOf(pick([0, 0, 0.1]))).map(run => ({ ...run, casePath: run.casePath === PATH ? path : run.casePath }));
  const entry = { path, title: 'Caz', tags: [], hash: HASH, playwright: pick([true, true, true, false, undefined]), ...(chance(0.1) && { error: 'rău' }), ...(chance(0.1) && { placement: { zone: 'Arhivă', group: '' } }) };
  const view = { models: some(CLASSED, 0.75), targets: pick([['wayland', site.testUrl], [site.testUrl], ['wayland'], []]), runs, cases: [entry], csrf: 'tok', defaultModel: chance(0.3) ? pick(CLASSED) : undefined };
  const state = page.qualification(view, entry);
  write('card', [view], {
    ...indices(state, runs), busy: page.isBusy(state), e2eReady: page.e2eReady(entry, state), qualified: page.qualified(view, entry),
    model: page.stagedModel(view, entry), modes: page.eligibleModes(view, entry), band: sha(page.stageBand(view, entry).text),
  });
});

// ---- store.ts: checkStage, activeOnCase and continueFull, through the store that calls them
const terminal = (runs: ReturnType<typeof historyOf>) => runs.map((run, index) => ({ ...run, id: `old-${index}` })).reverse();
const fresh = (over: object) => ({ id: 'new', casePath: PATH, title: 'Caz', status: 'queued', queuedAt: '2026-12-16T11:00:00.000Z', hash: HASH, target: 't', verifyDb: true, ...over });
times(350, () => {
  const history = terminal(historyOf(pick([0, 0, 0.1])));
  const stage = pick(['large', 'small']);
  const chain = { smallModel: pick([LUNA, GLM, LUNA, OPUS]), playwright: pick([true, false]) };
  const run = fresh(pick<object>([
    { engine: 'playwright' }, { engine: 'playwright', ...pick<object>([{ stage: 'large' }, { model: LUNA }, { mode: 'large' }, { chain }, { verifyDb: false }]) }, { engine: 'other' },
    { stage, model: pick(CLASSED) }, { stage, model: stage === 'large' ? OPUS : LUNA }, { stage: 'other', model: OPUS }, { mode: 'full', stage: 'large', model: OPUS, chain },
    { mode: 'full', stage: 'large', model: OPUS, chain, ...pick<object>([{ verifyDb: false }, { chain: undefined }, { chain: { smallModel: LUNA } }, { stage: 'small', model: LUNA }]) },
    { mode: pick(['large', 'small', 'other']), stage, model: stage === 'large' ? OPUS : LUNA, ...(chance(0.2) && { chain }) },
    { stage: 'large', model: OPUS, ...pick<object>([{ hash: 'x' }, { hash: undefined }, { casePath: 'cases/x/a.yaml' }, { casePath: 'cases/A.yaml' }, { recording: true }]) },
  ]));
  const saved = chance(0.35) ? pick(CLASSED) : undefined;
  // Another run queued on the same case, for the rule that a full run shares its case with none.
  const waiting = chance(0.25) ? { ...fresh({ stage: 'large', model: OPUS, ...(chance(0.5) ? { mode: 'full', chain: { smallModel: LUNA, playwright: true } } : { mode: 'large' }) }), id: 'waiting' } : undefined;
  const db = store.openStore(':memory:');
  try {
    for (const item of history) db.importRun(item);
    if (waiting) db.enqueue([waiting]);
    if (saved) db.setDefaults(saved, []);
    write('enqueue', [history, waiting, saved, run], outcome(() => { db.enqueue([run]); }));
  } finally {
    db.close();
  }
});
times(60, () => {
  const history = terminal(historyOf(pick([0, 0.1])).filter(run => run.engine === undefined));
  const parent = fresh({ mode: 'full', stage: 'large', model: OPUS, chain: { smallModel: LUNA, playwright: pick([true, false]) } });
  const ended = pick([{ status: 'passed', actualModel: OPUS }, { status: 'passed', actualModel: OPUS }, { status: 'passed', actualModel: LUNA }, { status: 'failed' }]);
  const db = store.openStore(':memory:');
  try {
    for (const item of history) db.importRun(item);
    db.enqueue([parent]);
    const steps = [];
    // The parent, then the small child when there is one: both ways a full run continues.
    for (let step = 0; step < 2; step++) {
      const claimed = db.claim('t');
      if (!claimed) break;
      const end = step === 0 ? ended : { status: 'passed', actualModel: claimed.model };
      db.finish({ ...claimed, ...end, endedAt: new Date().toISOString() });
      const child = db.list().find((run: { continuedFrom?: string }) => run.continuedFrom === claimed.id);
      steps.push(child ? child.engine ?? child.stage : null);
    }
    write('continueFull', [history, parent, ended], steps);
  } finally {
    db.close();
  }
});
