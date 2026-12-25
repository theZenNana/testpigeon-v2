// The only place that starts the Rattle program. It fails closed: any doubt about the binary or its reply throws, and
// nothing here decides in TypeScript instead. rattle/run gate installs the binary; rattle/rules/00-wire has the format and
// rattle/rules/01-calificare/tp2_qualify_wire/specs/Read.antt the records. Encoders only copy fields, and a field of another
// type than its rule reads throws; the rules are in rattle/rules.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Review, Run, Stage } from './store.ts';

const RATTLE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle');
/** The gate points both variables at a candidate it has not installed yet. */
export const BINARY = process.env.TP2_RATTLE_BIN ?? join(RATTLE, 'bin/tp2_core');
const MANIFEST = join(RATTLE, 'core/manifest.sha256');
const LIMIT = 8 * 1024 * 1024;
const PING = 0;

export type Options = { binary?: string; sha256?: string; timeout?: number };
/** One request or reply: [length u32][number u64][op u8][payload], all little-endian. */
export type Frame = { op: number; payload: Buffer };

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

let hashed = { file: '', digest: '' };
/** The binary's digest, equal to the expected one. The file is read again only when its inode, size or times change. */
function verify({ binary = BINARY, sha256: wanted }: Options) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(binary, { bigint: true });
  const file = [binary, dev, ino, size, mtimeNs, ctimeNs].join('\n');
  if (hashed.file !== file) hashed = { file, digest: sha256(readFileSync(binary)) };
  const expected = wanted ?? process.env.TP2_RATTLE_SHA ?? readFileSync(MANIFEST, 'utf8').split(' ', 1)[0];
  if (!/^[0-9a-f]{64}$/.test(expected) || hashed.digest !== expected) throw new Error('Rattle: binarul nu are digestul din manifest');
  return hashed.digest;
}

/** Reads the replies to these frames, in order and nothing after them. */
export function readReplies(reply: Buffer, frames: readonly Frame[]): Buffer[] {
  let at = 0;
  const payloads = frames.map(({ op }, index) => {
    const end = reply.length < at + 13 ? NaN : at + 4 + reply.readUInt32LE(at);
    if (!(end >= at + 13 && end <= reply.length)) throw new Error('Rattle: răspuns invalid');
    if (reply.readBigUInt64LE(at + 4) !== BigInt(index) || reply[at + 12] !== op) throw new Error('Rattle: alt antet în răspuns');
    const payload = reply.subarray(at + 13, end);
    at = end;
    return payload;
  });
  if (at !== reply.length) throw new Error('Rattle: octeți în plus în răspuns');
  return payloads;
}

/** The program alone: no network, no environment, no file but itself. */
export const sandbox = (binary: string) =>
  ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', binary, '/app', '--chdir', '/', '--', '/app'];

/** One process answers all the frames. The timeout is the whole budget, short because a call may run inside a SQLite
 * transaction, and other writers wait 5 s at most. The largest request takes under 0.1 s, but bwrap was once seen stuck for a
 * second on a loaded machine, so a call that used half the budget is killed and asked once more in what is left: a throw in
 * finish would record a passed run as failed. */
export function call(frames: readonly Frame[], options: Options = {}): Buffer[] {
  const { binary = BINARY, timeout = 1000 } = options;
  const deadline = performance.now() + timeout;
  const input = Buffer.concat(frames.flatMap(({ op, payload }, index) => {
    if (payload.length + 9 > LIMIT) throw new Error('Rattle: cerere peste 8 MiB');
    const head = Buffer.alloc(13);
    head.writeUInt32LE(payload.length + 9, 0);
    head.writeBigUInt64LE(BigInt(index), 4);
    head.writeUInt8(op, 12);
    return [head, payload];
  }));
  verify(options);
  const attempt = (share: number) => spawnSync('/usr/bin/bwrap', sandbox(binary), {
    // 0 would mean no timeout.
    input, timeout: Math.max(1, Math.floor((deadline - performance.now()) * share)), killSignal: 'SIGKILL', maxBuffer: LIMIT * (frames.length + 1),
  });
  const first = attempt(0.5);
  const isStuck = first.error && 'code' in first.error && first.error.code === 'ETIMEDOUT';
  const { error, signal, status, stdout } = isStuck ? attempt(1) : first;
  // A refused request can also break the pipe it came through; the exit code says why.
  if (status) throw new Error(`Rattle: cod de ieșire ${status}`);
  if (error) throw new Error(`Rattle: ${error.message}`, { cause: error });
  if (status !== 0) throw new Error(`Rattle: ${signal}`);
  return readReplies(stdout, frames);
}

/** The program repeats the bytes. */
export const ping = (payload: Buffer, options: Options = {}): Buffer => call([{ op: PING, payload }], options)[0];

// ---- Rule calls: rattle/rules/00-wire. A text has its length before it, an optional field a flag, a list its count.

const wrong = (wanted: string, value: unknown) =>
  new TypeError(`Rattle: așteptam ${wanted}, nu ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);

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
  u8 = (value: number) => { const at = this.room(1); this.bytes.writeUInt8(value, at); };
  u32 = (value: number) => { const at = this.room(4); this.bytes.writeUInt32LE(value, at); };
  /** An id or a place in a list. */
  u64 = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 0) throw wrong('un număr întreg pozitiv', value);
    const at = this.room(8);
    this.bytes.writeBigUInt64LE(BigInt(value), at);
  };
  i64 = (value: number | bigint) => {
    if (typeof value === 'bigint' ? BigInt.asIntN(64, value) !== value : !Number.isSafeInteger(value)) throw wrong('un întreg pe 64 de biți', value);
    const at = this.room(8);
    this.bytes.writeBigInt64LE(BigInt(value), at);
  };
  /** The IEEE-754 bits as they are; Rattle counts -0 as 0. */
  score = (value: number) => {
    if (typeof value !== 'number') throw wrong('un scor', value);
    const at = this.room(8);
    this.bytes.writeDoubleLE(value, at);
  };
  flag = (value: boolean) => {
    if (typeof value !== 'boolean') throw wrong('da sau nu', value);
    this.u8(value ? 1 : 0);
  };
  word = (value: string) => {
    if (typeof value !== 'string') throw wrong('text', value);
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
    if (!Array.isArray(values)) throw wrong('o listă', values);
    this.u32(values.length);
    values.forEach((value) => write(value));
  };
}

class Reply {
  private at = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  private take(size: number) {
    const from = this.at;
    this.at += size;
    if (this.at > this.bytes.length) throw new Error('Rattle: răspuns invalid');
    return from;
  }
  u8 = () => this.bytes.readUInt8(this.take(1));
  u32 = () => this.bytes.readUInt32LE(this.take(4));
  u64 = () => Number(this.bytes.readBigUInt64LE(this.take(8)));
  i64 = () => Number(this.bytes.readBigInt64LE(this.take(8)));
  flag = () => this.oneOf([false, true]);
  word = () => {
    const size = this.u32();
    const from = this.take(size);
    return this.bytes.toString('utf8', from, from + size);
  };
  maybe = <T>(read: () => T) => (this.flag() ? read() : undefined);
  oneOf = <T>(names: readonly T[]) => {
    const code = this.u8();
    if (code >= names.length) throw new Error('Rattle: cod necunoscut în răspuns');
    return names[code];
  };
  known = <T>(names: readonly (T | undefined)[]) => {
    const name = this.oneOf(names);
    if (name === undefined) throw new Error('Rattle: cod necunoscut în răspuns');
    return name;
  };
  end() {
    if (this.at !== this.bytes.length) throw new Error('Rattle: octeți în plus în răspuns');
  }
}

type Rule<I, O> = { op: number; write: (to: Request, input: I) => void; read: (reply: Reply, input: I) => O };

// The rules are pure, so one binary always gives a record the same answer. A page or a batch asks for all its records in one
// call, and the single questions after it find their answers here. The key has the binary's digest: another binary shares none.
// A full memory drops only the answers from before the last time it was full, so those a page has just asked for stay.
const MEMORY = 10_000;
let memory = new Map<string, unknown>();
let older = new Map<string, unknown>();

function ask<I, O>({ op, write, read }: Rule<I, O>, inputs: readonly I[]): O[] {
  const digest = verify({});
  const asked = inputs.map((input) => {
    const request = new Request();
    write(request, input);
    const record = request.done();
    return { input, record, key: `${digest} ${op} ${createHash('sha256').update(record).digest('base64')}` };
  });
  if (memory.size > MEMORY) { older = memory; memory = new Map(); }
  const missing = [...new Map(asked.filter(({ key }) => !memory.has(key) && !older.has(key)).map((it) => [it.key, it])).values()];
  if (missing.length) {
    // As many frames as the 8 MiB limit needs, in one process.
    const lots: (typeof missing)[] = [];
    let size = Infinity;
    for (const it of missing) {
      if (size + it.record.length > LIMIT) { lots.push([]); size = 64; }
      lots[lots.length - 1].push(it);
      size += it.record.length;
    }
    const count = (lot: typeof missing) => { const head = Buffer.alloc(4); head.writeUInt32LE(lot.length); return head; };
    const replies = call(lots.map((lot) => ({ op, payload: Buffer.concat([count(lot), ...lot.map(({ record }) => record)]) })), { sha256: digest });
    // All replies are read before any is kept.
    const answers = lots.flatMap((lot, index) => {
      const reply = new Reply(replies[index]);
      if (reply.u32() !== lot.length) throw new Error('Rattle: alt antet în răspuns');
      const found = lot.map(({ key, input }) => [key, read(reply, input)] as const);
      reply.end();
      return found;
    });
    for (const [key, answer] of answers) memory.set(key, answer);
  }
  return asked.map(({ key }) => (memory.has(key) ? memory : older).get(key) as O);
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
const offer: Rule<Offer, { eligible: string[]; model: string }> = {
  op: 2,
  write: (to, { path, global, own, models }) => {
    to.word(path); to.maybe(global, to.word); to.maybe(own, to.word);
    to.list(models, ({ id, claude, routed }) => { to.word(id); to.flag(claude); to.flag(routed); });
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
  /** Decided in TypeScript until B3 moves the archive and the invitations. */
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
    if (typeof chain !== 'object' || chain === null) throw wrong('un lanț', chain);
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
  /** Decided in TypeScript until B3 moves the invitations. */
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
export function askPage({ rows, ...input }: PageQuestion, room = LIMIT / 2): PageAnswer {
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
