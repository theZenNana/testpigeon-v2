// What a live recording and the watch over slow pages ask Rattle: rattle/rules/10-record, and the two rules of
// rattle/rules/06-redact about what a recording may write. Each function copies facts into the record its rule reads and copies
// the answer back. Nothing here decides, and a call that throws has no other answer.
import { operations as redaction, type Capture } from '../rattle/rules/06-redact/redact_wire/ts/codec.ts';
import {
  operations, type Action, type Batch, type CliAnswer, type Display, type Evidence, type Finish, type Guard, type Launch, type LaunchFlaw,
  type LineKind, type ListCall, type Load, type Moment, type NextValidation, type StartFlaw, type Step, type StepEnd, type Taken, type Watch,
} from '../rattle/rules/10-record/record_wire/ts/codec.ts';
import { bytes, maybe, noCache, whole } from './rattle-http.ts';
import { callOp } from './rattle-transport.ts';

export type { Load, Step } from '../rattle/rules/10-record/record_wire/ts/codec.ts';

const OPS = {
  check_start: noCache(operations.check_start),
  read_line: noCache(operations.read_line),
  takes_wrong_text: noCache(operations.takes_wrong_text),
  before_evidence: noCache(operations.before_evidence),
  may_finish: noCache(operations.may_finish),
  read_options: noCache(operations.read_options),
  check_launch: noCache(operations.check_launch),
  pick_display: noCache(operations.pick_display),
  slow_event: noCache(operations.slow_event),
  route_parts: noCache(operations.route_parts),
  guard_node: noCache(operations.guard_node),
  list_call: noCache(operations.list_call),
  pending_lists: noCache(operations.pending_lists),
};

// ---- The lines and the steps of a recording

const ACTIONS: Readonly<Record<string, Action>> = {
  open: 'Open', click: 'Click', fill: 'Fill', press: 'Press', route: 'Route', openRow: 'OpenRow', upload: 'Upload', switch: 'Switch',
  pair: 'Pair', reuse: 'Reuse', visible: 'Visible', text: 'Text', value: 'Value', once: 'Once', download: 'Download', assert: 'Assert',
};
const actionOf = (action: unknown): Action => (typeof action === 'string' && Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : 'Other');

/** The same text for equal JSON values, whatever the order of their keys. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, it: unknown) =>
  it && typeof it === 'object' && !Array.isArray(it) ? Object.fromEntries(Object.entries(it).sort(([a], [b]) => (a < b ? -1 : 1))) : it) ?? 'null';
/** Rattle only compares the two fields, so each one is JSON: a value of another type stays another value. */
const rowOf = ({ cube, match }: Record<string, unknown>) => ({ cube: bytes(canonical(cube)), key: bytes(canonical(match)) });

export function stepOf(node: string, input: Record<string, unknown>): Step {
  switch (node) {
    case 'app.browser': return { tag: 'Browser', value: actionOf(input.action) };
    case 'app.session': return { tag: 'Session', value: actionOf(input.action) };
    case 'app.reload': return { tag: 'Reload' };
    case 'app.signIn': return { tag: 'SignIn', value: input.attempt === 'wrong' ? 'Wrong' : 'Other' };
    case 'app.dbRowExists': return { tag: 'RowExists', value: rowOf(input) };
    case 'app.dbRowAbsent': return { tag: 'RowAbsent', value: rowOf(input) };
    case 'app.dbFieldEmpty': return { tag: 'FieldEmpty', value: rowOf(input) };
    case 'app.pairLogin': return { tag: 'PairLogin' };
    default: throw new TypeError('Rattle: no step of a recording has this node');
  }
}

export const checkStart = (id: string | undefined, isEnvOff: boolean, verifyDb: boolean | undefined): StartFlaw | null =>
  callOp(OPS.check_start, { id: maybe(id), is_env_off: isEnvOff, verify_db: verifyDb ?? null });

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** What a line of the input is, with the node and the input of a step. The error of JSON.parse is never passed on: it quotes the line. */
export function readLine(line: string): { kind: LineKind; node: string; original: Record<string, unknown> } {
  const text = line.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch { /* Rattle gets no entry and refuses the line, unless it is a keyword. */ }
  const entries = isObject(parsed) ? Object.entries(parsed) : undefined;
  const [node, original] = entries?.[0] ?? ['', undefined];
  const kind = callOp(OPS.read_line, {
    text: bytes(text), entry: entries ? { count: entries.length, node: bytes(node), is_object: isObject(original) } : null,
  });
  return { kind, node, original: isObject(original) ? original : {} };
}

export const takesWrongText = (step: Step, shown: string, done: readonly Step[]): boolean =>
  callOp(OPS.takes_wrong_text, { step, shown: bytes(shown), done });
export const beforeEvidence = (it: { step: Step; hasError: boolean; isSkipped: boolean; wasOnPair: boolean }): Evidence =>
  callOp(OPS.before_evidence, { step: it.step, has_error: it.hasError, is_skipped: it.isSkipped, was_on_pair: it.wasOnPair });
export const afterEvidence = (taken: Taken): StepEnd => callOp(operations.after_evidence, taken);
export const mayFinish = (isFinished: boolean, zone: string | undefined, steps: readonly Step[]): Finish =>
  callOp(OPS.may_finish, { is_finished: isFinished, zone: maybe(zone), steps });

/** The rules of 06-redact read UTF-16 code units, one number each. */
const unitsOf = (text: string) => {
  if (typeof text !== 'string') throw new TypeError(`Rattle: expected a text, not ${typeof text}`);
  return Array.from({ length: text.length }, (_, at) => text.charCodeAt(at));
};
export const refusesEntry = (text: string, isKey: boolean): boolean => callOp(redaction.refuses_entry, { is_key: isKey, text: unitsOf(text) });
export const captureOf = ({ pathname, hash, search }: URL, isPaired: boolean): Capture =>
  callOp(redaction.capture_of, { path: unitsOf(pathname), has_hash: hash !== '', has_search: search !== '', is_paired: isPaired });

// ---- The recording command and its validation

export const readOptions = (args: readonly { text: string; isEmail: boolean }[], zones: Readonly<Record<string, readonly string[]>>): CliAnswer =>
  callOp(OPS.read_options, {
    args: args.map(({ text, isEmail }) => ({ text: bytes(text), is_email: isEmail })),
    zones: Object.entries(zones).map(([zone, groups]) => ({ zone: bytes(zone), groups: groups.map(bytes) })),
  });
/** waited and poll are seconds. Without a batch this is the first wait. */
export const validateStep = (waited: number, poll: number | null, batch: Batch | null): NextValidation =>
  callOp(operations.validate_step, { waited, poll, batch });
export const checkLaunch = (facts: Omit<Launch, 'verify_db'>, verifyDb: string | undefined): LaunchFlaw | null =>
  callOp(OPS.check_launch, { ...facts, verify_db: maybe(verifyDb) });
export const pickDisplay = (it: { hasWayland: boolean; hasX11: boolean; hasRuntime: boolean; sockets: readonly string[] }): Display =>
  callOp(OPS.pick_display, { has_wayland: it.hasWayland, has_x11: it.hasX11, has_runtime: it.hasRuntime, sockets: it.sockets.map(bytes) });
export const isFilmComplete = (it: { login: boolean | null; steps: number; shots: number; isLookPending: boolean }): boolean =>
  callOp(operations.is_film_complete, { login: it.login, steps: it.steps, shots: it.shots, is_look_pending: it.isLookPending });

// ---- Pages that load for too long

/** One look at the page. key is a digest, never the address. Without limitMs the rule takes its own limit. */
export const slowEvent = (load: Load | null, seen: { key: string; isShown: boolean; isWatched: boolean } | null, now: number, limitMs?: number): Watch =>
  callOp(OPS.slow_event, {
    load, seen: seen && { key: bytes(seen.key), is_shown: seen.isShown, is_watched: seen.isWatched },
    now: whole(now), limit_ms: limitMs !== undefined ? whole(limitMs) : null,
  });
/** How many of the first parts a report may name, or null for a page that is never watched. */
export const routeParts = (parts: readonly string[]): number | null => callOp(OPS.route_parts, parts.map(bytes));
export const guardNode = (node: string, isExceeded: boolean, moment: Moment): Guard =>
  callOp(OPS.guard_node, { node: bytes(node), is_exceeded: isExceeded, moment });

// A socket carries any JSON. A field that is no text has no name the rule knows.
const wordOf = (value: unknown) => bytes(typeof value === 'string' ? value : '');
export const listSent = (kind: unknown, method: unknown, cube: unknown): ListCall => callOp(OPS.list_call, {
  tag: 'Sent', value: { kind: wordOf(kind), method: wordOf(method), cube: typeof cube === 'string' ? bytes(cube) : null },
});
export const listReceived = (hasExit: boolean, isPending: boolean, exit: unknown): ListCall =>
  callOp(OPS.list_call, { tag: 'Received', value: { has_exit: hasExit, is_pending: isPending, exit: wordOf(exit) } });
export const startSecond = (startedAt: number, runStartedAt: number): number =>
  Number(callOp(operations.start_second, { started_at: whole(startedAt), run_started_at: whole(runStartedAt) }));
/** The places of the lists that the page of this path waits for. */
export const pendingLists = (path: string, cubes: readonly string[]): number[] =>
  callOp(OPS.pending_lists, { path: bytes(path), cubes: cubes.map(bytes) }).map(Number);
