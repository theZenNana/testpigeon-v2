// Offline. The answers of the TypeScript rules at commits 76a550a, e736e80, bb5bbe6 and f2fef83, asked again through the functions the console uses now.
// Needs the binary that rattle/run gate installs, and bwrap, as rattle.test.ts does.
//   pnpm exec tsx --test console/rattle-vectors.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rules } from '../rattle/rules/02-queue/tests/replay.ts';
import { rules as catalogRules } from '../rattle/rules/03-catalog/tests/replay.ts';
import { rules as admitRules } from '../rattle/rules/04-admit/tests/replay.ts';
import { install, io as installIo, parseOptions } from '../scripts/install.ts';
import { automationToken, correctionToken } from './automation-api.ts';
import { catalog } from './catalog.ts';
import { compareGroups, compareZones, isEval, placement } from './categories.ts';
import { ConsoleState, consoleRoutes } from './http.ts';
import { invitations, isInvitation } from './invitations.ts';
import { batchStatus, caseCorrection, caseReview, listCases, startBatch } from './mcp-client.ts';
import { eligibleModels, executionModel, isFlowModel, isLiteModel, readRoutes, TRIAGE } from './models.ts';
import { CASE_PATH, playwrightPlan, playwrightSpec } from './playwright-plan.ts';
import {
  askBatches, askClaim, askEntries, askLaunches, askLaunchForm, askLots, askNeeded, askPage, askPosted, askQuestion, askSelection, askStart, askZoneOrder, BINARY, type PageQuestion,
} from './rattle.ts';
import { createRecording } from './record-create.ts';
import { isCasePath } from './result.ts';
import { reviewNext } from './reviews.ts';
import { isArea, releases, runTags } from './run-tags.ts';
import { childEnv } from './runner.ts';
import { card, stageBand, stagedModel } from './scenario-page.ts';
import { elapsed } from './scheduler.ts';
import { parseSite } from './site.ts';
import { acceptedDecision, agentVisualProof, readStageProof } from './stage-proof.ts';
import {
  isSlow, latestReviews, modelStage, nextStage, openStore, pageKind, requiredAnswers, reviewState, scenarioState, stageModel, zoneMatches,
  type ActiveBatch, type Run, type ScenarioState,
} from './store.ts';
import type { View } from './views.ts';

const ALL_DOMAINS = ['01-calificare', '02-queue', '03-catalog', '04-admit'] as const;
const FILTER_DOMAIN = process.env.TP2_VECTOR_DOMAIN;
if (FILTER_DOMAIN !== undefined && !(ALL_DOMAINS as readonly string[]).includes(FILTER_DOMAIN)) {
  throw new Error(`INFRA_ERROR: unknown TP2_VECTOR_DOMAIN=${FILTER_DOMAIN}`);
}
const ACTIVE_DOMAINS = FILTER_DOMAIN ? [FILTER_DOMAIN] : [...ALL_DOMAINS];
const FILES = ACTIVE_DOMAINS.map((domain) => fileURLToPath(new URL(`../rattle/rules/${domain}/tests/vectors.jsonl`, import.meta.url)));
const COUNTS = {
  isLiteModel: 46, isFlowModel: 47, readRoutes: 1, eligibleModels: 24, executionModel: 312, acceptedDecision: 216, readStageProof: 350, agentVisualProof: 5,
  reviews: 200, modelStage: 46, nextStage: 4, stageModel: 300, scenarioState: 500, card: 250, enqueue: 350, continueFull: 60,
  queue: 260, enqueueBatch: 346, beginRecording: 87, policies: 74, defaults: 48, analysis: 91, correction: 84, traceId: 18, finishReview: 154, requestReviews: 122,
  reviewers: 40, elapsed: 16, isSlow: 156, pageKind: 175, zoneMatches: 84, listRuns: 255, totals: 40, lots: 98,
  path: 406, catalog: 5, invitations: 20, site: 161, release: 7, runTags: 93, options: 73, install: 39, placement: 404, zoneOrder: 100, groupOrder: 180,
  zones: 30, groups: 40, plan: 290, spec: 64, recording: 136, form: 381,
  ask: 2333, listCases: 258, startBatch: 350, batchStatus: 46, caseReview: 7, caseCorrection: 7,
};
const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'the installed binary is missing: run rattle/run gate';
const root = mkdtempSync(join(tmpdir(), 'rattle-vectors-'));
after(() => rmSync(root, { recursive: true, force: true }));

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const outcome = (work: () => unknown) => {
  try {
    return { value: work() };
  } catch (error) {
    return { error: (error as Error).message };
  }
};
// JSON writes undefined as null in a list and leaves it out of an object. The vectors have null for NaN too.
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));
const places = (state: ScenarioState, runs: readonly Run[]) => ({
  large: state.large && runs.indexOf(state.large), small: state.small && runs.indexOf(state.small),
  playwright: state.playwright && runs.indexOf(state.playwright), next: state.next, complete: state.complete,
});

let folder = 0;
type ProofFiles = { proof: unknown; log?: string; capture?: 'jpeg' | 'text' | 'bad' };
const inRun = (files: ProofFiles, work: (dir: string) => unknown) => {
  const dir = join(root, String(folder++));
  mkdirSync(dir);
  writeFileSync(join(dir, 'stage-proof.json'), JSON.stringify(files.proof));
  if (files.log !== undefined) writeFileSync(join(dir, 'haiku.jsonl'), files.log);
  if (files.capture === 'text') writeFileSync(join(dir, 'triage-text-only'), '');
  else if (files.capture) writeFileSync(join(dir, 'triage.jpeg'), files.capture === 'jpeg' ? Buffer.from([255, 216, 1, 2, 3]) : 'no');
  return outcome(() => work(dir));
};
const inStore = <T>(history: Run[], work: (db: ReturnType<typeof openStore>) => T) => {
  const db = openStore(':memory:');
  try {
    for (const run of history) db.importRun(run);
    return work(db);
  } finally {
    db.close();
  }
};

// Each rule's own arguments, as the old code took them
const RULES: Record<keyof typeof COUNTS, (...input: any[]) => unknown> = {
  ...rules({ elapsed, isSlow, openStore, pageKind, reviewNext, zoneMatches }),
  ...catalogRules({
    catalog, compareGroups, compareZones, ConsoleState, consoleRoutes, correctionToken, createRecording, install, installIo, invitations, isArea, isCasePath, isEval,
    isInvitation, isRootCase: CASE_PATH.test, openStore, parseOptions, parseSite, placement, playwrightPlan, playwrightSpec, releases, runTags,
  }),
  ...admitRules({ automationToken, batchStatus, caseCorrection, caseReview, ConsoleState, consoleRoutes, listCases, openStore, startBatch }),
  // What each lot gives the page, as places in that lot.
  lots: (page, listed) => {
    const { parts, ...shown } = askLots({ page, listed });
    return { ...shown, places: parts.map(({ skip, left }) => Array.from({ length: left }, (_, at) => skip + at)) };
  },
  isLiteModel, isFlowModel, eligibleModels, executionModel, acceptedDecision, modelStage, nextStage, stageModel,
  readRoutes: (...ids: string[]) => {
    const dir = join(root, 'routes');
    mkdirSync(join(dir, 'runners'), { recursive: true });
    writeFileSync(join(dir, 'models.yaml'), JSON.stringify({ route: Object.fromEntries(ids.map((id) => [id, 'claude'])) }));
    writeFileSync(join(dir, 'runners/claude.yaml'), JSON.stringify({ models: { allow: ids } }));
    return [...readRoutes(dir).keys()];
  },
  readStageProof: (files, expected, summary) => inRun(files, (dir) => readStageProof(dir, expected, summary)),
  agentVisualProof: (metrics) => inRun({ proof: null, log: 'log' }, (dir) => agentVisualProof(dir, 'a'.repeat(64), metrics)),
  reviews: (reviews, required) => ({
    latest: [...latestReviews(reviews).values()].map((review) => reviews.indexOf(review)),
    answers: requiredAnswers(required, reviews), state: reviewState(reviews, required),
  }),
  scenarioState: (entry, runs) => places(scenarioState(entry, runs), runs),
  card: (view: View) => {
    const [entry] = view.cases;
    const { state, busy, e2eReady, qualified, modes } = card(view, entry);
    return { ...places(state, view.runs), busy, e2eReady, qualified, model: stagedModel(view, entry), modes, band: sha(stageBand(view, entry).text) };
  },
  enqueue: (history, waiting, saved, run) => inStore(history, (db) => {
    if (waiting) db.enqueue([waiting]);
    if (saved) db.setDefaults(saved, []);
    return outcome(() => db.enqueue([run]));
  }),
  continueFull: (history, parent, ended) => inStore(history, (db) => {
    db.enqueue([parent]);
    return [ended, undefined].flatMap((end) => {
      const claimed = db.claim('t');
      if (!claimed) return [];
      db.finish({ ...claimed, ...end ?? { status: 'passed', actualModel: claimed.model }, endedAt: new Date().toISOString() });
      const child = db.list().find((run) => run.continuedFrom === claimed.id);
      return [child ? child.engine ?? child.stage : null];
    });
  }),
};

type Vector = { rule: keyof typeof COUNTS; input: unknown[]; expected: unknown };
// generate.ts writes -0 as its IEEE-754 bits, since JSON would write 0.
const number = (_: string, value: unknown) =>
  typeof value === 'object' && value !== null && '$bits' in value ? Buffer.from((value.$bits as string).slice(2), 'hex').readDoubleBE() : value;
const vectors = FILES.flatMap((file) => readFileSync(file, 'utf8').trimEnd().split('\n')).map((line) => JSON.parse(line, number) as Vector);

const activeRules = new Set(vectors.map((vector) => vector.rule));
for (const [rule, count] of Object.entries(COUNTS) as [Vector['rule'], number][]) {
  if (FILTER_DOMAIN && !activeRules.has(rule)) continue;
  test(`${rule} answers as before on ${count} vectors`, { skip }, async () => {
    const mine = vectors.filter((vector) => vector.rule === rule);
    assert.equal(mine.length, count);
    for (const [index, { input, expected }] of mine.entries()) {
      // null stands for undefined in the arguments, but not inside them.
      assert.deepEqual(plain(await RULES[rule](...input.map((it) => it ?? undefined))), expected, `${rule} ${index}: ${JSON.stringify(input).slice(0, 2000)}`);
    }
  });
}

if (!FILTER_DOMAIN) {
  test('the vectors have no other rule, and carry -0', () => {
    assert.equal(vectors.length, Object.values(COUNTS).reduce((sum, count) => sum + count, 0));
    assert.ok(vectors.some(({ rule, input }) => rule === 'acceptedDecision' && Object.is((input[0] as { score?: number } | null)?.score, -0)));
  });
}

// JSON cannot carry NaN and the infinities: they reach the rule only as JavaScript numbers.
test('a score of -0 counts as 0, and NaN or an infinity is refused', { skip }, () => {
  const decision = (score: number) => ({
    id: 'gen-1', model: 'google/gemini-decision-2-20261215', provider: 'Google AI Studio', score, mode: 'record',
    opusTrace: '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', opusAccepted: true,
  });
  assert.deepEqual([0, -0, 0.4999, 0.5, NaN, Infinity, -Infinity].map((score) => acceptedDecision(decision(score))), [true, true, true, false, false, false, false]);
});

test('a batch over two cases sees the runs it queued before', { skip }, () => {
  const run = (id: string, casePath: string): Run => ({
    id, casePath, title: 'Caz', status: 'queued', queuedAt: '2026-12-16T11:00:00.000Z', hash: 'a'.repeat(64), target: 't', verifyDb: true, stage: 'large',
    mode: 'full', model: TRIAGE, chain: { smallModel: 'sub/gpt-5.6-luna', playwright: true },
  });
  inStore([], (db) => {
    assert.throws(() => db.enqueue([run('1', 'cases/a.yaml'), run('2', 'cases/b.yaml'), run('3', 'cases/a.yaml')]), /run 3: case cases\/a\.yaml has an active run/);
    assert.equal(db.list().length, 0);
    db.enqueue([run('1', 'cases/a.yaml'), run('2', 'cases/b.yaml')]);
    assert.equal(db.list().length, 2);
  });
});

// Each answer is the one commit 76a550a gives.
test('two runs of one case in the same batch are each checked against its history', { skip }, () => {
  const same = { casePath: 'cases/a.yaml', title: 'Caz', hash: 'a'.repeat(64), target: 't', verifyDb: true };
  const L = { stage: 'large', model: 'claude-opus-5-5' } as const;
  const S = { stage: 'small', model: 'sub/gpt-5.6-luna' } as const;
  const P = { engine: 'playwright' } as const;
  const passed = (minute: number, it: typeof L | typeof S): Run => ({
    ...same, ...it, id: `old-${minute}`, status: 'passed', actualModel: it.model, queuedAt: `2026-12-16T10:0${minute}:00.000Z`,
    startedAt: `2026-12-16T10:0${minute}:10.000Z`, endedAt: `2026-12-16T10:0${minute}:20.000Z`,
  });
  const queue = (history: Run[], batch: (typeof L | typeof S | typeof P)[]) => inStore(history, (db) =>
    db.enqueue(batch.map((it, at): Run => ({ ...same, ...it, id: String(at + 1), status: 'queued', queuedAt: '2026-12-16T11:00:00.000Z' }))));
  queue([], [L, L]);
  queue([passed(1, L)], [S, S]);
  queue([passed(1, L), passed(3, S)], [P, S]);
  assert.throws(() => queue([], [L, S]), /run 2: the case needs stage large/);
  assert.throws(() => queue([passed(1, L)], [S, L]), /run 2: the case needs stage small/);
});

test('a run without a readable start took NaN milliseconds, as before', { skip }, () => {
  const mine = vectors.filter(({ rule, expected }) => rule === 'elapsed' && expected === null);
  assert.ok(mine.length > 0);
  for (const { input: [run, end] } of mine) assert.ok(Number.isNaN(elapsed(run as Run, end as number)), JSON.stringify(run));
});

// listRuns, on the vectors above, checks the page of one record.
test('a history in lots has the page of the whole one', { skip }, () => {
  let seed = 11;
  const pick = <T>(values: readonly T[]) => values[(seed = (seed * 48271) % 2147483647) % values.length];
  const STATUSES = ['queued', 'running', 'passed', 'passed', 'failed', 'failed', 'error', 'interrupted', 'odd'];
  let later = 0;
  for (let round = 0; round < 35; round++) {
    const rows: PageQuestion['rows'] = Array.from({ length: [240, 130, 60, 240, 0, 1][round % 6] }, (_, at) => ({
      status: pick(STATUSES), durationMs: pick([undefined, 10, 60_000, 60_001]), startedAt: pick([undefined, '2026-12-16T10:00:00.000Z']), photo: pick([true, false]), video: pick([true, false]),
      required: pick([[], ['fable']]), reviews: pick([[], [{ id: at, model: 'fable', status: pick(['queued', 'confirmed', 'disputed', 'error'] as const) }]]),
    }));
    // Filters leave few rows, so every other round has none and its later pages are full.
    const filters = round % 2 ? {} : {
      status: pick([undefined, undefined, 'active', 'slow', 'failed']), review: pick([undefined, undefined, 'none', 'attention']), media: pick([undefined, undefined, '1'] as const), video: pick([undefined, true] as const),
    };
    const input: PageQuestion = {
      evals: pick([false, false, false, true]), now: Date.parse('2026-12-16T10:01:00.001Z'), rows, ...filters, page: [undefined, 1, 2, 3, '4', 99, 'x'][round % 7],
    };
    const whole = askPage(input);
    for (const room of [900, 2500]) assert.deepEqual(askPage(input, room), whole, `round ${round}, lots of ${room} bytes`);
    if (whole.page > 1) later++;
  }
  assert.ok(later > 5, `${later}`);
});

// The queries of claim and activeBatches read only the rows that matter. The rules on every row must give the same answer.
test('SQL narrows the rows of a rule without changing its answer', { skip }, () => {
  const file = join(root, 'narrow.sqlite');
  const db = openStore(file);
  const raw = new DatabaseSync(file);
  // A fixed sequence, so a failure repeats.
  let seed = 7;
  const pick = <T>(values: readonly T[]) => values[(seed = (seed * 48271) % 2147483647) % values.length];
  let claimed = 0, active = 0;
  try {
    for (let round = 0; round < 60; round++) {
      raw.exec('delete from runs');
      const insert = raw.prepare('insert or ignore into runs (data) values (?)');
      for (let at = 0; at < 12; at++) insert.run(JSON.stringify({
        id: `r${at}`, casePath: 'cases/a.yaml', title: `Caz ${pick([1, 2, 3])}`, status: pick(['queued', 'queued', 'running', 'passed', 'failed', 'error', 'interrupted', 'lost']),
        queuedAt: `2026-12-16T10:0${pick([0, 1, 2])}:00.000Z`, target: pick([undefined, 'a', 'b', 'portal-local']), blocked: pick([undefined, undefined, true]),
        batchId: pick([undefined, 'b1', 'b2', 'r3']), recording: pick([undefined, undefined, true]), cancelled: pick([undefined, true]),
      }));
      const rows = raw.prepare('select data from runs order by queued_at, rowid').all().map((row) => JSON.parse(String(row.data)) as Run);
      const sides = askBatches(rows.map((run) => ({ id: run.id, batch: run.batchId, status: run.status, recording: !!run.recording, cancelled: !!run.cancelled })));
      // The batches as the rule sees them on every row: rows are oldest first, so a batch starts with its first one.
      const expected = new Map<number, ActiveBatch>();
      for (const [at, { side, first }] of sides.entries()) {
        if (side === 'out') continue;
        const { id, batchId, title, queuedAt } = rows[at];
        const batch = expected.get(first) ?? { id: batchId ?? id, title, queuedAt, queued: 0, running: 0 };
        expected.set(first, { ...batch, title: title < batch.title ? title : batch.title, queued: batch.queued + Number(side === 'queued'), running: batch.running + Number(side === 'running') });
      }
      const order = ({ queuedAt, id }: ActiveBatch) => `${queuedAt} ${id}`;
      const batches = db.activeBatches();
      assert.deepEqual(batches, [...expected.values()].filter(({ queued, running }) => queued + running > 0).sort((a, b) => (order(a) < order(b) ? -1 : 1)), `round ${round}`);
      active += batches.length;
      const target = pick(['a', 'b', 'c', 'portal-local']);
      const place = askClaim(target, rows.map((run) => ({ status: run.status, target: run.target, blocked: !!run.blocked })));
      assert.equal(db.claim(target)?.id, place === undefined ? undefined : rows[place].id, `round ${round}`);
      if (place !== undefined) claimed++;
    }
  } finally {
    raw.close();
    db.close();
  }
  // Neither side of the comparison may be always empty.
  assert.ok(claimed > 10 && claimed < 50 && active > 60, `${claimed} ${active}`);
});

// ['large'] would read 'large' if anything turned it into text.
test('a pack that lists Chat itself keeps the old order of the zones', { skip }, () => {
  // The demo pack leaves Chat out, so no vector gets here. This is the rule of categories.ts at bb5bbe6.
  const listed = ['Motor', 'Chat', 'Rapoarte'];
  const all = [...listed, 'Chat', 'Negrupate', 'Arhivă'];
  const rank = (zone: string) => (all.includes(zone) ? all.indexOf(zone) : all.indexOf('Chat') + 0.5);
  for (const left of [...all, 'Nouă', 'chat']) for (const right of [...all, 'Nouă', 'chat'])
    assert.equal(askZoneOrder({ left, right, listed }), Math.sign(rank(left) - rank(right)), `${left}, ${right}`);
});

test('a field of another type is refused, never converted', { skip }, () => {
  const run: Run = { id: 'x', casePath: 'cases/a.yaml', title: 'Caz', status: 'queued', queuedAt: '2026-12-16T11:00:00.000Z', hash: 'a'.repeat(64),
    target: 't', verifyDb: true, stage: 'large', model: 'claude-opus-5-5' };
  const ask = (over: object, saved?: string, runs: Run[] = []) => askLaunches([{ run: { ...run, ...over }, saved, runs }]);
  assert.deepEqual(ask({}), [{ refusal: undefined, step: undefined }]);
  for (const bad of [['large'], null, {}, 7, true]) {
    const why = JSON.stringify(bad);
    for (const field of ['casePath', 'hash', 'engine', 'stage', 'model', 'mode']) assert.throws(() => ask({ [field]: bad }), /expected a text/, `${field} ${why}`);
    assert.throws(() => ask({}, bad as never), /expected a text/, `saved ${why}`);
    assert.throws(() => ask({}, undefined, [{ ...run, status: bad as never }]), /expected a text/, `status ${why}`);
    assert.throws(() => ask({ chain: { smallModel: bad, playwright: true } }), /expected a text/, `chain ${why}`);
    inStore([], (db) => {
      assert.throws(() => db.enqueue([{ ...run, stage: bad as never }]), /expected a text/, `enqueue ${why}`);
      assert.equal(db.list().length, 0);
    });
    assert.equal(acceptedDecision(bad), false, `decision ${why}`);
    assert.equal(isFlowModel(bad), false, `model ${why}`);
  }
  for (const bad of ['da', null, {}, 1]) assert.throws(() => ask({ chain: { smallModel: 'sub/gpt-5.6-luna', playwright: bad } }), /expected a boolean/);
  for (const bad of [null, 'x', true]) assert.throws(() => ask({ chain: bad }), /expected a chain/);
});

test('a form or a selection with a field of another type is refused, never converted', { skip }, () => {
  const ID = '0123abcd-0123-4567-89ab-0123456789ab';
  const form = { names: ['requestId', 'model', 'target', 'casePath'], requests: [ID], models: ['auto'], targets: ['t'], checks: [], modes: [], engines: [], everies: [],
    cases: 1, parents: 0, rerun: false, offered: [], known: ['t'], test: 't' };
  const entry = { way: { playwright: false, every: false }, model: 'auto', models: [], runs: [],
    entry: { path: 'cases/a.yaml', hash: 'a'.repeat(64), known: true, useless: false, archived: false } };
  const selection = { all: true, playwright: false, cases: [{ path: 'cases/a.yaml', zone: 'Z', group: 'G' }] };
  assert.equal(askLaunchForm(form).flaw, undefined);
  assert.equal(askEntries([entry])[0].flaw, 'unavailable');
  assert.deepEqual(askSelection(selection), { flaw: undefined, marks: ['runs'] });
  for (const bad of [['auto'], null, {}, 7, true] as never[]) {
    const why = JSON.stringify(bad);
    assert.throws(() => askLaunchForm({ ...form, models: [bad] }), TypeError, `form ${why}`);
    assert.throws(() => askLaunchForm({ ...form, client: bad }), TypeError, `client ${why}`);
    assert.throws(() => askEntries([{ ...entry, model: bad }]), TypeError, `entry ${why}`);
    assert.throws(() => askSelection({ ...selection, zone: bad }), TypeError, `zone ${why}`);
    assert.throws(() => askStart({ requestId: bad, playwright: false, model: false }), TypeError, `start ${why}`);
    assert.throws(() => askNeeded({ cases: [{ path: 'a', model: bad, staged: false }] }), TypeError, `needed ${why}`);
  }
  // A word outside its list has no number to travel as.
  for (const bad of ['', 'Full', 'constructor'] as never[]) {
    assert.throws(() => askEntries([{ ...entry, way: { ...entry.way, mode: bad } }]), `mode ${bad}`);
    assert.throws(() => askSelection({ ...selection, cases: [{ ...selection.cases[0], next: bad }] }), `next ${bad}`);
  }
  for (const bad of ['da', null, {}, 1] as never[]) assert.throws(() => askSelection({ ...selection, all: bad }), TypeError);
  for (const bad of [NaN, 1.5, -1, 2 ** 53, '303'] as never[]) {
    assert.throws(() => askPosted(bad), `status ${bad}`);
    assert.throws(() => askLaunchForm({ ...form, cases: bad }), `cases ${bad}`);
  }
  for (const bad of [NaN, Infinity, 1.5, -1, 2 ** 53, '0'] as never[]) assert.equal(askQuestion(bad), 'offset', `offset ${bad}`);
  assert.equal(askQuestion(0), undefined);
});

test('a child process finds the program with only the environment runner.ts gives it', { skip }, () => {
  // An empty HOME: no settings of this machine, so the ids below come only from the rule.
  // The gate's candidate is not installed yet, so the root it waits in comes along.
  const { UNICORN_ORACLE_ROOT } = process.env;
  const env = { ...childEnv('sub/gpt-5.6-luna', root, root, {}, 'k', { PATH: process.env.PATH, HOME: root }),
    ...(UNICORN_ORACLE_ROOT && { UNICORN_ORACLE_ROOT }) };
  const preload = UNICORN_ORACLE_ROOT ? ['--import', fileURLToPath(new URL('../scripts/oracle-root.ts', import.meta.url))] : [];
  const code = `import('${new URL('./models.ts', import.meta.url).href}').then((it) => console.log(it.isLiteModel('sub/gpt-5.6-luna'), it.isLiteModel('x')))`;
  assert.equal(execFileSync(process.execPath, ['--import', 'tsx', ...preload, '-e', code], { env, encoding: 'utf8' }).trim(), 'true false');
});
