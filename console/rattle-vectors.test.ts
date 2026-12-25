// Offline. The answers of the TypeScript rules at commit 76a550a, asked again through the functions the console uses now.
// Needs the binary that rattle/run gate installs, and bwrap, as rattle.test.ts does.
//   pnpm exec tsx --test console/rattle-vectors.test.ts
import assert from 'node:assert/strict';
import child, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eligibleModels, executionModel, isFlowModel, isLiteModel, readRoutes, TRIAGE } from './models.ts';
import { askLaunches, BINARY, ping } from './rattle.ts';
import { childEnv } from './runner.ts';
import { card, stageBand, stagedModel } from './scenario-page.ts';
import { acceptedDecision, agentVisualProof, readStageProof } from './stage-proof.ts';
import { latestReviews, modelStage, nextStage, openStore, requiredAnswers, reviewState, scenarioState, stageModel, type Run, type ScenarioState } from './store.ts';
import type { View } from './views.ts';

const FILE = fileURLToPath(new URL('../rattle/rules/01-calificare/tests/vectors.jsonl', import.meta.url));
const COUNTS = {
  isLiteModel: 46, isFlowModel: 47, readRoutes: 1, eligibleModels: 24, executionModel: 312, acceptedDecision: 216, readStageProof: 350, agentVisualProof: 5,
  reviews: 200, modelStage: 46, nextStage: 4, stageModel: 300, scenarioState: 500, card: 250, enqueue: 350, continueFull: 60,
};
const skip = existsSync(BINARY) || process.env.TP2_REQUIRE_BINARY === '1' ? false : 'lipsește rattle/bin/tp2_core: rulează rattle/run gate';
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
// JSON writes undefined as null in a list and leaves it out of an object.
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
const vectors = readFileSync(FILE, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line, number) as Vector);

for (const [rule, count] of Object.entries(COUNTS) as [Vector['rule'], number][]) {
  test(`${rule} answers as before on ${count} vectors`, { skip }, () => {
    const mine = vectors.filter((vector) => vector.rule === rule);
    assert.equal(mine.length, count);
    for (const [index, { input, expected }] of mine.entries()) {
      // null stands for undefined in the arguments, but not inside them.
      assert.deepEqual(plain(RULES[rule](...input.map((it) => it ?? undefined))), expected, `${rule} ${index}: ${JSON.stringify(input).slice(0, 2000)}`);
    }
  });
}

test('the vectors have no other rule, and carry -0', () => {
  assert.equal(vectors.length, Object.values(COUNTS).reduce((sum, count) => sum + count, 0));
  assert.ok(vectors.some(({ rule, input }) => rule === 'acceptedDecision' && Object.is((input[0] as { score?: number } | null)?.score, -0)));
});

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

// ['large'] would read 'large' if anything turned it into text.
test('a field of another type is refused, never converted', { skip }, () => {
  const run: Run = { id: 'x', casePath: 'cases/a.yaml', title: 'Caz', status: 'queued', queuedAt: '2026-12-16T11:00:00.000Z', hash: 'a'.repeat(64),
    target: 't', verifyDb: true, stage: 'large', model: 'claude-opus-5-5' };
  const ask = (over: object, saved?: string, runs: Run[] = []) => askLaunches([{ run: { ...run, ...over }, saved, runs }]);
  assert.deepEqual(ask({}), [{ refusal: undefined, step: undefined }]);
  for (const bad of [['large'], null, {}, 7, true]) {
    const why = JSON.stringify(bad);
    for (const field of ['casePath', 'hash', 'engine', 'stage', 'model', 'mode']) assert.throws(() => ask({ [field]: bad }), /așteptam text/, `${field} ${why}`);
    assert.throws(() => ask({}, bad as never), /așteptam text/, `saved ${why}`);
    assert.throws(() => ask({}, undefined, [{ ...run, status: bad as never }]), /așteptam text/, `status ${why}`);
    assert.throws(() => ask({ chain: { smallModel: bad, playwright: true } }), /așteptam text/, `chain ${why}`);
    inStore([], (db) => {
      assert.throws(() => db.enqueue([{ ...run, stage: bad as never }]), /așteptam text/, `enqueue ${why}`);
      assert.equal(db.list().length, 0);
    });
    assert.equal(acceptedDecision(bad), false, `decision ${why}`);
    assert.equal(isFlowModel(bad), false, `model ${why}`);
  }
  for (const bad of ['da', null, {}, 1]) assert.throws(() => ask({ chain: { smallModel: 'sub/gpt-5.6-luna', playwright: bad } }), /așteptam da sau nu/);
  for (const bad of [null, 'x', true]) assert.throws(() => ask({ chain: bad }), /așteptam un lanț/);
});

test('a call stuck once is asked again within the same second, and only once', { skip }, (t) => {
  const real = child.spawnSync;
  const limits: number[] = [];
  let stuck = 1;
  t.mock.method(child, 'spawnSync', (file: string, args: string[], options: { timeout: number }) => {
    limits.push(options.timeout);
    // A stuck program uses all its time.
    if (stuck > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.timeout);
    return stuck-- > 0 ? { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) } : real(file, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(ping(Buffer.from('a')).toString(), 'a');
    stuck = 9;
    const start = performance.now();
    assert.throws(() => ping(Buffer.from('a')), /ETIMEDOUT/);
    // One budget for both tries, not one each; the slack is for a loaded machine.
    assert.ok(performance.now() - start < 1200);
    assert.equal(limits.length, 4);
    for (const at of [0, 2]) assert.ok(limits[at] <= 500 && limits[at] + limits[at + 1] <= 1000, limits.join(' '));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a child process finds the program with only the environment runner.ts gives it', { skip }, () => {
  // An empty HOME: no settings of this machine, so the ids below come only from the rule.
  // The gate's candidate is not installed yet, so only its two variables come along.
  const { TP2_RATTLE_BIN, TP2_RATTLE_SHA } = process.env;
  const env = { ...childEnv('sub/gpt-5.6-luna', root, root, {}, 'k', { PATH: process.env.PATH, HOME: root }),
    ...(TP2_RATTLE_BIN && { TP2_RATTLE_BIN, TP2_RATTLE_SHA }) };
  const code = `import('${new URL('./models.ts', import.meta.url).href}').then((it) => console.log(it.isLiteModel('sub/gpt-5.6-luna'), it.isLiteModel('x')))`;
  assert.equal(execFileSync(process.execPath, ['--import', 'tsx', '-e', code], { env, encoding: 'utf8' }).trim(), 'true false');
});
