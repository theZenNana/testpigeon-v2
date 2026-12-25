#!/usr/bin/env node
// The review journal: one row per finding in `metrics/reviews.jsonl`.
//
//   review-log.ts --project P --slice S --reviewer R --round N --verdict finding \
//                 --cause C --caught-by X [--file F] [--line N] [--note T] [--pr N] [--head SHA] [--kit V]
//   review-log.ts --stdin-jsonl [the same options, as defaults]   # one JSON object per line on stdin
//
// A row with `verdict: finding` is a finding and requires `cause` and `caught_by`. A row with `blocked` or
// `acceptable` is the verdict of the round: `cause` and `caught_by` may be absent, for example in a round with
// no findings. In `--stdin-jsonl` mode every row is validated before anything is written: one bad row stops
// the whole batch.
//
// Where it writes: `--metrics-dir D` is the directory that holds `reviews.jsonl`. Without it:
// `<root>/<project>/metrics/`, where the root is `$UNICORN_METRICS_DIR`, then `$XDG_STATE_HOME/unicorn-metrics`,
// then `$HOME/.local/state/unicorn-metrics`.
// Without `--kit` or UNICORN_KIT, the version is read next to `tools/`, then in the current directory, then in
// `rattle/`: from `VERSION`, then `unicorn.lock` (`kitVersion`), then `unicorn.config.json` (`kit`).

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";

// Closed lists. A new cause is added here through a PR to the kit, not through a journal row.
export const CAUSES = [
  "toctou", "cache", "codec", "lint-bypass", "proof-iteration", "oracle-infra", "pr-boundary", "spec-gap",
  "ts-leak", "other",
] as const;
// Only `review` means the problem escaped the automated checks.
export const CAUGHT_BY = ["lint", "gate", "conformance", "review-pack", "review"] as const;
export const VERDICTS = ["blocked", "acceptable", "finding"] as const;

export type Review = {
  ts: string; kit: string | null; project: string; slice: string; pr: number | string | null; head: string | null;
  reviewer: string; round: number; verdict: string; cause: string | null; file: string | null; line: number | null;
  caught_by: string | null; note: string | null;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export function metricsRoot(): string {
  return process.env.UNICORN_METRICS_DIR ||
    NodePath.join(process.env.XDG_STATE_HOME || NodePath.join(NodeOS.homedir(), ".local/state"), "unicorn-metrics");
}

/** A project's `metrics/` directory. The name becomes part of a path, so it cannot contain `/` or `..`. */
export function metricsDir(project: string, exact?: string): string {
  if (!NAME.test(project)) throw new Error(`--project invalid: ${JSON.stringify(project)}`);
  return exact ?? NodePath.join(metricsRoot(), project, "metrics");
}

export function readJsonl<Row>(file: string): Row[] {
  if (!NodeFS.existsSync(file)) return [];
  return NodeFS.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/** A single write call with O_APPEND, so two tools started at once do not interleave their rows. */
export function appendJsonl(file: string, rows: unknown[]): void {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.appendFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
}

const KIT_FILES: [name: string, field: string | null][] = [["VERSION", null], ["unicorn.lock", "kitVersion"], ["unicorn.config.json", "kit"]];

/** The kit has VERSION. A project synced from it has unicorn.lock and unicorn.config.json instead. */
export function kitVersion(): string | null {
  if (process.env.UNICORN_KIT) return process.env.UNICORN_KIT;
  for (const folder of [NodePath.join(import.meta.dirname, ".."), ".", "rattle"]) {
    for (const [name, field] of KIT_FILES) {
      let found: unknown;
      try {
        const content = NodeFS.readFileSync(NodePath.join(folder, name), "utf8");
        found = field === null ? content : JSON.parse(content)?.[field];
      } catch {
        continue;
      }
      if (typeof found === "string" && found.trim()) return found.trim();
    }
  }
  return null;
}

const text = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`invalid value: ${JSON.stringify(value)}`);
  return String(value).trim() || null;
};

const whole = (value: unknown, what: string): number | null => {
  if (value === undefined || value === null || value === "") return null;
  const number = typeof value === "number" ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${what} must be an integer of 1 or more, got ${JSON.stringify(value)}`);
  return number;
};

const oneOf = (value: string | null, list: readonly string[], what: string): string | null => {
  if (value !== null && !list.includes(value)) throw new Error(`unknown ${what}: ${JSON.stringify(value)}. Allowed: ${list.join(", ")}`);
  return value;
};

/** Validates a row and normalizes it to the journal shape. Throws on any bad field. */
export function review(input: Record<string, unknown>, now = new Date()): Review {
  const need = (key: string): string => {
    const value = text(input[key]);
    if (value === null) throw new Error(`missing ${key}`);
    return value;
  };
  const project = need("project");
  if (!NAME.test(project)) throw new Error(`project invalid: ${JSON.stringify(project)}`);
  const verdict = oneOf(need("verdict"), VERDICTS, "verdict")!;
  const cause = oneOf(text(input.cause), CAUSES, "cause");
  const caught = oneOf(text(input.caught_by), CAUGHT_BY, "caught_by");
  const note = text(input.note);
  if (verdict === "finding" && (cause === null || caught === null)) throw new Error("a finding requires cause and caught_by");
  if (cause !== null && caught === null) throw new Error("a cause requires caught_by too");
  if (cause === "other" && note === null) throw new Error("cause=other requires note: say what kind of problem it is");
  const round = whole(input.round, "round");
  if (round === null) throw new Error("missing round");
  const pr = text(input.pr);
  const ts = input.ts === undefined || input.ts === null ? now : new Date(String(input.ts));
  if (Number.isNaN(ts.getTime())) throw new Error(`ts invalid: ${JSON.stringify(input.ts)}`);
  return {
    ts: ts.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    kit: text(input.kit) ?? kitVersion(),
    project,
    slice: need("slice"),
    pr: pr !== null && /^\d+$/.test(pr) ? Number(pr) : pr,
    head: text(input.head),
    reviewer: need("reviewer"),
    round,
    verdict,
    cause,
    file: text(input.file),
    line: whole(input.line, "line"),
    caught_by: caught,
    note,
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      project: { type: "string" }, slice: { type: "string" }, pr: { type: "string" }, head: { type: "string" },
      reviewer: { type: "string" }, round: { type: "string" }, verdict: { type: "string" }, cause: { type: "string" },
      file: { type: "string" }, line: { type: "string" }, "caught-by": { type: "string" }, note: { type: "string" },
      kit: { type: "string" }, "metrics-dir": { type: "string" }, "stdin-jsonl": { type: "boolean" },
    },
  });
  const { "metrics-dir": exact, "stdin-jsonl": batch, "caught-by": caught, ...flags } = values;
  const defaults: Record<string, unknown> = { ...flags, caught_by: caught };
  for (const key of Object.keys(defaults)) if (defaults[key] === undefined) delete defaults[key];
  const inputs: Record<string, unknown>[] = batch
    ? NodeFS.readFileSync(0, "utf8").split("\n").filter((line) => line.trim()).map((line, index) => {
        try {
          return { ...defaults, ...JSON.parse(line) };
        } catch {
          throw new Error(`stdin, line ${index + 1}: not JSON`);
        }
      })
    : [defaults];
  const rows = inputs.map((input, index) => {
    try {
      return review(input);
    } catch (error) {
      throw new Error(`${batch ? `stdin, line ${index + 1}: ` : ""}${(error as Error).message}`);
    }
  });
  const projects = new Set(rows.map((row) => row.project));
  if (exact && projects.size > 1) throw new Error("--metrics-dir takes a single project per batch");
  for (const project of projects) {
    const file = NodePath.join(metricsDir(project, exact), "reviews.jsonl");
    const own = rows.filter((row) => row.project === project);
    appendJsonl(file, own);
    console.log(`review-log: wrote ${own.length} row(s) to ${file}`);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`review-log: ${(error as Error).message}`);
    process.exit(2);
  }
}
