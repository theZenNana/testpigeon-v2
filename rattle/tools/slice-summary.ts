#!/usr/bin/env node
// The summary of a slice, written at merge time to `metrics/slice-summary.json`.
//
//   slice-summary.ts update --project P --slice S --class A|N2|B
//                    [--repo DIR --base REV --head REV [--open] [--paths a,b] [--generated-re RE]]
//                    [--first-commit-ts T] [--merge-ts T] [--duration-hours N]
//                    [--manual-lines N] [--generated-lines N] [--kit V] [--note T] [--provenance field=text ...]
//   slice-summary.ts stats  --project P [--class A|N2|B] [--json]
//
// File shape: one JSON object, keyed by slice name, with the slice's row as the value.
//   { "S1": { "slice": "S1", "class": "A", "kit": "2.0.0", "first_commit_ts": "...", "merge_ts": "...",
//             "duration_hours": 1.5, "manual_lines": 320, "generated_lines": 0, "gate_runs": 4,
//             "proof_fail_by_fn": { "f": 2 }, "review_rounds": 2, "findings_by_cause": { "codec": 1 } } }
// Classes: A = pure decision, N2 = state machine, B = new algorithm over bytes.
// A number that cannot be measured stays `null`, never 0. `provenance` says where each field comes from.
// A slice is closed once it has `merge_ts`. Only closed slices count toward the median and p90.
//
// `update` recomputes `gate_runs`, `proof_fail_by_fn`, `review_rounds` and `findings_by_cause` from the journals.
// The rest comes from git (`--repo --base --head`) or from options, and whatever is not given stays as it was
// in the file. `--head` is the commit on the main branch that contains the slice. With `--open`, the slice is
// not merged yet.
//
// `update` holds `slice-summary.json.lock` for its whole read-modify-write, so concurrent updates on one
// project run one after another instead of overwriting each other.
//
// Where it writes: `--metrics-dir D` is the directory that holds the file. Without it:
// `<root>/<project>/metrics/`, where the root is `$UNICORN_METRICS_DIR`, then `$XDG_STATE_HOME/unicorn-metrics`,
// then `$HOME/.local/state/unicorn-metrics`. Without `--kit`, a new slice gets the version that review-log.ts finds:
// `VERSION`, then `unicorn.lock`, then `unicorn.config.json`.

import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";
import { kitVersion, metricsDir, readJsonl, type Review } from "./review-log.ts";

export const CLASSES = ["A", "N2", "B"] as const;
const LOCK_WAIT_MS = 10_000;

export type Run = { slice: string; kind: string; target: string | null; fn: string | null; failure_class: string };
export type Slice = {
  slice: string; class: string; kit: string | null; first_commit_ts: string | null; merge_ts: string | null;
  duration_hours: number | null; manual_lines: number | null; generated_lines: number | null;
  gate_runs: number | null; proof_fail_by_fn: Record<string, number>; review_rounds: number | null;
  findings_by_cause: Record<string, number>; note?: string; provenance?: Record<string, string>;
};

/** The median: for an even number of values, the mean of the two middle ones. `null` for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** p90 by nearest rank: the `ceil(0.9 × n)`-th value in ascending order. `null` for an empty list. */
export function p90(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.9 * sorted.length) - 1];
}

const count = (keys: string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const key of keys.sort()) out[key] = (out[key] ?? 0) + 1;
  return out;
};

/** The part computed from the journals. `runs === null` means `runs.jsonl` is missing, so `gate_runs` stays unknown. */
export function fromLogs(slice: string, runs: Run[] | null, reviews: Review[]) {
  const own = (runs ?? []).filter((run) => run.slice === slice);
  const seen = reviews.filter((row) => row.slice === slice);
  return {
    gate_runs: runs === null ? null : own.filter((run) => run.kind === "gate").length,
    // A killed mutant has class `killed`, so it never lands here. Without `fn`, the key is the target.
    proof_fail_by_fn: count(own.filter((run) => run.failure_class === "proof").map((run) => run.fn ?? run.target ?? "?")),
    // With no review rows at all, the number of rounds is unknown, not zero.
    review_rounds: seen.length ? Math.max(...seen.map((row) => row.round)) : null,
    findings_by_cause: count(seen.flatMap((row) => (row.cause ? [row.cause] : []))),
  };
}

const spread = (values: number[]) => ({ n: values.length, median: median(values), p90: p90(values) });
const numbers = (values: (number | null)[]): number[] => values.filter((value): value is number => value !== null);

/** Median and p90 over the closed slices, overall and per class. */
export function stats(slices: Slice[], only?: string) {
  const wanted = slices.filter((slice) => !only || slice.class === only);
  const closed = wanted.filter((slice) => slice.merge_ts);
  const one = (group: Slice[]) => ({
    closed: group.length,
    duration_hours: spread(numbers(group.map((slice) => slice.duration_hours))),
    review_rounds: spread(numbers(group.map((slice) => slice.review_rounds))),
  });
  return {
    open: wanted.length - closed.length,
    ...one(closed),
    by_class: Object.fromEntries(CLASSES.map((name) => [name, one(closed.filter((slice) => slice.class === name))])),
  };
}

export function readSlices(file: string): Record<string, Slice> {
  return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
}

/** Takes the exclusive lock next to `file`, waiting for other holders. The lock is released when the process exits. */
function lock(file: string): void {
  const path = `${file}.lock`;
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      // `wx` fails with EEXIST when the file exists, so exactly one process can create it.
      NodeFS.writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      // shortcut: a holder killed by a signal leaves the lock behind and it is never stolen, upgrade to
      // dead-holder detection if stale locks show up in practice.
      if (Date.now() > deadline) {
        throw new Error(`${path} is still held after ${LOCK_WAIT_MS / 1000}s. If no other update is running, delete it and retry.`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  process.on("exit", () => NodeFS.rmSync(path, { force: true }));
}

const iso = (value: string, what: string): string => {
  if (Number.isNaN(Date.parse(value))) throw new Error(`${what} is not a date: ${JSON.stringify(value)}`);
  return value;
};

const natural = (value: string, what: string): number => {
  if (!/^\d+$/.test(value)) throw new Error(`${what} must be an integer of 0 or more, got ${JSON.stringify(value)}`);
  return Number(value);
};

/** The slice's timestamps and line counts, read from git. Only reads the repository. */
function fromGit(repo: string, base: string, head: string, open: boolean, paths: string[], generated: RegExp) {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  // The oldest author date, not the first commit listed: after a rebase, history order is no longer work order.
  const first = git("log", "--format=%aI", `${base}..${head}`).split("\n").filter(Boolean)
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  if (!first) throw new Error(`no commits in ${base}..${head}`);
  const lines = { manual_lines: 0, generated_lines: 0 };
  for (const row of git("diff", "--numstat", "--no-renames", base, head, "--", ...paths).split("\n")) {
    const [added, , file] = row.split("\t");
    // shortcut: only `.rt` and `.antt` count as Rattle code and "generated" is recognized by path, upgrade when
    // the codec generator marks its own outputs.
    if (!file || !/\.(rt|antt)$/.test(file) || !/^\d+$/.test(added)) continue;
    lines[generated.test(file) ? "generated_lines" : "manual_lines"] += Number(added);
  }
  return { first_commit_ts: first, merge_ts: open ? null : git("show", "-s", "--format=%cI", head), ...lines };
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" }, slice: { type: "string" }, class: { type: "string" }, kit: { type: "string" },
      repo: { type: "string" }, base: { type: "string" }, head: { type: "string" }, open: { type: "boolean" },
      paths: { type: "string" }, "generated-re": { type: "string" },
      "first-commit-ts": { type: "string" }, "merge-ts": { type: "string" }, "duration-hours": { type: "string" },
      "manual-lines": { type: "string" }, "generated-lines": { type: "string" }, note: { type: "string" },
      provenance: { type: "string", multiple: true }, "metrics-dir": { type: "string" }, json: { type: "boolean" },
    },
  });
  if (!values.project) throw new Error("missing --project");
  if (values.class && !CLASSES.includes(values.class as never)) throw new Error(`unknown --class: ${values.class}. Allowed: ${CLASSES.join(", ")}`);
  const dir = metricsDir(values.project, values["metrics-dir"]);
  const file = NodePath.join(dir, "slice-summary.json");

  if (positionals[0] === "stats") {
    const result = stats(Object.values(readSlices(file)), values.class);
    if (values.json) return console.log(JSON.stringify(result, null, 2));
    const line = (label: string, group: ReturnType<typeof stats>["by_class"][string]) =>
      console.log(`${label.padEnd(6)} closed=${group.closed}  hours: n=${group.duration_hours.n} median=${group.duration_hours.median} p90=${group.duration_hours.p90}` +
        `  rounds: n=${group.review_rounds.n} median=${group.review_rounds.median} p90=${group.review_rounds.p90}`);
    line("all", result);
    for (const name of CLASSES) line(name, result.by_class[name]);
    return console.log(`open=${result.open}`);
  }
  if (positionals[0] !== "update") throw new Error("unknown command. Use update or stats.");

  if (!values.slice?.trim()) throw new Error("missing --slice");
  // Everything from this read to the rename below runs under the lock, so no concurrent update is lost.
  lock(file);
  const slices = readSlices(file);
  const old: Partial<Slice> = slices[values.slice] ?? {};
  const kind = values.class ?? old.class;
  if (!kind) throw new Error("a new slice requires --class");
  if (values.repo && !(values.base && values.head)) throw new Error("--repo requires --base and --head");
  const git = values.repo
    ? fromGit(values.repo, values.base!, values.head!, values.open ?? false,
        (values.paths ?? ".").split(","), new RegExp(values["generated-re"] ?? "(^|/)generated/"))
    : {};
  const given = {
    ...(values["first-commit-ts"] && { first_commit_ts: iso(values["first-commit-ts"], "--first-commit-ts") }),
    ...(values["merge-ts"] && { merge_ts: iso(values["merge-ts"], "--merge-ts") }),
    ...(values["manual-lines"] && { manual_lines: natural(values["manual-lines"], "--manual-lines") }),
    ...(values["generated-lines"] && { generated_lines: natural(values["generated-lines"], "--generated-lines") }),
  };
  const known = { first_commit_ts: null, merge_ts: null, manual_lines: null, generated_lines: null, ...old, ...git, ...given };
  let hours = old.duration_hours ?? null;
  if (values["duration-hours"]) {
    hours = Number(values["duration-hours"]);
    if (!Number.isFinite(hours) || hours < 0) throw new Error(`--duration-hours invalid: ${values["duration-hours"]}`);
  } else if (known.first_commit_ts && known.merge_ts && (values.repo || given.first_commit_ts || given.merge_ts)) {
    hours = Math.round(((Date.parse(known.merge_ts) - Date.parse(known.first_commit_ts)) / 3_600_000) * 1000) / 1000;
  }
  const provenance = { ...old.provenance };
  for (const pair of values.provenance ?? []) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`--provenance expects field=text, got ${JSON.stringify(pair)}`);
    provenance[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const runsFile = NodePath.join(dir, "runs.jsonl");
  const note = values.note ?? old.note;
  const entry: Slice = {
    slice: values.slice,
    class: kind,
    kit: values.kit ?? old.kit ?? kitVersion(),
    first_commit_ts: known.first_commit_ts,
    merge_ts: known.merge_ts,
    duration_hours: hours,
    manual_lines: known.manual_lines,
    generated_lines: known.generated_lines,
    ...fromLogs(values.slice, NodeFS.existsSync(runsFile) ? readJsonl<Run>(runsFile) : null,
      readJsonl<Review>(NodePath.join(dir, "reviews.jsonl"))),
    ...(note && { note }),
    ...(Object.keys(provenance).length > 0 && { provenance }),
  };
  slices[values.slice] = entry;
  // Atomic write: a reader sees the old file or the new one, never a half-written one.
  NodeFS.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(slices, null, 2) + "\n");
  NodeFS.renameSync(`${file}.${process.pid}.tmp`, file);
  console.log(JSON.stringify(entry));
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`slice-summary: ${(error as Error).message}`);
    process.exit(2);
  }
}
