// The only place that starts the Rattle program. It fails closed: any doubt about the binary or its reply throws, and
// nothing here decides in TypeScript instead. rattle/gate.sh installs the binary; rattle/src/tp2_wire/specs/Lib.antt has the
// format and rattle/src/tp2_core/specs the records. Encoders only copy fields; the rules are in rattle/rules.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Review, Run, Stage } from './store.ts';

export const BINARY = join(dirname(dirname(fileURLToPath(import.meta.url))), 'rattle/bin/tp2_core');
const LIMIT = 8 * 1024 * 1024;

export type Options = { binary?: string; timeout?: number };
export type Ping = { number: bigint; flag: boolean; text: Buffer };

function verify(binary: string) {
  const manifest: unknown = JSON.parse(readFileSync(join(dirname(binary), 'manifest.json'), 'utf8'));
  const expected = typeof manifest === 'object' && manifest !== null && 'sha256' in manifest ? manifest.sha256 : undefined;
  if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== expected) {
    throw new Error('Rattle: binarul nu are digestul din manifest');
  }
}

// The timeout is the whole budget, short because a call may run inside a SQLite transaction, and other writers wait 5 s at
// most. The largest request takes under 0.1 s, but bwrap was once seen stuck for a second on a loaded machine, so a call that
// used half the budget is killed and asked once more: a throw in finish would record a passed run as failed.
function run(request: Buffer, { binary = BINARY, timeout = 1000 }: Options) {
  if (request.length > LIMIT) throw new Error('Rattle: cerere peste 8 MiB');
  verify(binary);
  const attempt = () => spawnSync('/usr/bin/bwrap', [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', binary, '/app', '--chdir', '/', '--', '/app',
  ], { input: request, timeout: Math.ceil(timeout / 2), killSignal: 'SIGKILL', maxBuffer: LIMIT });
  const first = attempt();
  const { error, signal, status, stdout } = first.error && 'code' in first.error && first.error.code === 'ETIMEDOUT' ? attempt() : first;
  if (error) throw new Error(`Rattle: ${error.message}`, { cause: error });
  if (status !== 0) throw new Error(`Rattle: ${signal ?? `cod de ieșire ${status}`}`);
  return stdout;
}

const pingHeader = (count: number) => `TP2 1 0 ${count}\n`;

/** Reads a whole reply with exactly `count` records. */
export function readPings(reply: Buffer, count: number): Ping[] {
  let at = 0;
  const until = (stop: string, form: RegExp) => {
    const end = reply.indexOf(stop, at);
    const found = reply.toString('latin1', at, Math.max(at, end));
    if (end < 0 || !form.test(found)) throw new Error('Rattle: răspuns invalid');
    at = end + 1;
    return found;
  };
  if (until('\n', /^TP2 /) + '\n' !== pingHeader(count)) throw new Error('Rattle: alt antet în răspuns');
  const records = Array.from({ length: count }, () => {
    const number = BigInt(until(' ', /^-?\d{1,19}$/));
    const flag = until(' ', /^[01]$/) === '1';
    const size = Number(until(':', /^\d{1,7}$/));
    const text = reply.subarray(at, at + size);
    at += size;
    until('\n', /^$/);
    return { number, flag, text };
  });
  if (at !== reply.length) throw new Error('Rattle: octeți în plus în răspuns');
  return records;
}

/** Sends the records in one call; the program repeats them. */
export function ping(records: Ping[], options: Options = {}): Ping[] {
  const request = Buffer.concat([
    Buffer.from(pingHeader(records.length)),
    ...records.flatMap(({ number, flag, text }) => [Buffer.from(`${number} ${flag ? 1 : 0} ${text.length}:`), text, Buffer.from('\n')]),
  ]);
  return readPings(run(request, options), records.length);
}

// ---- Rule calls: each field ends with a space, an optional one starts with 0 or 1, a list with its length.

const word = (text: string) => `${Buffer.byteLength(text)}:${text} `;
const flag = (value: boolean) => (value ? '1 ' : '0 ');
const number = (value: number | bigint) => `${value} `;
const maybe = <T>(value: T | undefined, write: (value: T) => string) => (value === undefined ? '0 ' : '1 ' + write(value));
const list = <T>(values: readonly T[], write: (value: T) => string) => number(values.length) + values.map(write).join('');

class Reply {
  private at = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  until(stop: string, form: RegExp) {
    const end = this.bytes.indexOf(stop, this.at);
    const found = this.bytes.toString('latin1', this.at, Math.max(this.at, end));
    if (end < 0 || !form.test(found)) throw new Error('Rattle: răspuns invalid');
    this.at = end + 1;
    return found;
  }
  number = () => Number(this.until(' ', /^\d{1,15}$/));
  flag = () => this.until(' ', /^[01]$/) === '1';
  word = () => {
    const size = Number(this.until(':', /^\d{1,7}$/));
    const text = this.bytes.toString('utf8', this.at, this.at + size);
    this.at += size;
    this.until(' ', /^$/);
    return text;
  };
  maybe = <T>(read: () => T) => (this.flag() ? read() : undefined);
  oneOf = <T>(names: readonly T[]) => {
    const code = this.number();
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

type Rule<I, O> = { op: number; write: (input: I) => string; read: (reply: Reply, input: I) => O };

// The rules are pure, so a record's answer never changes while this process runs. A page or a batch asks for all its records
// in one call, and the single questions after it find their answers here.
const MEMORY = 20_000;
const memory = new Map<string, unknown>();

function ask<I, O>({ op, write, read }: Rule<I, O>, inputs: readonly I[]): O[] {
  const asked = inputs.map((input) => {
    const record = Buffer.from(write(input));
    return { input, record, key: op + createHash('sha256').update(record).digest('base64') };
  });
  const missing = [...new Map(asked.filter(({ key }) => !memory.has(key)).map((it) => [it.key, it])).values()];
  if (memory.size + missing.length > MEMORY) {
    memory.clear();
    missing.splice(0, missing.length, ...new Map(asked.map((it) => [it.key, it])).values());
  }
  while (missing.length) {
    let size = 64;
    const over = missing.findIndex(({ record }, index) => (size += record.length) > LIMIT && index > 0);
    const lot = missing.splice(0, over < 0 ? missing.length : over);
    const reply = new Reply(run(Buffer.concat([Buffer.from(`TP2 1 ${op} ${lot.length}\n`), ...lot.map(({ record }) => record)]), {}));
    if (reply.until('\n', /^TP2 /) !== `TP2 1 ${op} ${lot.length}`) throw new Error('Rattle: alt antet în răspuns');
    const answers = lot.map(({ input }) => read(reply, input));
    reply.end();
    lot.forEach(({ key }, index) => memory.set(key, answers[index]));
  }
  return asked.map(({ key }) => memory.get(key) as O);
}

const NEXT = ['complete', 'large', 'small', 'playwright'] as const;
type Step = Exclude<(typeof NEXT)[number], 'complete'>;

export type ModelFacts = { safe: boolean; lite: boolean; flow: boolean; stage?: Stage };
const model: Rule<{ id: string; claude: boolean }, ModelFacts> = {
  op: 1,
  write: ({ id, claude }) => flag(claude) + word(id),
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
  write: ({ path, global, own, models }) => word(path) + maybe(global, word) + maybe(own, word)
    + list(models, ({ id, claude, routed }) => word(id) + flag(claude) + flag(routed)),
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
// The score travels as its IEEE-754 bits, with -0 written as 0.
const bits = (value: number) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value + 0);
  return view.getBigUint64(0);
};
const decisionRecord = (it: DecisionFields) => word(it.id) + word(it.model) + word(it.provider) + number(bits(it.score)) + word(it.mode)
  + maybe(it.digest, word) + maybe(it.opusTrace, word) + maybe(it.opusAccepted, flag);
const decision: Rule<unknown, boolean> = {
  op: 3,
  write: (value) => maybe(decisionFields(value), decisionRecord),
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
  write: ({ proof, expected, summary, capture, log }) => word(proof.model) + word(proof.hash) + word(proof.kind)
    + maybe(proof.decision, decisionRecord) + maybe(proof.runLogSha256, word) + word(expected.model) + word(expected.hash)
    + maybe(summary, word) + maybe(capture, (it) => word(it.mode) + maybe(it.digest, word)) + maybe(log, word),
  read: (reply) => reply.oneOf(FLAWS),
};
export const askProof = (input: ProofQuestion) => ask(proof, [input])[0];

const metrics: Rule<readonly string[], boolean> = { op: 5, write: (models) => list(models, word), read: (reply) => reply.flag() };
export const askOnlyOpus = (models: readonly string[]) => ask(metrics, [models])[0];

export type ReviewQuestion = { required: readonly string[]; reviews: readonly Pick<Review, 'id' | 'model' | 'status'>[] };
const review: Rule<ReviewQuestion, { newest: (number | undefined)[]; answers: number; state: 'none' | 'pending' | 'validated' | 'attention' }> = {
  op: 6,
  write: ({ required, reviews }) => list(required, word) + list(reviews, (it) => number(it.id) + word(it.model) + word(it.status)),
  read: (reply, { reviews }) => ({
    newest: reviews.map(() => reply.maybe(reply.number)), answers: reply.number(),
    state: reply.oneOf(['none', 'pending', 'validated', 'attention'] as const),
  }),
};
export const askReviews = (inputs: readonly ReviewQuestion[]) => ask(review, inputs);

const when = (text: string | undefined) => {
  const at = Date.parse(text ?? '');
  return Number.isNaN(at) ? undefined : at;
};
const runRecord = (run: Run) => word(run.casePath) + maybe(run.hash, word) + flag(!!run.recording) + maybe(run.engine, word)
  + maybe(run.stage, word) + word(run.status) + maybe(run.model, word) + maybe(run.actualModel, word)
  + maybe(decisionFields(run.decision), decisionRecord) + maybe(when(run.startedAt), number) + maybe(when(run.endedAt), number)
  + flag(run.verifyDb === true);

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
  write: (it) => word(it.path) + word(it.hash) + maybe(it.playwright, flag) + flag(!!it.invitation) + flag(!!it.broken) + flag(!!it.test)
    + flag(!!it.archived) + list(it.models ?? [], word) + maybe(it.preferred, word) + list(it.runs ?? [], runRecord),
  read: (reply) => ({
    large: reply.maybe(reply.number), small: reply.maybe(reply.number), playwright: reply.maybe(reply.number),
    next: reply.oneOf(NEXT), stage: reply.known<Stage>([undefined, 'large', 'small']),
    busy: reply.flag(), e2eReady: reply.flag(), qualified: reply.flag(), modes: MODES.filter(() => reply.flag()),
    looks: { large: reply.known(LOOKS), small: reply.known(LOOKS), playwright: reply.known(LOOKS) },
    models: { large: reply.word(), small: reply.word() },
  }),
};
export const askCases = (inputs: readonly CaseQuestion[]) => ask(caseRule, inputs);

// A field of another type than text goes as its text, which no rule accepts.
const textOf = (value: unknown) => (value === undefined ? undefined : String(value));
const only = <T>(type: string, value: unknown) => (typeof value === type ? value as T : undefined);
const REFUSALS = [undefined, 'hash', 'path', 'recording', 'playwright-extras', 'too-early', 'engine', 'stage', 'class', 'mode', 'mode-stage',
  'database', 'chain', 'saved', 'no-chain', 'needs'] as const;
export type LaunchQuestion = { run: Run; saved?: string; runs: readonly Run[] };
const launch: Rule<LaunchQuestion, { refusal: (typeof REFUSALS)[number]; step?: Step }> = {
  op: 8,
  write: ({ run, saved, runs }) => word(only<string>('string', run.casePath) ?? '') + word(only<string>('string', run.hash) ?? '')
    + flag(run.recording !== undefined) + maybe(textOf(run.engine), word) + maybe(textOf(run.stage), word) + maybe(textOf(run.model), word)
    + maybe(textOf(run.mode), word) + maybe(run.chain, (chain) => maybe(only<string>('string', chain?.smallModel), word)
      + maybe(only<boolean>('boolean', chain?.playwright), flag))
    + flag(run.verifyDb === true) + maybe(saved, word) + list(runs, runRecord),
  read: (reply) => ({ refusal: reply.oneOf(REFUSALS), step: reply.oneOf([undefined, 'large', 'small', 'playwright'] as const) }),
};
export const askLaunches = (inputs: readonly LaunchQuestion[]) => ask(launch, inputs);

/** parent: the ended full run's place in runs; chain: whether Playwright follows, absent without a chain. */
export type ContinueQuestion = { path: string; hash: string; chain?: boolean; parent: number; runs: readonly Run[] };
const next: Rule<ContinueQuestion, Step | undefined> = {
  op: 9,
  write: (it) => word(it.path) + word(it.hash) + maybe(it.chain, flag) + number(it.parent) + list(it.runs, runRecord),
  read: (reply) => reply.oneOf([undefined, 'large', 'small', 'playwright'] as const),
};
export const askNextRun = (input: ContinueQuestion) => ask(next, [input])[0];

/** active: the mode of each active run on the case, '' for none. */
const sharing: Rule<{ mode?: string; active: readonly string[] }, boolean> = {
  op: 10,
  write: ({ mode, active }) => maybe(mode, word) + list(active, word),
  read: (reply) => reply.flag(),
};
export const askConflict = (input: { mode?: string; active: readonly string[] }) => ask(sharing, [input])[0];

const step: Rule<(typeof NEXT)[number], Stage> = {
  op: 11,
  write: (name) => number(NEXT.indexOf(name)),
  read: (reply) => reply.known<Stage>([undefined, 'large', 'small']),
};
export const askStage = (name: (typeof NEXT)[number]) => ask(step, [name])[0];
