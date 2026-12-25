// What the console asks Rattle: each record packed as its rule reads it, and the answer unpacked. rattle-transport.ts runs the
// program. Nothing here decides in TypeScript instead. The records are in the specs/Read.antt of the crate that reads them,
// for example rattle/rules/01-calificare/tp2_qualify_wire. Encoders only copy fields, and a field of another type than its
// rule reads throws; the rules are in rattle/rules.
import { createHash } from 'node:crypto';
import { call, HEADER, locate, MAX_BATCH, MAX_FRAME, rattleStatus, verify } from './rattle-transport.ts';
import type { Review, Run, Stage } from './store.ts';

export { ping } from './rattle-transport.ts';
/** For the tests, which are skipped without it. */
export const BINARY = locate().binary;

// ---- Rule calls: rattle/rules/00-wire. A text has its length before it, an optional field a flag, a list its count.

const wrong = (wanted: string, value: unknown) =>
  new TypeError(`Rattle: expected ${wanted}, not ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);

const whole = (value: number, max: number) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new TypeError(`Rattle: expected an integer from 0 to ${max}`);
};

export class Request {
  private bytes = Buffer.allocUnsafe(1024);
  private at = 0;
  /** Where the next bytes go. Take it before this.bytes: it may replace them. */
  private room(size: number) {
    const from = this.at;
    this.at += size;
    if (this.at > this.bytes.length) {
      const bigger = Buffer.allocUnsafe(Math.max(this.at, this.bytes.length * 2));
      this.bytes.copy(bigger, 0, 0, from);
      this.bytes = bigger;
    }
    return from;
  }
  done = () => this.bytes.subarray(0, this.at);
  size = () => this.at;
  /** Bytes another Request wrote. */
  raw = (bytes: Buffer) => { const at = this.room(bytes.length); bytes.copy(this.bytes, at); };
  u8 = (value: number) => { whole(value, 0xff); const at = this.room(1); this.bytes.writeUInt8(value, at); };
  u32 = (value: number) => { whole(value, 0xffff_ffff); const at = this.room(4); this.bytes.writeUInt32LE(value, at); };
  /** An id or a place in a list. */
  u64 = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 0) throw wrong('a whole number from 0', value);
    const at = this.room(8);
    this.bytes.writeBigUInt64LE(BigInt(value), at);
  };
  i64 = (value: number | bigint) => {
    if (typeof value === 'bigint' ? BigInt.asIntN(64, value) !== value : !Number.isSafeInteger(value)) throw wrong('a 64-bit integer', value);
    const at = this.room(8);
    this.bytes.writeBigInt64LE(BigInt(value), at);
  };
  /** The IEEE-754 bits as they are; Rattle counts -0 as 0. */
  score = (value: number) => {
    if (typeof value !== 'number') throw wrong('a score', value);
    const at = this.room(8);
    this.bytes.writeDoubleLE(value, at);
  };
  flag = (value: boolean) => {
    if (typeof value !== 'boolean') throw wrong('a boolean', value);
    this.u8(value ? 1 : 0);
  };
  word = (value: string) => {
    if (typeof value !== 'string') throw wrong('a text', value);
    const size = Buffer.byteLength(value);
    this.u32(size);
    const at = this.room(size);
    this.bytes.write(value, at, 'utf8');
  };
  /** Only undefined is missing. */
  maybe = <T>(value: T | undefined, write: (value: T) => void) => {
    this.flag(value !== undefined);
    if (value !== undefined) write(value);
  };
  list = <T>(values: readonly T[], write: (value: T) => void) => {
    if (!Array.isArray(values)) throw wrong('a list', values);
    this.u32(values.length);
    values.forEach((value) => write(value));
  };
}

/** A number JavaScript holds exactly, or a throw. */
const exact = (value: bigint) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error('Rattle: a number in the reply is over 2^53 - 1, or under its negative');
  return number;
};

export class Reply {
  private at = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  private take(size: number) {
    const from = this.at;
    this.at += size;
    if (this.at > this.bytes.length) throw new Error('Rattle: the reply ends early');
    return from;
  }
  u8 = () => this.bytes.readUInt8(this.take(1));
  u32 = () => this.bytes.readUInt32LE(this.take(4));
  u64 = () => exact(this.bytes.readBigUInt64LE(this.take(8)));
  i64 = () => exact(this.bytes.readBigInt64LE(this.take(8)));
  flag = () => this.oneOf([false, true]);
  word = () => {
    const size = this.u32();
    const from = this.take(size);
    return this.bytes.toString('utf8', from, from + size);
  };
  maybe = <T>(read: () => T) => (this.flag() ? read() : undefined);
  oneOf = <T>(names: readonly T[]) => {
    const code = this.u8();
    if (code >= names.length) throw new Error('Rattle: unknown code in the reply');
    return names[code];
  };
  known = <T>(names: readonly (T | undefined)[]) => {
    const name = this.oneOf(names);
    if (name === undefined) throw new Error('Rattle: unknown code in the reply');
    return name;
  };
  end() {
    if (this.at !== this.bytes.length) throw new Error('Rattle: bytes left in the reply');
  }
}

type Rule<I, O> = { op: number; write: (to: Request, input: I) => void; read: (reply: Reply, input: I) => O };

// The rules are pure, so one binary always gives a record the same answer. A page or a batch asks for all its records in one
// call, and the single questions after it find their answers here. The key has the binary's digest: another binary shares none.
// A full memory drops only the answers not used since the last time it was full, so those a page has just asked for stay.
// Callers share an answer, so all of it is frozen.
const MEMORY = 10_000;
let memory = new Map<string, unknown>();
let older = new Map<string, unknown>();

function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}

function ask<I, O>({ op, write, read }: Rule<I, O>, inputs: readonly I[]): O[] {
  const { sha256 } = rattleStatus().pid === undefined ? verify() : locate();
  const asked = inputs.map((input) => {
    const request = new Request();
    write(request, input);
    const record = request.done();
    return { input, record, key: `${sha256} ${op} ${createHash('sha256').update(record).digest('base64')}` };
  });
  if (memory.size > MEMORY) { older = memory; memory = new Map(); }
  for (const { key } of asked) if (!memory.has(key) && older.has(key)) memory.set(key, older.get(key));
  const missing = [...new Map(asked.filter(({ key }) => !memory.has(key)).map((it) => [it.key, it])).values()];
  if (missing.length) {
    // Split records into <= 8 MiB frames and send frames in <= 64 MiB batches so large histories/catalogs never hit transport caps.
    const lots: (typeof missing)[] = [];
    let size = Infinity;
    for (const it of missing) {
      if (size + it.record.length > MAX_FRAME) { lots.push([]); size = 64; }
      lots[lots.length - 1].push(it);
      size += it.record.length;
    }
    const count = (lot: typeof missing) => { const head = Buffer.alloc(4); head.writeUInt32LE(lot.length); return head; };
    const frames = lots.map((lot) => ({ op, payload: Buffer.concat([count(lot), ...lot.map(({ record }) => record)]) }));
    const replies: Buffer[] = [];
    let batch: typeof frames = [];
    let batchSize = 0;
    const flush = () => {
      if (!batch.length) return;
      replies.push(...call(batch));
      batch = [];
      batchSize = 0;
    };
    for (const frame of frames) {
      const framed = HEADER + frame.payload.length;
      if (batch.length && batchSize + framed > MAX_BATCH) flush();
      batch.push(frame);
      batchSize += framed;
    }
    flush();
    // The gate may install another binary meanwhile, and its answers do not belong under this digest.
    if (locate().sha256 !== sha256) throw new Error('Rattle: the binary changed during the call');
    // All replies are read before any is kept.
    const answers = lots.flatMap((lot, index) => {
      const reply = new Reply(replies[index]);
      if (reply.u32() !== lot.length) throw new Error('Rattle: the reply has another number of records');
      const found = lot.map(({ key, input }) => [key, frozen(read(reply, input))] as const);
      reply.end();
      return found;
    });
    for (const [key, answer] of answers) memory.set(key, answer);
  }
  return asked.map(({ key }) => memory.get(key) as O);
}

const NEXT = ['complete', 'large', 'small', 'playwright'] as const;
type Step = Exclude<(typeof NEXT)[number], 'complete'>;

export type ModelFacts = { safe: boolean; lite: boolean; flow: boolean; stage?: Stage };
const model: Rule<{ id: string; claude: boolean }, ModelFacts> = {
  op: 1,
  write: (to, { id, claude }) => { to.flag(claude); to.word(id); },
  read: (reply) => ({ safe: reply.flag(), lite: reply.flag(), flow: reply.flag(), stage: reply.oneOf([undefined, 'large', 'small']) }),
};
export const askModels = (inputs: readonly { id: string; claude: boolean }[]) => ask(model, inputs);

export type Offer = {
  path: string;
  /** claude: agent-run routes it to the Claude runner; routed: to any runner. */
  models: readonly { id: string; claude: boolean; routed: boolean }[];
  /** The settings model and the case's own. */
  global?: string;
  own?: string;
};
const offeredRecord = (to: Request) => ({ id, claude, routed }: Offer['models'][number]) => { to.word(id); to.flag(claude); to.flag(routed); };
const offer: Rule<Offer, { eligible: string[]; model: string }> = {
  op: 2,
  write: (to, { path, global, own, models }) => {
    to.word(path); to.maybe(global, to.word); to.maybe(own, to.word);
    to.list(models, offeredRecord(to));
  },
  read: (reply, { models }) => ({ eligible: models.filter(() => reply.flag()).map(({ id }) => id), model: reply.word() }),
};
export const askOffers = (inputs: readonly Offer[]) => ask(offer, inputs);

/** A decision whose fields have the right types; whether they hold is Rattle's to say. */
export type DecisionFields = {
  id: string; model: string; provider: string; score: number; mode: string; digest?: string; opusTrace?: string; opusAccepted?: boolean;
};
const is = (type: string, value: unknown) => typeof value === type;
export function decisionFields(value: unknown): DecisionFields | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const it = value as Partial<Record<keyof DecisionFields, unknown>>;
  return [it.id, it.model, it.provider, it.mode].every((field) => is('string', field)) && is('number', it.score)
    && [it.digest, it.opusTrace].every((field) => field === undefined || is('string', field))
    && (it.opusAccepted === undefined || is('boolean', it.opusAccepted)) ? value as DecisionFields : undefined;
}
const decisionRecord = (to: Request) => (it: DecisionFields) => {
  to.word(it.id); to.word(it.model); to.word(it.provider); to.score(it.score); to.word(it.mode);
  to.maybe(it.digest, to.word); to.maybe(it.opusTrace, to.word); to.maybe(it.opusAccepted, to.flag);
};
const decision: Rule<unknown, boolean> = {
  op: 3,
  write: (to, value) => to.maybe(decisionFields(value), decisionRecord(to)),
  read: (reply) => reply.flag(),
};
export const askDecisions = (inputs: readonly unknown[]) => ask(decision, inputs);

export type ProofQuestion = {
  proof: { model: string; hash: string; kind: string; decision?: DecisionFields; runLogSha256?: string };
  expected: { model: string; hash: string };
  /** The model the Midscene summary names. */
  summary?: string;
  /** The screenshot and the agent-run log now on disk; absent when they cannot be used. */
  capture?: { mode: string; digest?: string };
  log?: string;
};
const FLAWS = [undefined, 'malformed', 'other-model', 'other-hash', 'invalid-triage', 'no-capture', 'other-capture', 'visual-summary',
  'other-summary', 'not-opus', 'no-log', 'other-log'] as const;
const proof: Rule<ProofQuestion, (typeof FLAWS)[number]> = {
  op: 4,
  write: (to, { proof, expected, summary, capture, log }) => {
    to.word(proof.model); to.word(proof.hash); to.word(proof.kind);
    to.maybe(proof.decision, decisionRecord(to)); to.maybe(proof.runLogSha256, to.word);
    to.word(expected.model); to.word(expected.hash); to.maybe(summary, to.word);
    to.maybe(capture, (it) => { to.word(it.mode); to.maybe(it.digest, to.word); });
    to.maybe(log, to.word);
  },
  read: (reply) => reply.oneOf(FLAWS),
};
export const askProof = (input: ProofQuestion) => ask(proof, [input])[0];

const metrics: Rule<readonly string[], boolean> = { op: 5, write: (to, models) => to.list(models, to.word), read: (reply) => reply.flag() };
export const askOnlyOpus = (models: readonly string[]) => ask(metrics, [models])[0];

type StoredReview = Pick<Review, 'id' | 'model' | 'status'>;
const reviewRecord = (to: Request) => (it: StoredReview) => { to.u64(it.id); to.word(it.model); to.word(it.status); };
export type ReviewQuestion = { required: readonly string[]; reviews: readonly StoredReview[] };
const review: Rule<ReviewQuestion, { newest: (number | undefined)[]; answers: number; state: 'none' | 'pending' | 'validated' | 'attention' }> = {
  op: 6,
  write: (to, { required, reviews }) => {
    to.list(required, to.word);
    to.list(reviews, reviewRecord(to));
  },
  read: (reply, { reviews }) => ({
    newest: reviews.map(() => reply.maybe(reply.u64)), answers: reply.u64(),
    state: reply.oneOf(['none', 'pending', 'validated', 'attention'] as const),
  }),
};
export const askReviews = (inputs: readonly ReviewQuestion[]) => ask(review, inputs);

const when = (text: string | undefined) => {
  const at = Date.parse(text ?? '');
  return Number.isNaN(at) ? undefined : at;
};
const runRecord = (to: Request) => (run: Run) => {
  to.word(run.casePath); to.maybe(run.hash, to.word); to.flag(!!run.recording); to.maybe(run.engine, to.word);
  to.maybe(run.stage, to.word); to.word(run.status); to.maybe(run.model, to.word); to.maybe(run.actualModel, to.word);
  to.maybe(decisionFields(run.decision), decisionRecord(to)); to.maybe(when(run.startedAt), to.i64); to.maybe(when(run.endedAt), to.i64);
  to.flag(run.verifyDb === true);
};

export type CaseQuestion = {
  path: string;
  hash: string;
  playwright?: boolean;
  /** The answers of operations 38 and 46. */
  invitation?: boolean;
  archived?: boolean;
  /** The catalog entry has an error. */
  broken?: boolean;
  /** The console offers the test target. */
  test?: boolean;
  models?: readonly string[];
  preferred?: string;
  /** Newest first. The program reads only this version's runs. */
  runs?: readonly Run[];
};
type Look = 'blocked' | 'passed' | 'failed' | 'active' | 'current';
const LOOKS: readonly (Look | undefined)[] = [undefined, 'blocked', 'passed', 'failed', 'active', 'current'];
const MODES = ['full', 'large', 'small', 'playwright'] as const;
export type CaseAnswer = {
  /** Places in runs. */
  large?: number;
  small?: number;
  playwright?: number;
  next: (typeof NEXT)[number];
  /** The model stage to run now. */
  stage: Stage;
  busy: boolean;
  e2eReady: boolean;
  qualified: boolean;
  modes: (typeof MODES)[number][];
  looks: Record<Step, Look>;
  /** Each stage's model, '' when none is offered. */
  models: Record<Stage, string>;
};
const caseRule: Rule<CaseQuestion, CaseAnswer> = {
  op: 7,
  write: (to, it) => {
    to.word(it.path); to.word(it.hash); to.maybe(it.playwright, to.flag);
    to.flag(!!it.invitation); to.flag(!!it.broken); to.flag(!!it.test); to.flag(!!it.archived);
    to.list(it.models ?? [], to.word); to.maybe(it.preferred, to.word); to.list(it.runs ?? [], runRecord(to));
  },
  read: (reply) => ({
    large: reply.maybe(reply.u64), small: reply.maybe(reply.u64), playwright: reply.maybe(reply.u64),
    next: reply.oneOf(NEXT), stage: reply.known<Stage>([undefined, 'large', 'small']),
    busy: reply.flag(), e2eReady: reply.flag(), qualified: reply.flag(), modes: MODES.filter(() => reply.flag()),
    looks: { large: reply.known(LOOKS), small: reply.known(LOOKS), playwright: reply.known(LOOKS) },
    models: { large: reply.word(), small: reply.word() },
  }),
};
export const askCases = (inputs: readonly CaseQuestion[]) => ask(caseRule, inputs);

const REFUSALS = [undefined, 'hash', 'path', 'recording', 'playwright-extras', 'too-early', 'engine', 'stage', 'class', 'mode', 'mode-stage',
  'database', 'chain', 'saved', 'no-chain', 'needs'] as const;
export type LaunchQuestion = { run: Run; saved?: string; runs: readonly Run[] };
const requestRecord = (to: Request) => (run: Run) => {
  // Without a hash there is no version: an empty one is refused as such.
  to.word(run.casePath); to.word(run.hash === undefined ? '' : run.hash); to.flag(run.recording !== undefined);
  to.maybe(run.engine, to.word); to.maybe(run.stage, to.word); to.maybe(run.model, to.word); to.maybe(run.mode, to.word);
  to.maybe(run.chain, (chain: Partial<NonNullable<Run['chain']>>) => {
    if (typeof chain !== 'object' || chain === null) throw wrong('a chain', chain);
    to.maybe(chain.smallModel, to.word); to.maybe(chain.playwright, to.flag);
  });
  to.flag(run.verifyDb === true);
};
const LAUNCH_STEPS = [undefined, 'large', 'small', 'playwright'] as const;
const launch: Rule<LaunchQuestion, { refusal: (typeof REFUSALS)[number]; step?: Step }> = {
  op: 8,
  write: (to, { run, saved, runs }) => { requestRecord(to)(run); to.maybe(saved, to.word); to.list(runs, runRecord(to)); },
  read: (reply) => ({ refusal: reply.oneOf(REFUSALS), step: reply.oneOf(LAUNCH_STEPS) }),
};
export const askLaunches = (inputs: readonly LaunchQuestion[]) => ask(launch, inputs);

/** parent: the ended full run's place in runs; chain: whether Playwright follows, absent without a chain. */
export type ContinueQuestion = { path: string; hash: string; chain?: boolean; parent: number; runs: readonly Run[] };
const next: Rule<ContinueQuestion, Step | undefined> = {
  op: 9,
  write: (to, it) => {
    to.word(it.path); to.word(it.hash); to.maybe(it.chain, to.flag); to.u64(it.parent); to.list(it.runs, runRecord(to));
  },
  read: (reply) => reply.oneOf([undefined, 'large', 'small', 'playwright'] as const),
};
export const askNextRun = (input: ContinueQuestion) => ask(next, [input])[0];

const step: Rule<(typeof NEXT)[number], Stage> = {
  op: 11,
  write: (to, name) => to.u8(NEXT.indexOf(name)),
  read: (reply) => reply.known<Stage>([undefined, 'large', 'small']),
};
export const askStage = (name: (typeof NEXT)[number]) => ask(step, [name])[0];

// ---- The queue and the history: rattle/rules/02-queue. The records are in tp2_queue_wire and tp2_history_wire, specs/Read.antt.

/** A field that may have any type: Rattle refuses a missing one with the rule's own message. */
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const texts = (value: unknown) => (Array.isArray(value) && value.every((it) => typeof it === 'string') ? value as string[] : undefined);
const words = (to: Request) => (values: readonly string[]) => to.list(values, to.word);
/** Whole milliseconds. Rounded up, a time is past a whole limit exactly when it was; one that is no number is missing. */
const millis = (value: unknown) =>
  typeof value !== 'number' || Number.isNaN(value) ? undefined
  : Math.min(Number.MAX_SAFE_INTEGER, Math.max(-Number.MAX_SAFE_INTEGER, Math.ceil(value)));

export type StatusFacts = { ended: boolean; finished: boolean; failed: boolean; answered: boolean };
const status: Rule<string, StatusFacts> = {
  op: 13,
  write: (to, word) => to.word(word),
  read: (reply) => ({ ended: reply.flag(), finished: reply.flag(), failed: reply.flag(), answered: reply.flag() }),
};
export const askStatuses = (words: readonly string[]) => ask(status, words);

export type Admission = {
  path: string;
  /** The answer of operation 38. */
  invitation: boolean;
  ownModel?: string;
  globalModel?: string;
  /** [] is the case's explicit off. */
  ownReviewers?: readonly string[];
  globalReviewers: readonly string[];
  known: readonly string[];
  /** The case's history, newest first, needed only when a run of the batch follows the stages. */
  runs: readonly Run[];
  active: readonly { id: string; mode: string }[];
  /** This case's runs of the batch, in its order; stored: the id is already in the store or earlier in the batch. */
  entries: readonly { run: Run; stored: boolean }[];
};
const REASONS = [undefined, 'not-queued', 'continuation', 'reviewer', 'invitation', 'stage', 'model', 'busy'] as const;
export type AdmissionAnswer = {
  /** The reviewers a new run freezes, absent for an evaluation. */
  reviewers?: string[];
  /** One of them is no longer available. */
  lost: boolean;
  /** The first run that stays out: its place in entries. */
  refused?: { at: number; reason: Exclude<(typeof REASONS)[number], undefined>; refusal: (typeof REFUSALS)[number]; step?: Step };
};
const admission: Rule<Admission, AdmissionAnswer> = {
  op: 14,
  write: (to, it) => {
    to.word(it.path); to.flag(it.invitation); to.maybe(it.ownModel, to.word); to.maybe(it.globalModel, to.word);
    to.maybe(it.ownReviewers, words(to)); words(to)(it.globalReviewers); words(to)(it.known);
    to.list(it.runs, (run) => to.word(run.queuedAt)); to.list(it.runs, runRecord(to));
    to.list(it.active, ({ id, mode }) => { to.word(id); to.word(mode); });
    to.list(it.entries, ({ run, stored }) => {
      to.word(run.id); to.word(run.queuedAt); to.word(run.status); to.flag(run.continuedFrom !== undefined); to.flag(stored);
      to.maybe(run.target, to.word); requestRecord(to)(run); runRecord(to)(run);
    });
  },
  read: (reply) => {
    const reviewers = reply.maybe(() => Array.from({ length: reply.u64() }, reply.word));
    const lost = reply.flag();
    const reason = reply.oneOf(REASONS);
    if (reason === undefined) return { reviewers, lost };
    const refusal = reply.oneOf(REFUSALS);
    const step = reply.oneOf(LAUNCH_STEPS);
    return { reviewers, lost, refused: { reason, refusal, step, at: reply.u64() } };
  },
};
export const askAdmissions = (inputs: readonly Admission[]) => ask(admission, inputs);

const RECORDING = [undefined, 'state', 'target', 'start', 'extras', 'path', 'awaited'] as const;
const recording: Rule<{ run: Run; awaited: readonly string[] }, (typeof RECORDING)[number]> = {
  op: 15,
  write: (to, { run, awaited }) => {
    to.maybe(text(run.status), to.word); to.flag(run.recording === true); to.flag(run.verifyDb === true); to.maybe(text(run.target), to.word);
    to.maybe(when(text(run.startedAt)), to.i64); to.flag(run.hash !== undefined); to.flag(run.model !== undefined);
    to.flag(run.mode !== undefined); to.flag(run.chain !== undefined); to.flag(run.continuedFrom !== undefined);
    to.maybe(text(run.casePath), to.word); words(to)(awaited);
  },
  read: (reply) => reply.oneOf(RECORDING),
};
/** Why a recording does not start; awaited: the targets of the queued runs. */
export const askRecording = (run: Run, awaited: readonly string[]) => ask(recording, [{ run, awaited }])[0];

export type Waiting = { status: string; target?: string; blocked: boolean };
const waitingRecord = (to: Request) => (it: Waiting) => { to.word(it.status); to.maybe(it.target, to.word); to.flag(it.blocked); };
const claim: Rule<{ target: string; runs: readonly Waiting[] }, number | undefined> = {
  op: 16,
  write: (to, { target, runs }) => { to.word(target); to.list(runs, waitingRecord(to)); },
  read: (reply) => reply.maybe(reply.u64),
};
/** The place of the run a target takes; runs come oldest first. */
export const askClaim = (target: string, runs: readonly Waiting[]) => ask(claim, [{ target, runs }])[0];

export type Ending = { hash: boolean; cancelled: boolean; reviewers: 'nobody' | 'frozen' | 'global'; continues: boolean };
const finish: Rule<{ report: Run; stored?: Run }, Ending | 'refused' | 'ignored'> = {
  op: 17,
  write: (to, { report, stored }) => {
    to.word(report.status); to.flag(report.blocked === true);
    to.maybe(stored, (run) => {
      to.word(run.casePath); to.word(run.status); to.flag(!!run.recording); to.flag(!!run.cancelled); to.maybe(run.mode, to.word);
      to.flag(run.requiredReviewModels !== undefined);
    });
  },
  read: (reply) => {
    const kind = reply.oneOf(['refused', 'ignored', 'saved'] as const);
    if (kind !== 'saved') return kind;
    return { hash: reply.flag(), cancelled: reply.flag(), reviewers: reply.oneOf(['nobody', 'frozen', 'global'] as const), continues: reply.flag() };
  },
};
export const askFinish = (report: Run, stored: Run | undefined) => ask(finish, [{ report, stored }])[0];

export type Member = { id: string; batch?: string; status: string; recording: boolean; cancelled: boolean };
/** first: the place of the first run of the same batch. */
export type Side = { side: 'out' | 'queued' | 'running' | 'stopping'; first: number };
const batches: Rule<{ wanted?: string; members: readonly Member[] }, Side[]> = {
  op: 18,
  write: (to, { wanted, members }) => {
    to.maybe(wanted, to.word);
    to.list(members, (it) => { to.word(it.id); to.maybe(it.batch, to.word); to.word(it.status); to.flag(it.recording); to.flag(it.cancelled); });
  },
  read: (reply, { members }) => members.map(() => ({ side: reply.oneOf(['out', 'queued', 'running', 'stopping'] as const), first: reply.u64() })),
};
export const askBatches = (members: readonly Member[], wanted?: string) => ask(batches, [{ wanted, members }])[0];

export type UnblockQuestion = Waiting & { id: string; wantedTarget?: string; wantedId?: string };
const unblock: Rule<UnblockQuestion, boolean> = {
  op: 19,
  write: (to, it) => { waitingRecord(to)(it); to.maybe<string>(it.id, to.word); to.maybe(it.wantedTarget, to.word); to.maybe(it.wantedId, to.word); },
  read: (reply) => reply.flag(),
};
export const askUnblocks = (inputs: readonly UnblockQuestion[]) => ask(unblock, inputs);

export type Shelved = { status: string; blocked: boolean; archived: boolean };
const shelf: Rule<readonly (Shelved | undefined)[], { each: boolean[]; all: boolean }> = {
  op: 20,
  write: (to, runs) => to.list(runs, (run) => to.maybe(run, (it) => { to.word(it.status); to.flag(it.blocked); to.flag(it.archived); })),
  read: (reply, runs) => ({ each: runs.map(() => reply.flag()), all: reply.flag() }),
};
/** Which runs can be archived; an absent one is not in the store. */
export const askArchivable = (runs: readonly (Shelved | undefined)[]) => ask(shelf, [runs])[0];

/** An absent field keeps the saved choice. The fields come unchecked. */
export type ChoicesQuestion = { paths: unknown; model?: unknown; reviewers?: unknown; known: readonly string[] };
const choices: Rule<ChoicesQuestion, 'paths' | 'model' | 'reviewers' | undefined> = {
  op: 21,
  write: (to, { paths, model, reviewers, known }) => {
    to.maybe(texts(paths), words(to)); to.flag(model !== undefined); to.maybe(text(model), to.word);
    to.flag(reviewers !== undefined); to.maybe(texts(reviewers), words(to)); words(to)(known);
  },
  read: (reply) => reply.oneOf([undefined, 'paths', 'model', 'reviewers'] as const),
};
export const askChoices = (input: ChoicesQuestion) => ask(choices, [input])[0];

const note: Rule<{ body: unknown; author: unknown; videoSec: unknown; status?: string }, 'body' | 'author' | 'second' | 'missing' | 'active' | undefined> = {
  op: 22,
  write: (to, { body, author, videoSec, status }) => {
    to.maybe(text(body), to.word); to.maybe(text(author), to.word); to.flag(videoSec !== undefined);
    // Adding 0 turns -0 into 0.
    to.score(typeof videoSec === 'number' ? videoSec + 0 : NaN); to.maybe(status, to.word);
  },
  read: (reply) => reply.oneOf([undefined, 'body', 'author', 'second', 'missing', 'active'] as const),
};
/** status: the run's, absent when there is no such run. */
export const askNote = (input: { body: unknown; author: unknown; videoSec: unknown; status?: string }) => ask(note, [input])[0];

export type RequestQuestion = {
  known: readonly string[];
  models: readonly string[];
  runs: readonly { status?: string; path: string; reviews: readonly StoredReview[] }[];
};
const requested: Rule<RequestQuestion, { accepted: boolean; due: boolean[][] }> = {
  op: 23,
  write: (to, { known, models, runs }) => {
    words(to)(known); words(to)(models);
    to.list(runs, ({ status, path, reviews }) => { to.maybe(status, to.word); to.word(path); to.list(reviews, reviewRecord(to)); });
  },
  read: (reply, { models, runs }) => ({ accepted: reply.flag(), due: runs.map(() => models.map(() => reply.flag())) }),
};
/** due: for each run, whether each model is asked now. */
export const askRequest = (input: RequestQuestion) => ask(requested, [input])[0];

const opinion: Rule<{ status: unknown; body: string; traceId: unknown }, 'status' | 'body' | 'trace' | undefined> = {
  op: 24,
  write: (to, { status, body, traceId }) => {
    to.maybe(text(status), to.word); to.maybe<string>(body, to.word); to.flag(traceId !== undefined); to.maybe(text(traceId), to.word);
  },
  read: (reply) => reply.oneOf([undefined, 'status', 'body', 'trace'] as const),
};
export const askOpinion = (input: { status: unknown; body: string; traceId: unknown }) => ask(opinion, [input])[0];

export type RetryQuestion = { review: StoredReview; reviews: readonly StoredReview[]; status: string; required: readonly string[] };
const retry: Rule<RetryQuestion, boolean> = {
  op: 25,
  write: (to, { review, reviews, status, required }) => {
    reviewRecord(to)(review); to.list(reviews, reviewRecord(to)); to.word(status); words(to)(required);
  },
  read: (reply) => reply.flag(),
};
export const askRetries = (inputs: readonly RetryQuestion[]) => ask(retry, inputs);

export type CorrectionQuestion = { path: unknown; invitation: boolean; hash: unknown; author: unknown; body: unknown };
const correction: Rule<CorrectionQuestion, 'path' | 'hash' | 'author' | 'body' | undefined> = {
  op: 26,
  write: (to, it) => {
    to.maybe(text(it.path), to.word); to.flag(it.invitation);
    to.maybe(text(it.hash), to.word); to.maybe(text(it.author), to.word); to.maybe(text(it.body), to.word);
  },
  read: (reply) => reply.oneOf([undefined, 'path', 'hash', 'author', 'body'] as const),
};
export const askCorrection = (input: CorrectionQuestion) => ask(correction, [input])[0];

const trace: Rule<string, boolean> = { op: 27, write: (to, id) => to.word(id), read: (reply) => reply.flag() };
export const askTrace = (id: unknown) => typeof id === 'string' && ask(trace, [id])[0];

const elapsed: Rule<{ run: Pick<Run, 'queuedAt' | 'startedAt'>; end: number }, number | undefined> = {
  op: 28,
  write: (to, { run, end }) => {
    to.i64(end); to.flag(run.startedAt !== undefined); to.maybe(when(run.startedAt), to.i64); to.maybe(when(run.queuedAt), to.i64);
  },
  read: (reply) => reply.maybe(reply.i64),
};
/** The milliseconds a run took until end, absent when its start cannot be read. */
export const askElapsed = (run: Pick<Run, 'queuedAt' | 'startedAt'>, end: number) => ask(elapsed, [{ run, end }])[0];

const loops: Rule<{ indexed: number; targets: number }, { behind: boolean; local: boolean }> = {
  op: 29,
  write: (to, { indexed, targets }) => { to.u64(indexed); to.u64(targets); },
  read: (reply) => ({ behind: reply.flag(), local: reply.flag() }),
};
export const askLoops = (input: { indexed: number; targets: number }) => ask(loops, [input])[0];

/** A switch from a link, '1', or from a call, true. */
export type Switch = string | boolean | undefined;
const switchRecord = (to: Request) => (it: Switch) => { to.flag(it === true); to.maybe(text(it), to.word); };
export type ViewQuestion = {
  link: { case?: string; kind?: string; zone?: string; group?: string };
  archive?: Switch;
  places: readonly { path: string; zone: string; group: string }[];
};
const view: Rule<ViewQuestion, { evals: boolean; archive: boolean; shown: boolean[] }> = {
  op: 30,
  write: (to, { link, archive, places }) => {
    to.maybe(link.case, to.word); to.maybe(link.kind, to.word); to.maybe(link.zone, to.word); to.maybe(link.group, to.word);
    switchRecord(to)(archive); to.list(places, (it) => { to.word(it.path); to.word(it.zone); to.word(it.group); });
  },
  read: (reply, { places }) => ({ evals: reply.flag(), archive: reply.flag(), shown: places.map(() => reply.flag()) }),
};
export const askView = (input: ViewQuestion) => ask(view, [input])[0];

export type ZoneQuestion = { evals: boolean; filter?: string; zone: string };
const zone: Rule<ZoneQuestion, boolean> = {
  op: 31,
  write: (to, it) => { to.flag(it.evals); to.maybe(it.filter, to.word); to.word(it.zone); },
  read: (reply) => reply.flag(),
};
export const askZones = (inputs: readonly ZoneQuestion[]) => ask(zone, inputs);

export type SlowQuestion = { run: Pick<Run, 'casePath' | 'status' | 'durationMs' | 'startedAt'>; now: number };
const slow: Rule<SlowQuestion, boolean> = {
  op: 32,
  write: (to, { run, now }) => {
    to.word(run.casePath); to.word(run.status); to.maybe(millis(run.durationMs), to.i64); to.maybe(when(run.startedAt), to.i64); to.i64(now);
  },
  read: (reply) => reply.flag(),
};
export const askSlow = (inputs: readonly SlowQuestion[]) => ask(slow, inputs);

const COUNTERS = ['queued', 'running', 'passed', 'failed', 'error', 'interrupted', 'all', 'active', 'slow', 'total', 'photo', 'video'] as const;
export type PageQuestion = {
  evals: boolean;
  now: number;
  media?: Switch;
  video?: Switch;
  photo?: Switch;
  status?: string;
  review?: string;
  page?: string | number;
  /** In the order of the list, with the reviews only when the page filters by them. */
  rows: readonly { status: string; durationMs?: unknown; startedAt?: string; photo: boolean; video: boolean; required?: readonly string[]; reviews?: readonly StoredReview[] }[];
};
type Counts = Record<(typeof COUNTERS)[number], number>;
export type PageAnswer = Counts & { pages: number; page: number; places: number[] };
/** Neighbouring rows, already encoded; first: the place of its first row in the whole history. */
type Lot = { first: number; count: number; bytes: Buffer };
type LotQuestion = Omit<PageQuestion, 'rows'> & { lot: Lot };
const countsOf = (count: (name: keyof Counts) => number) => Object.fromEntries(COUNTERS.map((name) => [name, count(name)])) as Counts;
const placesOf = (reply: Reply) => Array.from({ length: reply.u64() }, reply.u64);
const filtersRecord = (to: Request) => (it: LotQuestion) => {
  to.flag(it.evals); to.i64(it.now); switchRecord(to)(it.media); switchRecord(to)(it.video); switchRecord(to)(it.photo);
  to.word(it.status ?? ''); to.word(it.review ?? '');
};
const askedPage = (to: Request) => (page: PageQuestion['page']) => to.maybe(millis(Math.floor(Number(page))), to.i64);
const lotRecord = (to: Request) => ({ count, bytes }: Lot) => { to.u32(count); to.raw(bytes); };
const pageRule: Rule<LotQuestion, PageAnswer> = {
  op: 33,
  write: (to, it) => { filtersRecord(to)(it); askedPage(to)(it.page); lotRecord(to)(it.lot); },
  read: (reply) => ({ ...countsOf(() => reply.u64()), pages: reply.u64(), page: reply.u64(), places: placesOf(reply) }),
};

/** listed: how many runs each lot lists. A part is what a lot gives the page: its listed runs after the first `skip`, `left` of them. */
export type LotsQuestion = { page?: string | number; listed: readonly number[] };
type Part = { skip: number; left: number };
const lotsRule: Rule<LotsQuestion, { pages: number; page: number; parts: Part[] }> = {
  op: 35,
  write: (to, { page, listed }) => { askedPage(to)(page); to.list(listed, to.u64); },
  read: (reply, { listed }) => ({ pages: reply.u64(), page: reply.u64(), parts: listed.map(() => ({ skip: reply.u64(), left: reply.u64() })) }),
};
export const askLots = (input: LotsQuestion) => ask(lotsRule, [input])[0];

const partRule: Rule<LotQuestion & Part, number[]> = {
  op: 36,
  write: (to, it) => { filtersRecord(to)(it); to.u64(it.skip); to.u64(it.left); lotRecord(to)(it.lot); },
  read: placesOf,
};

/** The rows in lots of at most `room` bytes; a longer row is a lot of its own. No rows are one empty lot. */
function lotsOf(rows: PageQuestion['rows'], room: number): Lot[] {
  const to = new Request();
  const starts = [{ first: 0, at: 0 }];
  rows.forEach((row, first) => {
    const at = to.size();
    to.word(row.status); to.maybe(millis(row.durationMs), to.i64); to.maybe(when(row.startedAt), to.i64); to.flag(row.photo); to.flag(row.video);
    words(to)(row.required ?? []); to.list(row.reviews ?? [], reviewRecord(to));
    const start = starts[starts.length - 1];
    if (first > start.first && to.size() - start.at > room) starts.push({ first, at });
  });
  const ends = [...starts.slice(1), { first: rows.length, at: to.size() }];
  return starts.map(({ first, at }, index) => ({ first, count: ends[index].first - first, bytes: to.done().subarray(at, ends[index].at) }));
}

/** The page of a history of any length. A usual one is one record. A longer one goes in lots: each is counted, Rattle shares the
 * page between them, and those with a part in it are asked for its runs. Each lot is its own call, so each has the whole timeout. */
export function askPage({ rows, ...input }: PageQuestion, room = MAX_FRAME / 2): PageAnswer {
  const lots = lotsOf(rows, room);
  const answers = lots.map((lot) => ask(pageRule, [{ ...input, lot }])[0]);
  if (lots.length === 1) return answers[0];
  const { pages, page, parts } = askLots({ page: input.page, listed: answers.map(({ total }) => total) });
  const places = lots.flatMap((lot, at) => (parts[at].left ? ask(partRule, [{ ...input, lot, ...parts[at] }])[0].map((place) => lot.first + place) : []));
  return { ...countsOf((name) => answers.reduce((sum, answer) => sum + answer[name], 0)), pages, page, places };
}

export type TotalsQuestion = { path: string; status: string; archived: boolean; evals?: boolean; archive: boolean };
const totals: Rule<TotalsQuestion, { counted: boolean; running: boolean; failed: boolean }> = {
  op: 34,
  write: (to, it) => { to.word(it.path); to.word(it.status); to.flag(it.archived); to.maybe(it.evals, to.flag); to.flag(it.archive); },
  read: (reply) => ({ counted: reply.flag(), running: reply.flag(), failed: reply.flag() }),
};
export const askTotals = (inputs: readonly TotalsQuestion[]) => ask(totals, inputs);

// ---- The catalog: rattle/rules/03-catalog. The records are in tp2_catalog_wire, specs/Read.antt, and in tp2_paths_wire.

export type PathFacts = {
  /** cases/<slug>.yaml, the only cases with stages. */
  root: boolean;
  /** Any YAML case a Midscene summary may name. */
  relative: boolean;
  evaluation: boolean;
  place: 'outside' | 'bad-root' | 'root' | 'nested';
  /** The text is no path but the area of a case, pack/cube/action. */
  area: boolean;
};
const pathRule: Rule<string, PathFacts> = {
  op: 37,
  write: (to, path) => to.word(path),
  read: (reply) => ({
    root: reply.flag(), relative: reply.flag(), evaluation: reply.flag(), place: reply.oneOf(['outside', 'bad-root', 'root', 'nested'] as const), area: reply.flag(),
  }),
};
export const askPaths = (paths: readonly string[]) => ask(pathRule, paths);

export type Invitation = {
  mode: 'shared' | 'auto' | 'multiple' | 'cold' | 'refused' | 'client' | 'admin' | 'reader';
  front: 'portal' | 'staff' | 'client';
  group: 'invitations' | 'access' | 'clients' | 'roles';
  /** It has a page of its own, without the rooms of the portal. */
  standalone: boolean;
};
const invitation: Rule<string, Invitation | undefined> = {
  op: 38,
  write: (to, path) => to.word(path),
  read: (reply) => {
    const mode = reply.oneOf([undefined, 'shared', 'auto', 'multiple', 'cold', 'refused', 'client', 'admin', 'reader'] as const);
    return mode && {
      mode, front: reply.oneOf(['portal', 'staff', 'client'] as const), group: reply.oneOf(['invitations', 'access', 'clients', 'roles'] as const), standalone: reply.flag(),
    };
  },
};
/** The local scenario of each path, absent for any other case. */
export const askInvitations = (paths: readonly string[]) => ask(invitation, paths);

const SITE = ['testUrl', 'origin', 'consoleHost', 'reportHost', 'lanIp', 'protocol', 'username', 'password', 'search', 'hash', 'image'] as const;
/** origin: that of testUrl; protocol to hash: the parts of the gateway's address, as URL splits them. */
export type SiteQuestion = Record<(typeof SITE)[number], string>;
const siteRule: Rule<SiteQuestion, boolean> = { op: 39, write: (to, it) => SITE.forEach((name) => to.word(it[name])), read: (reply) => reply.flag() };
export const askSite = (input: SiteQuestion) => ask(siteRule, [input])[0];

const commit: Rule<string, string | undefined> = { op: 40, write: (to, text) => to.word(text), read: (reply) => reply.maybe(reply.word) };
/** The first characters of a commit, absent for a text that is none. */
export const askCommit = (text: string) => ask(commit, [text])[0];

export type Label = { exact: boolean; tag: string; after: string; commit: string };
const label: Rule<string, Label | undefined> = {
  op: 41,
  write: (to, text) => to.word(text),
  read: (reply) => reply.maybe(() => ({ exact: reply.flag(), tag: reply.word(), after: reply.word(), commit: reply.word() })),
};
/** What `git describe --long` said, absent for any other text. */
export const askLabels = (texts: readonly string[]) => ask(label, texts);

const head: Rule<{ entries: readonly number[]; second?: number }, number | undefined> = {
  op: 42,
  write: (to, { entries, second }) => { to.list(entries, to.i64); to.maybe(second, to.i64); },
  read: (reply) => reply.maybe(reply.u64),
};
/** The place of the reflog entry in force at this second; the entries are the seconds of the reflog, newest first. */
export const askHead = (entries: readonly number[], second: number | undefined) => ask(head, [{ entries, second }])[0];

const installOptions: Rule<readonly string[], { ref?: number; prefix?: number } | undefined> = {
  op: 43,
  write: (to, args) => to.list(args, to.word),
  read: (reply) => reply.maybe(() => ({ ref: reply.maybe(reply.u64), prefix: reply.maybe(reply.u64) })),
};
/** The places of the values in args, absent when the arguments are refused. */
export const askInstallOptions = (args: readonly string[]) => ask(installOptions, [args])[0];

const ref: Rule<string, 'missing' | 'dashed' | undefined> = {
  op: 44, write: (to, name) => to.word(name), read: (reply) => reply.oneOf([undefined, 'missing', 'dashed'] as const),
};
export const askRef = (name: string) => ask(ref, [name])[0];

const releaseId: Rule<{ version: unknown; commit: string }, string | undefined> = {
  op: 45,
  write: (to, { version, commit }) => { to.maybe(text(version), to.word); to.word(commit); },
  read: (reply) => reply.maybe(reply.word),
};
/** The folder of a release, absent when package.json has no valid version. */
export const askReleaseId = (version: unknown, commit: string) => ask(releaseId, [{ version, commit }])[0];

export type Naming = readonly (readonly [tag: string, name: string])[];
export type PackQuestion = {
  rules: readonly { tags: readonly string[]; zone: string; group: string }[];
  zones: readonly (readonly [zone: string, names: Naming])[];
  names: Naming;
};
/** What categories.json says, written once: each case is asked with it. */
export function packBytes({ rules, zones, names }: PackQuestion): Buffer {
  const to = new Request();
  const naming = (list: Naming) => to.list(list, ([tag, name]) => { to.word(tag); to.word(name); });
  to.list(rules, (it) => { words(to)(it.tags); to.word(it.zone); to.word(it.group); });
  to.list(zones, ([name, list]) => { to.word(name); naming(list); });
  naming(names);
  return to.done();
}
type Placed = { zone: string; group: string };
export type PlacementQuestion = { pack: Buffer; path: string; tags: readonly string[]; moved?: Placed };
const placementRule: Rule<PlacementQuestion, { archived: boolean; place: Placed }> = {
  op: 46,
  write: (to, { pack, path, tags, moved }) => {
    to.raw(pack); to.word(path); words(to)(tags); to.maybe(moved, (it) => { to.word(it.zone); to.word(it.group); });
  },
  read: (reply) => ({ archived: reply.flag(), place: { zone: reply.word(), group: reply.word() } }),
};
export const askPlacements = (inputs: readonly PlacementQuestion[]) => ask(placementRule, inputs);

/** listed: the zones of the pack, or the groups of the zone, in their order. */
export type OrderQuestion = { left: string; right: string; listed: readonly string[] };
const orderRule = (op: number): Rule<OrderQuestion, number> => ({
  op,
  write: (to, it) => { to.word(it.left); to.word(it.right); words(to)(it.listed); },
  read: (reply) => reply.oneOf([-1, 0, 1]),
});
const zoneOrder = orderRule(47);
const groupOrder = orderRule(48);
/** As a sort wants it: below 0 when left comes first. */
export const askZoneOrder = (input: OrderQuestion) => ask(zoneOrder, [input])[0];
export const askGroupOrder = (input: OrderQuestion) => ask(groupOrder, [input])[0];

const isMap = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const keysOf = (value: unknown) => (isMap(value) ? Object.keys(value) : []);
/** How many it has, absent when it is no list. */
const countOf = (value: unknown) => (Array.isArray(value) ? value.length : undefined);
/** Every text of a YAML value, keys included. An alias gives the same object again, even inside itself, and it is read once. */
function textsOf(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null || seen.has(value)) return [];
  seen.add(value);
  return [...keysOf(value), ...Object.values(value).flatMap((item) => textsOf(item, seen))];
}
export type PlanQuestion = { path: string; yaml: unknown };
const planRule: Rule<PlanQuestion, boolean> = {
  op: 49,
  write: (to, { path, yaml }) => {
    // Only a field left out has these; null is a value of its own, and no list.
    const { beforeAll = [], cases, afterAll = [] } = isMap(yaml) ? yaml : {};
    const first: unknown = Array.isArray(cases) ? cases[0] : undefined;
    const { name, tags = [], steps } = isMap(first) ? first : {};
    to.word(path); to.flag(isMap(yaml)); words(to)(keysOf(yaml)); words(to)(textsOf(yaml));
    to.maybe(countOf(beforeAll), to.u64); to.maybe(countOf(cases), to.u64); to.maybe(countOf(afterAll), to.u64);
    to.flag(isMap(first)); words(to)(keysOf(first)); to.maybe(text(name), to.word);
    to.maybe(Array.isArray(tags) ? tags.filter((tag) => typeof tag !== 'string').length : undefined, to.u64); to.maybe(countOf(steps), to.u64);
  },
  read: (reply) => reply.flag(),
};
/** The YAML of a case can run as Playwright, if each of its steps can. */
export const askPlan = (input: PlanQuestion) => ask(planRule, [input])[0];

export type StepForm = 'script' | 'url' | 'fields';
const stepRule: Rule<unknown, StepForm | undefined> = {
  op: 50,
  write: (to, raw) => {
    const nodes = keysOf(raw);
    const value = isMap(raw) ? raw[nodes[0]] : undefined;
    to.flag(isMap(raw)); words(to)(nodes); to.flag(typeof value === 'string'); to.flag(isMap(value));
    to.maybe(isMap(value) && '$' in value ? { given: value.$ } : undefined, ({ given }) => {
      const { timeout } = isMap(given) ? given : {};
      to.flag(isMap(given)); words(to)(keysOf(given)); to.maybe(Number.isInteger(timeout) ? Math.sign(timeout as number) : undefined, to.i64);
    });
  },
  read: (reply) => reply.oneOf([undefined, 'script', 'url', 'fields'] as const),
};
/** How the input of each step is written, absent for a step that is refused. */
export const askSteps = (steps: readonly unknown[]) => ask(stepRule, steps);

const specRule: Rule<{ path: string; hash: string }, 'path' | 'hash' | undefined> = {
  op: 51, write: (to, it) => { to.word(it.path); to.word(it.hash); }, read: (reply) => reply.oneOf([undefined, 'path', 'hash'] as const),
};
export const askSpec = (path: string, hash: string) => ask(specRule, [{ path, hash }])[0];

const urlRule: Rule<string, boolean> = { op: 52, write: (to, url) => to.word(url), read: (reply) => reply.flag() };
/** For each step's input: its url still has a variable in it. */
export const askUnresolved = (inputs: readonly { url?: unknown }[]) => ask(urlRule, inputs.map(({ url }) => text(url) ?? ''));

const namesRule: Rule<{ slug: string; title: string }, 'slug' | 'title' | undefined> = {
  op: 53, write: (to, it) => { to.word(it.slug); to.word(it.title); }, read: (reply) => reply.oneOf([undefined, 'slug', 'title'] as const),
};
/** Which name a new case cannot have. */
export const askNames = (slug: string, title: string) => ask(namesRule, [{ slug, title }])[0];

export type RecordedQuestion = { steps: readonly { status: string }[]; yaml: unknown; status?: string };
const recorded: Rule<RecordedQuestion, 'steps' | 'yaml' | 'stopped' | undefined> = {
  op: 54,
  write: (to, it) => { to.list(it.steps, ({ status }) => to.word(status)); to.maybe(text(it.yaml), to.word); to.maybe(it.status, to.word); },
  read: (reply) => reply.oneOf([undefined, 'steps', 'yaml', 'stopped'] as const),
};
/** Why the YAML of a recording is not published; status: that of the run now. */
export const askRecorded = (input: RecordedQuestion) => ask(recorded, [input])[0];

/** Each field of the form with all the values it was sent with, trimmed. */
export type MoveQuestion = Record<'paths' | 'known' | 'zones' | 'groups' | 'resets', readonly string[]>;
const moveRule: Rule<MoveQuestion, { answer: 'place' | 'reset' | 'case' | 'twice' | 'bad-reset' | 'zone' | 'group'; evals: boolean }> = {
  op: 55,
  write: (to, it) => [it.paths, it.known, it.zones, it.groups, it.resets].forEach(words(to)),
  read: (reply) => ({ answer: reply.oneOf(['place', 'reset', 'case', 'twice', 'bad-reset', 'zone', 'group'] as const), evals: reply.flag() }),
};
/** evals: the cases are all evaluations. */
export const askMove = (input: MoveQuestion) => ask(moveRule, [input])[0];

const sender: Rule<string | undefined, 'page' | 'adapter' | 'stranger'> = {
  op: 56, write: (to, client) => to.maybe(client, to.word), read: (reply) => reply.oneOf(['page', 'adapter', 'stranger'] as const),
};
/** Who sends a correction, by the header with which a program names itself. */
export const askSender = (client: string | undefined) => ask(sender, [client])[0];

/** count: how many fields the form has. A field is absent unless it was sent once. */
export type FormCorrection = { count: number; path?: string; hash?: string; author?: string; body?: string; entry?: { hash: string; error?: string } };
const formCorrection: Rule<FormCorrection, 'fields' | 'case' | 'author' | 'body' | 'stale' | 'broken' | undefined> = {
  op: 57,
  write: (to, it) => {
    to.u64(it.count); to.flag(it.path !== undefined); to.maybe(it.hash, to.word); to.maybe(it.author, to.word); to.maybe(it.body, to.word);
    to.maybe(it.entry, ({ hash, error }) => { to.word(hash); to.flag(Boolean(error)); });
  },
  read: (reply) => reply.oneOf([undefined, 'fields', 'case', 'author', 'body', 'stale', 'broken'] as const),
};
export const askFormCorrection = (input: FormCorrection) => ask(formCorrection, [input])[0];

/** runs: how many runs the form names; runPath: the case of the one it names. */
export type MarkQuestion = { path?: string; known: boolean; status?: string; runs: number; run?: string; runPath?: string };
const markRule: Rule<MarkQuestion, { mark?: 'useless' | 'active'; back: 'run' | 'useless' | 'cases' }> = {
  op: 58,
  write: (to, it) => {
    to.maybe(it.path, to.word); to.flag(it.known); to.maybe(it.status, to.word); to.u64(it.runs); to.maybe(it.run, to.word); to.maybe(it.runPath, to.word);
  },
  read: (reply) => ({ mark: reply.oneOf([undefined, 'useless', 'active'] as const), back: reply.oneOf(['run', 'useless', 'cases'] as const) }),
};
/** The state a case gets, absent when the form is refused, and the page to go back to. */
export const askMark = (input: MarkQuestion) => ask(markRule, [input])[0];

// ---- The forms and the MCP client: rattle/rules/04-admit. The records are in the specs/Read.antt of tp2_admit_wire,
// tp2_actions_wire and tp2_select_wire. A field of a form comes with all the values it was sent with, so the rule sees one sent twice.

type Values = readonly string[];

const LAUNCH_FLAWS = [undefined, 'no-target', 'fields', 'request', 'model', 'target', 'checks', 'program', 'mode', 'mixed', 'mode-model', 'mode-target',
  'engine', 'every', 'playwright'] as const;
const WAY_MODES = [undefined, ...MODES] as const;
export type LaunchForm = Record<'names' | 'requests' | 'models' | 'targets' | 'checks' | 'modes' | 'engines' | 'everies', Values> & {
  /** How many casePath and parentId fields the form has. */
  cases: number;
  parents: number;
  rerun: boolean;
  /** The header with which a program names itself. */
  client?: string;
  offered: Values;
  known: Values;
  test: string;
};
/** How the cases of an accepted form run; every: all the ready ones. */
export type Way = { playwright: boolean; every: boolean; mode?: (typeof MODES)[number]; verifyDb?: boolean };
const launchForm: Rule<LaunchForm, { flaw: (typeof LAUNCH_FLAWS)[number]; way: Way }> = {
  op: 59,
  write: (to, it) => {
    [it.names, it.requests, it.models, it.targets, it.checks, it.modes, it.engines, it.everies].forEach(words(to));
    to.u64(it.cases); to.u64(it.parents); to.flag(it.rerun); to.maybe(it.client, to.word); words(to)(it.offered); words(to)(it.known); to.word(it.test);
  },
  read: (reply) => ({
    flaw: reply.oneOf(LAUNCH_FLAWS),
    way: { playwright: reply.flag(), every: reply.flag(), mode: reply.oneOf(WAY_MODES), verifyDb: reply.maybe(reply.flag) },
  }),
};
export const askLaunchForm = (input: LaunchForm) => ask(launchForm, [input])[0];
const wayRecord = (to: Request) => ({ playwright, every, mode, verifyDb }: Way) => {
  to.flag(playwright); to.flag(every); to.u8(WAY_MODES.indexOf(mode)); to.maybe(verifyDb, to.flag);
};

const CASE_FLAWS = [undefined, 'unknown', 'skipped', 'local', 'not-staged', 'useless', 'archived', 'visual', 'no-plan', 'too-early', 'other-model',
  'unavailable', 'needs-large'] as const;
export type CaseFlaw = Exclude<(typeof CASE_FLAWS)[number], undefined>;
export type LaunchEntry = {
  path: string;
  hash: string;
  playwright?: boolean;
  /** In the catalog, with a valid YAML. */
  known: boolean;
  useless: boolean;
  archived: boolean;
  /** The settings model and the case's own. */
  global?: string;
  own?: string;
};
const entryRecord = (to: Request) => (it: LaunchEntry) => {
  to.word(it.path); to.word(it.hash); to.maybe(it.playwright, to.flag); to.flag(it.known); to.flag(it.useless); to.flag(it.archived);
  to.maybe(it.global, to.word); to.maybe(it.own, to.word);
};
export type EntryQuestion = {
  way: Way;
  /** auto, or the model every case must already have. */
  model: string;
  entry: LaunchEntry;
  models: Offer['models'];
  /** The case's own, newest first, without those of this request. */
  runs: readonly Run[];
};
/** engine: it runs without a model; small: the model of the small stage. A model is '' when none is available. */
export type EntryAnswer = { flaw?: CaseFlaw; engine: boolean; stage?: Stage; model: string; small: string };
const launchEntry: Rule<EntryQuestion, EntryAnswer> = {
  op: 60,
  write: (to, { way, model, entry, models, runs }) => {
    wayRecord(to)(way); to.word(model); entryRecord(to)(entry);
    to.list(models, offeredRecord(to));
    to.list(runs, runRecord(to));
  },
  read: (reply) => ({
    flaw: reply.oneOf(CASE_FLAWS), engine: reply.flag(), stage: reply.oneOf([undefined, 'large', 'small'] as const), model: reply.word(), small: reply.word(),
  }),
};
export const askEntries = (inputs: readonly EntryQuestion[]) => ask(launchEntry, inputs);

const LOT_FLAWS = [undefined, 'none-ready', 'no-cases', 'case', 'parents', 'no-parent', 'other-case', 'engine', 'checks'] as const;
export type CaseLot = {
  way: Way;
  cases: readonly { path: string; flaw?: CaseFlaw }[];
  parents: Values;
  rerun?: string;
  /** The run these two name, when the store has it. */
  parent?: { path: string; engine?: string; verifyDb?: boolean };
};
/** at: the place of the case with a flaw; checks: the runs check the database. */
const lot: Rule<CaseLot, { flaw: (typeof LOT_FLAWS)[number]; at: number; checks: boolean }> = {
  op: 61,
  write: (to, { way, cases, parents, rerun, parent }) => {
    wayRecord(to)(way); to.list(cases, ({ path, flaw }) => { to.word(path); to.u8(CASE_FLAWS.indexOf(flaw)); });
    words(to)(parents); to.maybe(rerun, to.word);
    to.maybe(parent, (it) => { to.word(it.path); to.maybe(it.engine, to.word); to.maybe(it.verifyDb, to.flag); });
  },
  read: (reply) => ({ flaw: reply.oneOf(LOT_FLAWS), at: reply.u64(), checks: reply.flag() }),
};
export const askLot = (input: CaseLot) => ask(lot, [input])[0];

export type BatchQuestion = {
  /** others: the runs of the case that are not of this request; reviewers: the case's own, absent when it takes the global ones. */
  planned: readonly { run: Run; reviewers?: Values; others: readonly Run[] }[];
  stored: readonly Run[];
  reviewers: Values;
  known: Values;
};
const sentRecord = (to: Request) => (run: Run) => {
  to.word(run.id); to.maybe(run.parentId, to.word); to.maybe(run.target, to.word); to.maybe(run.verifyDb, to.flag);
  to.flag(run.continuedFrom !== undefined); requestRecord(to)(run);
};
const BATCH_TURNS = ['queue', 'already-sent', 'other-choices', 'busy', 'own-reviewer', 'shared-reviewer'] as const;
/** at: the place of the run in the way; page: what follows a launch. */
const sentBatch: Rule<BatchQuestion, { turn: (typeof BATCH_TURNS)[number]; at: number; page: 'scenario' | 'run' | 'list' | 'evaluations' }> = {
  op: 62,
  write: (to, { planned, stored, reviewers, known }) => {
    to.list(planned, (it) => {
      sentRecord(to)(it.run); to.maybe(it.reviewers, words(to));
      to.list(it.others, ({ status, mode }) => { to.word(status); to.maybe(mode, to.word); });
    });
    to.list(stored, sentRecord(to)); words(to)(reviewers); words(to)(known);
  },
  read: (reply) => ({
    turn: reply.oneOf(BATCH_TURNS), at: reply.u64(), page: reply.known([undefined, 'scenario', 'run', 'list', 'evaluations'] as const),
  }),
};
export const askBatch = (input: BatchQuestion) => ask(sentBatch, [input])[0];

const rerun: Rule<{ targets: number; status: string }, boolean> = {
  op: 63, write: (to, it) => { to.u64(it.targets); to.word(it.status); }, read: (reply) => reply.flag(),
};
export const askRerun = (targets: number, status: string) => ask(rerun, [{ targets, status }])[0];

const exported: Rule<{ entry: LaunchEntry; runs: readonly Run[] }, CaseFlaw | undefined> = {
  op: 64, write: (to, { entry, runs }) => { entryRecord(to)(entry); to.list(runs, runRecord(to)); }, read: (reply) => reply.oneOf(CASE_FLAWS),
};
/** Why the deterministic plan of a case is not downloaded. */
export const askExport = (entry: LaunchEntry, runs: readonly Run[]) => ask(exported, [{ entry, runs }])[0];

const unblockForm: Rule<Record<'targets' | 'runs' | 'known', Values>, 'target' | 'run' | undefined> = {
  op: 65, write: (to, it) => [it.targets, it.runs, it.known].forEach(words(to)), read: (reply) => reply.oneOf([undefined, 'target', 'run'] as const),
};
export const askUnblockForm = (targets: Values, runs: Values, known: Values) => ask(unblockForm, [{ targets, runs, known }])[0];

const archiveKey: Rule<Values, boolean> = { op: 66, write: (to, values) => words(to)(values), read: (reply) => reply.flag() };
/** These values are the one key of the runs to archive. */
export const askArchiveKey = (values: Values) => ask(archiveKey, [values])[0];

const cancelled: Rule<Values, boolean> = { op: 67, write: (to, values) => words(to)(values), read: (reply) => reply.flag() };
/** These values name one batch. */
export const askCancelled = (values: Values) => ask(cancelled, [values])[0];

/** runs: how many distinct ones the form names. */
export type ReviewForm = Record<'names' | 'models' | 'details' | 'archives' | 'known', Values> & { runs: number };
const REVIEW_FLAWS = [undefined, 'fields', 'runs', 'no-model', 'model', 'flag', 'detail'] as const;
const reviewForm: Rule<ReviewForm, { flaw: (typeof REVIEW_FLAWS)[number]; page: 'run' | 'archive' | 'list' }> = {
  op: 68,
  write: (to, it) => { words(to)(it.names); to.u64(it.runs); [it.models, it.details, it.archives, it.known].forEach(words(to)); },
  read: (reply) => ({ flaw: reply.oneOf(REVIEW_FLAWS), page: reply.known([undefined, 'run', 'archive', 'list'] as const) }),
};
export const askReviewForm = (input: ReviewForm) => ask(reviewForm, [input])[0];

const SAVED_FLAWS = [undefined, 'fields', 'intent', 'mode', 'not-on', 'no-reviewer', 'twice', 'reviewer', 'run-model', 'back', 'no-case', 'local',
  'evaluation', 'unknown-case'] as const;
export type SavedFlaw = Exclude<(typeof SAVED_FLAWS)[number], undefined>;
/** models: the reviewers; known: those this machine can ask. */
export type SettingsForm = Record<'names' | 'intents' | 'runModels' | 'modes' | 'models' | 'known', Values> & { offered: Offer['models'] };
const settingsRecord = (to: Request) => (it: SettingsForm) => {
  [it.names, it.intents, it.runModels, it.modes, it.models, it.known].forEach(words(to));
  to.list(it.offered, offeredRecord(to));
};
const REVIEWER_CHOICES = [undefined, 'keep', 'inherit', 'off', 'on'] as const;
const RUN_MODEL_CHOICES = [undefined, 'keep', 'clear', 'set'] as const;
type ReviewerChoice = Exclude<(typeof REVIEWER_CHOICES)[number], undefined>;
/** What becomes of the reviewers and of the model. Only a refused form may leave out the reviewers. */
export type SavedChoices = { runModel: 'keep' | 'clear' | 'set' } &
  ({ flaw: SavedFlaw; reviewers?: ReviewerChoice } | { flaw?: undefined; reviewers: ReviewerChoice });
const choicesOf = (reply: Reply, flaw?: SavedFlaw): SavedChoices => {
  const [reviewers, runModel] = [reply.oneOf(REVIEWER_CHOICES), reply.known(RUN_MODEL_CHOICES)];
  if (flaw) return { flaw, reviewers, runModel };
  // Read as no reviewers, it would clear the saved ones.
  if (!reviewers) throw new Error('Rattle: the reply accepts a form without a choice of reviewers');
  return { flaw, reviewers, runModel };
};
export const settingsForm: Rule<SettingsForm, SavedChoices> = {
  op: 69, write: (to, it) => settingsRecord(to)(it), read: (reply) => choicesOf(reply, reply.oneOf(SAVED_FLAWS)),
};
export const askSettings = (input: SettingsForm) => ask(settingsForm, [input])[0];

/** saved: the case has a model or reviewers of its own. */
export type CaseRuleForm = SettingsForm & { backs: Values; cases: readonly { path: string; valid: boolean; saved: boolean }[] };
/** at: the place of the refused case. */
export const caseRuleForm: Rule<CaseRuleForm, SavedChoices & { at: number; page: 'sent' | 'case' | 'settings' }> = {
  op: 70,
  write: (to, it) => {
    settingsRecord(to)(it); words(to)(it.backs);
    to.list(it.cases, ({ path, valid, saved }) => { to.word(path); to.flag(valid); to.flag(saved); });
  },
  read: (reply) => {
    const [flaw, at] = [reply.oneOf(SAVED_FLAWS), reply.u64()];
    return { at, ...choicesOf(reply, flaw), page: reply.known([undefined, 'sent', 'case', 'settings'] as const) };
  },
};
export const askCaseRule = (input: CaseRuleForm) => ask(caseRuleForm, [input])[0];

const question: Rule<{ offset: number; batch?: string }, 'offset' | 'batch' | undefined> = {
  op: 71,
  // A number JavaScript does not hold exactly is no offset; Rattle refuses the missing one.
  write: (to, { offset, batch }) => { to.maybe(Number.isSafeInteger(offset) ? offset : undefined, to.i64); to.maybe(batch, to.word); },
  read: (reply) => reply.oneOf([undefined, 'offset', 'batch'] as const),
};
/** Why the console is not asked for this page of the catalog, or of a batch. */
export const askQuestion = (offset: number, batch?: string) => ask(question, [{ offset, batch }])[0];

export type StartQuestion = { requestId: string; playwright: boolean; model: boolean; verifyDb?: boolean };
const start: Rule<StartQuestion, 'request' | 'playwright' | undefined> = {
  op: 72,
  write: (to, it) => { to.word(it.requestId); to.flag(it.playwright); to.flag(it.model); to.maybe(it.verifyDb, to.flag); },
  read: (reply) => reply.oneOf([undefined, 'request', 'playwright'] as const),
};
export const askStart = (input: StartQuestion) => ask(start, [input])[0];

/** hit: the case has the searched text. */
export type ListingQuestion = { zone?: string; group?: string; search: boolean; offset: number; cases: readonly { zone: string; group: string; hit: boolean }[] };
export const listing: Rule<ListingQuestion, { active: number; count: number; next?: number; places: number[] }> = {
  op: 73,
  write: (to, it) => {
    to.maybe(it.zone, to.word); to.maybe(it.group, to.word); to.flag(it.search); to.u64(it.offset);
    to.list(it.cases, ({ zone, group, hit }) => { to.word(zone); to.word(group); to.flag(hit); });
  },
  read: (reply, { cases }) => {
    const [active, count, next] = [reply.u64(), reply.u64(), reply.maybe(reply.u64)];
    const places: number[] = [];
    while (reply.flag()) places.push(reply.u64());
    // The caller indexes the catalog with the places, and asks for the next page from `next`, a place among the `count` cases found.
    if (places.some((at) => at >= cases.length) || (next !== undefined && next >= count)) throw new Error('Rattle: a place outside the catalog in the reply');
    return { active, count, next, places };
  },
};
/** The places of a page of cases, in the order of the catalog. */
export const askListing = (input: ListingQuestion) => ask(listing, [input])[0];

const LISTED_NEXT = [undefined, 'large', 'small', 'playwright', 'complete'] as const;
export type SelectionQuestion = {
  paths?: Values;
  all: boolean;
  zone?: string;
  group?: string;
  playwright: boolean;
  cases: readonly { path: string; zone: string; group: string; playwright?: boolean; next?: (typeof NEXT)[number] }[];
};
const MARKS = ['out', 'runs', 'no-plan', 'too-early'] as const;
/** marks: one for each case of the catalog, in its order. No place travels in the reply, and one mark more or less refuses it. */
const selected: Rule<SelectionQuestion, { flaw?: 'choice' | 'cases' | 'blocked' | 'none-ready'; marks: (typeof MARKS)[number][] }> = {
  op: 74,
  write: (to, it) => {
    to.maybe(it.paths, words(to)); to.flag(it.all); to.maybe(it.zone, to.word); to.maybe(it.group, to.word); to.flag(it.playwright);
    to.list(it.cases, (entry) => {
      to.word(entry.path); to.word(entry.zone); to.word(entry.group); to.maybe(entry.playwright, to.flag); to.u8(LISTED_NEXT.indexOf(entry.next));
    });
  },
  read: (reply, { cases }) => ({
    flaw: reply.oneOf([undefined, 'choice', 'cases', 'blocked', 'none-ready'] as const), marks: cases.map(() => reply.oneOf(MARKS)),
  }),
};
export const askSelection = (input: SelectionQuestion) => ask(selected, [input])[0];

/** asked: the model that every case must need; staged: the case has stages. */
export type NeededQuestion = { asked?: string; cases: readonly { path: string; model: string; staged: boolean }[] };
/** needed: the distinct models of the cases. post: the one to send, or why none is. */
const neededModels: Rule<NeededQuestion, { post: 'missing' | 'other' | 'auto' | 'one'; needed: string[] }> = {
  op: 75,
  write: (to, { asked, cases }) => {
    to.maybe(asked, to.word); to.list(cases, ({ path, model, staged }) => { to.word(path); to.word(model); to.flag(staged); });
  },
  read: (reply) => ({
    post: reply.known([undefined, 'missing', 'other', 'auto', 'one'] as const), needed: Array.from({ length: reply.u64() }, reply.word),
  }),
};
export const askNeeded = (input: NeededQuestion) => ask(neededModels, [input])[0];

const savedModel: Rule<{ engine: boolean; models: number }, 'engine' | 'one' | 'mixed'> = {
  op: 76, write: (to, it) => { to.flag(it.engine); to.u64(it.models); }, read: (reply) => reply.known([undefined, 'engine', 'one', 'mixed'] as const),
};
/** Which model a saved batch reports; models: how many it has. */
export const askSavedModel = (engine: boolean, models: number) => ask(savedModel, [{ engine, models }])[0];

const answered: Rule<{ form: boolean; status: number }, 'done' | 'conflict' | 'unknown' | 'refused'> = {
  op: 77,
  write: (to, it) => { to.flag(it.form); to.u64(it.status); },
  read: (reply) => reply.known([undefined, 'done', 'conflict', 'unknown', 'refused'] as const),
};
/** What the HTTP status of the console means, for a form and for a page that is read. */
export const askPosted = (status: number) => ask(answered, [{ form: true, status }])[0];
export const askRead = (status: number) => ask(answered, [{ form: false, status }])[0];
