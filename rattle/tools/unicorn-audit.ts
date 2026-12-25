#!/usr/bin/env node
// The repeatable audit loop: what escapes the automated checks and what is worth automating.
//
//   unicorn-audit.ts collect [--since <audit-version or date>] [--metrics-root DIR] [--json]
//   unicorn-audit.ts record  --version V [--rules-added a,b] [--since ...] [--project P] [--metrics-root DIR]
//
// `collect` reads `<root>/*/metrics/{runs.jsonl,reviews.jsonl,slice-summary.json}` from every project and
// prints, per cause: occurrences, projects, kit versions, how many escaped to review and the share caught
// before review. A cause with at least 2 `caught_by: review` occurrences is an automation candidate.
//
// `record` appends one row to `metrics/audits.jsonl` of each project (or only of `--project`) and warns when
// two consecutive audits bring no improvement.
//
// `--since` takes a date or the version of an already recorded audit. The version is looked up in each
// project's `audits.jsonl`. A project that lacks it, being newer than the audit, contributes all its rows.
// The root: `--metrics-root`, then `$UNICORN_METRICS_DIR`, then `$XDG_STATE_HOME/unicorn-metrics`, then
// `$HOME/.local/state/unicorn-metrics`.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";
import { appendJsonl, CAUSES, metricsRoot, readJsonl, type Review } from "./review-log.ts";
import { median, readSlices, type Run, type Slice } from "./slice-summary.ts";

// From cheapest to most expensive. A candidate gets the first tier that can catch it.
export const TIERS = ["lint", "conformance", "template/codegen", "review-checklist"] as const;
export const CANDIDATE_AT = 2;

// The cheapest tier that can catch each cause.
export const CHEAPEST: Record<(typeof CAUSES)[number], (typeof TIERS)[number]> = {
  // A gate or linter bypass: closed with a rule in the judge.
  "lint-bypass": "lint",
  // A crossed PR boundary: `check-pr` is the judge too, so again a lint rule.
  "pr-boundary": "lint",
  // A window between check and use: visible only at run time, so a conformance test on the transport.
  toctou: "conformance",
  // A mutable cache, or one without the digest in its key: a conformance test on the transport.
  cache: "conformance",
  // An oracle or mutation that passes for the wrong reasons: a conformance test on the oracle.
  "oracle-infra": "conformance",
  // A wrong hand-written codec: gone once the codec comes from the generator.
  codec: "template/codegen",
  // A proof redone many times: a template with the lemmas already proved.
  "proof-iteration": "template/codegen",
  // A specification that is wrong against the requirement: not automated, stays on the review checklist.
  "spec-gap": "review-checklist",
  // A decision leaked into TypeScript: a design issue, stays on the review checklist.
  "ts-leak": "review-checklist",
  // Unclassified: read the notes first, then pick a cause from the list.
  other: "review-checklist",
};

export type Audit = {
  ts: string; version: string; project: string; rules_added: string[]; since: string | null;
  before: { findings: number; caught_by_review: number } | null;
  after: { findings: number; caught_by_review: number };
  catch_rate: number | null; median_review_rounds: number | null; improved: boolean | null;
};
export type Project = { project: string; runs: Run[]; reviews: Review[]; slices: Slice[] };

const rate = (caught: number, total: number): number | null => (total ? Math.round((caught / total) * 1000) / 1000 : null);

/** The per-cause table over the given projects, plus the two indicators of the loop. */
export function collect(projects: Project[]) {
  const reviews = projects.flatMap((project) => project.reviews.filter((row) => row.cause));
  const causes = CAUSES.flatMap((cause) => {
    const rows = reviews.filter((row) => row.cause === cause);
    if (rows.length === 0) return [];
    const escaped = rows.filter((row) => row.caught_by === "review").length;
    const candidate = escaped >= CANDIDATE_AT;
    return [{
      cause,
      occurrences: rows.length,
      projects: [...new Set(rows.map((row) => row.project))].sort(),
      kit_versions: [...new Set(rows.map((row) => row.kit ?? "?"))].sort(),
      caught_by_review_count: escaped,
      pre_review_catch_rate: rate(rows.length - escaped, rows.length),
      candidate,
      recommended_tier: candidate ? CHEAPEST[cause] : null,
    }];
  }).sort((a, b) => b.caught_by_review_count - a.caught_by_review_count || b.occurrences - a.occurrences);
  const escaped = reviews.filter((row) => row.caught_by === "review").length;
  const runs = projects.flatMap((project) => project.runs);
  const closed = projects.flatMap((project) => project.slices.filter((slice) => slice.merge_ts));
  return {
    projects: projects.map((project) => project.project).sort(),
    findings: reviews.length,
    caught_by_review: escaped,
    catch_rate: rate(reviews.length - escaped, reviews.length),
    closed_slices: closed.length,
    median_review_rounds: median(closed.flatMap((slice) => (slice.review_rounds === null ? [] : [slice.review_rounds]))),
    runs: {
      total: runs.length,
      proof_failures: runs.filter((run) => run.failure_class === "proof").length,
      infra_errors: runs.filter((run) => run.failure_class === "infra_error").length,
    },
    causes,
    candidates: causes.filter((row) => row.candidate).map((row) => row.cause),
  };
}

/** True when the pre-review catch rate rose or the median review rounds fell. `null` when a term is missing. */
export function improved(previous: Audit | undefined, catchRate: number | null, rounds: number | null): boolean | null {
  if (!previous) return null;
  const better = [
    previous.catch_rate === null || catchRate === null ? null : catchRate > previous.catch_rate,
    previous.median_review_rounds === null || rounds === null ? null : rounds < previous.median_review_rounds,
  ];
  return better.includes(true) ? true : better.includes(false) ? false : null;
}

function load(root: string, since: string | undefined, only?: string): Project[] {
  if (!NodeFS.existsSync(root)) throw new Error(`${root} does not exist`);
  const names = NodeFS.readdirSync(root).filter((name) => NodeFS.existsSync(NodePath.join(root, name, "metrics"))).sort();
  if (only && !names.includes(only)) throw new Error(`unknown project: ${only}`);
  const date = since === undefined ? NaN : Date.parse(since);
  let tagSeen = false;
  const projects = names.filter((name) => !only || name === only).map((project) => {
    const dir = NodePath.join(root, project, "metrics");
    let from = Number.isNaN(date) ? -Infinity : date;
    if (since !== undefined && Number.isNaN(date)) {
      const tagged = readJsonl<Audit>(NodePath.join(dir, "audits.jsonl")).filter((row) => row.version === since).at(-1);
      if (tagged) [tagSeen, from] = [true, Date.parse(tagged.ts)];
    }
    const after = (ts: string | null | undefined) => ts !== null && ts !== undefined && Date.parse(ts) >= from;
    return {
      project,
      runs: readJsonl<Run & { ts: string }>(NodePath.join(dir, "runs.jsonl")).filter((row) => after(row.ts)),
      reviews: readJsonl<Review>(NodePath.join(dir, "reviews.jsonl")).filter((row) => after(row.ts)),
      slices: Object.values(readSlices(NodePath.join(dir, "slice-summary.json")))
        .filter((slice) => from === -Infinity || after(slice.merge_ts)),
    };
  });
  if (since !== undefined && Number.isNaN(date) && !tagSeen) throw new Error(`--since ${since}: neither a date nor a recorded audit version`);
  return projects;
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      since: { type: "string" }, "metrics-root": { type: "string" }, json: { type: "boolean" },
      version: { type: "string" }, "rules-added": { type: "string" }, project: { type: "string" },
    },
  });
  const root = values["metrics-root"] ?? metricsRoot();

  if (positionals[0] === "collect") {
    const result = collect(load(root, values.since, values.project));
    if (values.json) return console.log(JSON.stringify(result, null, 2));
    console.log(`projects: ${result.projects.join(", ") || "none"}`);
    console.log(`findings: ${result.findings}, escaped to review: ${result.caught_by_review}, pre-review catch rate: ${result.catch_rate ?? "unknown"}`);
    console.log(`closed slices: ${result.closed_slices}, median review rounds: ${result.median_review_rounds ?? "unknown"}`);
    console.log(`runs: ${result.runs.total}, proof failures: ${result.runs.proof_failures}, infrastructure errors: ${result.runs.infra_errors}\n`);
    const table = [["cause", "occurrences", "projects", "kit_versions", "caught_by_review_count", "pre_review_catch_rate", "candidate"],
      ...result.causes.map((row) => [row.cause, row.occurrences, row.projects.join(","), row.kit_versions.join(","),
        row.caught_by_review_count, row.pre_review_catch_rate, row.candidate ? `YES: ${row.recommended_tier}` : "no"])];
    const widths = table[0].map((_, column) => Math.max(...table.map((row) => String(row[column]).length)));
    for (const row of table) console.log(row.map((cell, column) => String(cell).padEnd(widths[column])).join("  ").trimEnd());
    if (result.candidates.length) {
      console.log(`\nCandidates (at least ${CANDIDATE_AT} occurrences with caught_by: review). The tiers, from cheap to expensive: ${TIERS.join(" -> ")}.`);
      console.log("If the proposed tier cannot catch the pattern, move down to the next one and write down why.");
    }
    return;
  }
  if (positionals[0] !== "record") throw new Error("unknown command. Use collect or record.");

  if (!values.version?.trim()) throw new Error("missing --version");
  const rules = (values["rules-added"] ?? "").split(",").map((rule) => rule.trim()).filter(Boolean);
  for (const project of load(root, values.since, values.project)) {
    const now = collect([project]);
    const file = NodePath.join(root, project.project, "metrics", "audits.jsonl");
    const previous = readJsonl<Audit>(file).at(-1);
    const entry: Audit = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
      version: values.version,
      project: project.project,
      rules_added: rules,
      since: values.since ?? null,
      before: previous?.after ?? null,
      after: { findings: now.findings, caught_by_review: now.caught_by_review },
      catch_rate: now.catch_rate,
      median_review_rounds: now.median_review_rounds,
      improved: improved(previous, now.catch_rate, now.median_review_rounds),
    };
    appendJsonl(file, [entry]);
    console.log(JSON.stringify(entry));
    if (entry.improved === false && previous?.improved === false) {
      console.error(`unicorn-audit: ${project.project}: two consecutive audits without improvement (${previous.version}, ${entry.version}). ` +
        "Stop adding rules and revisit the cause classification.");
    }
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`unicorn-audit: ${(error as Error).message}`);
    process.exit(2);
  }
}
