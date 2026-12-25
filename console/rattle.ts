// The only place that starts the Rattle program. It fails closed: any doubt about the binary or its reply throws, and
// nothing here decides in TypeScript instead. rattle/run gate installs the binary; rattle/rules/00-wire has the format and
// rattle/rules/01-calificare/tp2_qualify/specs/Read.antt the records. Encoders only copy fields, and a field of another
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
const MEMORY = 20_000;
const memory = new Map<string, unknown>();

function ask<I, O>({ op, write, read }: Rule<I, O>, inputs: readonly I[]): O[] {
  const digest = verify({});
  const asked = inputs.map((input) => {
    const request = new Request();
    write(request, input);
    const record = request.done();
    return { input, record, key: `${digest} ${op} ${createHash('sha256').update(record).digest('base64')}` };
  });
  if (memory.size > MEMORY) memory.clear();
  const missing = [...new Map(asked.filter(({ key }) => !memory.has(key)).map((it) => [it.key, it])).values()];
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

export type ReviewQuestion = { required: readonly string[]; reviews: readonly Pick<Review, 'id' | 'model' | 'status'>[] };
const review: Rule<ReviewQuestion, { newest: (number | undefined)[]; answers: number; state: 'none' | 'pending' | 'validated' | 'attention' }> = {
  op: 6,
  write: (to, { required, reviews }) => {
    to.list(required, to.word);
    to.list(reviews, (it) => { to.u64(it.id); to.word(it.model); to.word(it.status); });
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
const launch: Rule<LaunchQuestion, { refusal: (typeof REFUSALS)[number]; step?: Step }> = {
  op: 8,
  write: (to, { run, saved, runs }) => {
    // Without a hash there is no version: an empty one is refused as such.
    to.word(run.casePath); to.word(run.hash === undefined ? '' : run.hash); to.flag(run.recording !== undefined);
    to.maybe(run.engine, to.word); to.maybe(run.stage, to.word); to.maybe(run.model, to.word); to.maybe(run.mode, to.word);
    to.maybe(run.chain, (chain: Partial<NonNullable<Run['chain']>>) => {
      if (typeof chain !== 'object' || chain === null) throw wrong('un lanț', chain);
      to.maybe(chain.smallModel, to.word); to.maybe(chain.playwright, to.flag);
    });
    to.flag(run.verifyDb === true); to.maybe(saved, to.word); to.list(runs, runRecord(to));
  },
  read: (reply) => ({ refusal: reply.oneOf(REFUSALS), step: reply.oneOf([undefined, 'large', 'small', 'playwright'] as const) }),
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

/** active: the mode of each active run on the case, '' for none. */
const sharing: Rule<{ mode?: string; active: readonly string[] }, boolean> = {
  op: 10,
  write: (to, { mode, active }) => { to.maybe(mode, to.word); to.list(active, to.word); },
  read: (reply) => reply.flag(),
};
export const askConflict = (input: { mode?: string; active: readonly string[] }) => ask(sharing, [input])[0];

const step: Rule<(typeof NEXT)[number], Stage> = {
  op: 11,
  write: (to, name) => to.u8(NEXT.indexOf(name)),
  read: (reply) => reply.known<Stage>([undefined, 'large', 'small']),
};
export const askStage = (name: (typeof NEXT)[number]) => ask(step, [name])[0];

/** A run without a stage asks for another model than the saved one. */
const unsaved: Rule<{ saved?: string; model?: string }, boolean> = {
  op: 12,
  write: (to, { saved, model }) => { to.maybe(saved, to.word); to.maybe(model, to.word); },
  read: (reply) => reply.flag(),
};
export const askOtherThanSaved = (input: { saved?: string; model?: string }) => ask(unsaved, [input])[0];
