// What the console asks rattle/rules/09-timeline: which artifacts of a run may be read, the order of its screenshots, and where
// each step and task stands. Each function copies facts into the generated codec and the answer out of it. A failed call throws.
import { operations, type ImageKind, type StepState } from '../rattle/rules/09-timeline/timeline_wire/ts/codec.ts';
import { noCache } from './rattle-http.ts';
import { bytes, exact, maybe, textOf, whole } from './rattle-result.ts';
import { callOp } from './rattle-transport.ts';

const OPS = {
  file_names: noCache(operations.file_names),
  record_path: noCache(operations.record_path),
  screenshots: noCache(operations.screenshots),
  frames: noCache(operations.frames),
  pick_images: noCache(operations.pick_images),
  outcomes: noCache(operations.outcomes),
  seats: noCache(operations.seats),
  flow_input: noCache(operations.flow_input),
};

// ---- Times. A file or a record may have a fraction of a millisecond, and the wire has only whole numbers. The rules compare,
// add and subtract times and read no unit, so they get 1/4096 ms: every double around today's epoch is a whole number of those.
const TICKS = 4096;
/** Farther from 1970 than any run, and small enough for the sums the rules make. */
const FARTHEST = 2 ** 50;
/** A record on disk may hold any number; one that is no time counts as missing. */
export const isTime = (value: unknown): value is number => typeof value === 'number' && Math.abs(value) < FARTHEST;
const ticks = (ms: number): bigint => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError('Rattle: expected a finite time');
  return BigInt(Math.round(ms * TICKS));
};
const msOf = (value: bigint): number => Number(value) / TICKS;

// ---- What may be read

export const askFileNames = (names: readonly string[]): readonly (ImageKind | null)[] => callOp(OPS.file_names, names.map(bytes));
export const askRecordPath = (path: string): boolean => callOp(OPS.record_path, bytes(path));
/** The bytes read so far with this file too, or undefined when it does not fit. */
export const askBudget = (used: number, size: number): number | undefined =>
  maybe(callOp(operations.budget, { used: whole(used), size: whole(size) }), exact) ?? undefined;

// ---- The screenshots

type Shot = { file: string; capturedAt?: number };
const captured = (value: bigint | null) => (value === null ? {} : { capturedAt: msOf(value) });

export function askScreenshots(files: readonly { name: string; modified: number | undefined }[], captures: readonly { path: string; at: number }[]): Shot[] {
  return callOp(OPS.screenshots, {
    files: files.map(({ name, modified }) => ({ name: bytes(name), modified: maybe(modified, ticks) })),
    captures: captures.map(({ path, at }) => ({ path: bytes(path), captured: ticks(at) })),
  }).map((shot) => ({ file: textOf(shot.file), ...captured(shot.captured) }));
}

const shotOf = ({ file, capturedAt }: Shot) => ({ file: bytes(file), captured: maybe(capturedAt, ticks) });
export function askFrames(screenshots: readonly Shot[], links: readonly (Shot & { step: number })[]): (Shot & { stepIndices: number[] })[] {
  return callOp(OPS.frames, { screenshots: screenshots.map(shotOf), links: links.map((link) => ({ ...shotOf(link), step: link.step })) })
    .map((frame) => ({ file: textOf(frame.file), ...captured(frame.captured), stepIndices: [...frame.steps] }));
}

/** The places of the frames a reviewer gets. The size is undefined for a file that does not open. */
export const askImages = (
  steps: readonly { status: string; hasError: boolean }[], frames: readonly { file: string; stepIndices: readonly number[]; size: number | undefined }[],
): number[] => callOp(OPS.pick_images, {
  steps: steps.map(({ status, hasError }) => ({ status: bytes(status), has_error: hasError })),
  frames: frames.map(({ file, stepIndices, size }) => ({ file: bytes(file), steps: stepIndices, size: maybe(size, whole) })),
}).map(exact);

// ---- The steps

type Window = { startedAt?: number; endedAt?: number; durationMs?: number };
const windowOf = ({ startedAt, endedAt, durationMs }: Window) => ({ started: maybe(startedAt, ticks), ended: maybe(endedAt, ticks), duration: maybe(durationMs, ticks) });

export type StepDetail = Window & { status: string | undefined; hasError: boolean; isSkipped: boolean };
export function askOutcome({ status, hasError, isSkipped, ...window }: StepDetail): { state: StepState; durationMs: number | undefined } {
  const [{ state, duration }] = callOp(OPS.outcomes, [{ status: maybe(status, bytes), has_error: hasError, is_skipped: isSkipped, ...windowOf(window) }]);
  // The step's own duration comes back as it was written, not rounded to a tick.
  const own = window.durationMs;
  return { state, durationMs: duration === null ? undefined : own !== undefined && ticks(own) === duration ? own : msOf(duration) };
}

/** Where each step of the summary stands, whether a saved step was there, and whose status counts. */
export const askSeats = (
  steps: readonly { startedAt?: number; state: StepState }[], saved: readonly { startedAt?: number; status: string }[],
): { place: number; isSaved: boolean; takesStatus: boolean }[] => callOp(OPS.seats, {
  steps: steps.map(({ startedAt, state }) => ({ started: maybe(startedAt, ticks), state })),
  saved: saved.map(({ startedAt, status }) => ({ started: maybe(startedAt, ticks), status: bytes(status) })),
}).map(({ place, is_saved, takes_status }) => ({ place: exact(place), isSaved: is_saved, takesStatus: takes_status }));

/** The tasks in the order of the page, each with the place of its step, or undefined for one of its own. */
export const askTaskPlaces = (steps: readonly Window[], tasks: readonly { startedAt?: number }[]): { task: number; step: number | undefined }[] =>
  callOp(operations.place_tasks, { steps: steps.map(windowOf), tasks: tasks.map(({ startedAt }) => maybe(startedAt, ticks)) })
    .map(({ task, step }) => ({ task: exact(task), step: maybe(step, exact) ?? undefined }));

/** What a reviewer reads of a flow step; undefined when nothing of it may be shown. */
export const askFlowInput = (verb: string, words: readonly string[]): string | undefined =>
  maybe(callOp(OPS.flow_input, { verb: bytes(verb), words: words.map(bytes) }), textOf) ?? undefined;
