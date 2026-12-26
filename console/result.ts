// Midscene summary.json v3 on disk, read into the console's Run. Read-only: every file must sit under root
// (MIDSCENE_RUN_DIR) and be reached without a symlink. No HTML, no raw output; text goes through redact.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as Schema from 'effect/Schema';
import { askPaths } from './rattle.ts';
import { askRedact, askRedactFull, askShortPaths } from './rattle-redact.ts';
import { askFailureSource, askFile, askRunEnd, askRunEvidence, askStepStatuses, askSummaryNames, rethrowRattle, type StepFacts } from './rattle-result.ts';
import type { Run } from './store.ts';

const Step = Schema.Struct({
  phase: Schema.String,
  node: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.Unknown),
  endedAt: Schema.optional(Schema.Unknown),
  durationMs: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.NullOr(Schema.Struct({ message: Schema.optional(Schema.String) }))),
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
});
type Step = typeof Step.Type;
const StepFile = Schema.Struct({ steps: Schema.Array(Step) });
const DocumentFile = Schema.Struct({ beforeAll: Schema.Array(Step), afterAll: Schema.Array(Step) });
const Case = Schema.Struct({
  name: Schema.String,
  sourcePath: Schema.String,
  attempts: Schema.Array(Schema.Struct({
    status: Schema.String,
    resultFile: Schema.optional(Schema.String),
    retryDecision: Schema.optional(Schema.Struct({ reason: Schema.String })),
  })),
});
// A case skipped before its first attempt (project setup failed) is the only one written without attempts.
const NotRunCase = Schema.Struct({
  name: Schema.String,
  sourcePath: Schema.String,
  status: Schema.Literal('not-run'),
  notRunReason: Schema.optional(Schema.String),
});
const Summary = Schema.Struct({
  schemaVersion: Schema.Literal(3),
  runId: Schema.String,
  status: Schema.Literals(['success', 'failed']),
  startedAt: Schema.String,
  endedAt: Schema.String,
  durationMs: Schema.Number,
  report: Schema.optional(Schema.String),
  factsRoot: Schema.optional(Schema.String),
  metrics: Schema.optional(Schema.Struct({ models: Schema.optional(Schema.Array(Schema.Struct({ modelName: Schema.String }))) })),
  projects: Schema.Array(Schema.Struct({
    documents: Schema.Array(Schema.Struct({ sourcePath: Schema.String, resultFile: Schema.optional(Schema.String) })),
    cases: Schema.Array(Schema.Union([Case, NotRunCase])),
    lifecycle: Schema.optional(Schema.Struct({ setupError: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })) })),
    collectionErrors: Schema.optional(Schema.Array(Schema.Struct({
      sourcePath: Schema.String,
      error: Schema.Struct({ message: Schema.optional(Schema.String) }),
    }))),
  })),
});

/** A path a Midscene summary may name, in any folder of cases/. */
export const isCasePath = (path: string) => askPaths([path])[0].relative;

const FILE_FLAW = { Outside: 'outside root', Missing: 'missing', Symlink: 'symlink', NotFile: 'not a file' };
// The real path of a regular file under root, reached without any symlink; throws the reason otherwise.
function safeFile(root: string, file: string): string {
  const rel = relative(resolve(root), resolve(file));
  let stat;
  let real: string | undefined;
  try {
    stat = lstatSync(file);
    real = realpathSync(file);
  } catch {
    // Without a stat the file is missing; without a real path it is a broken link.
  }
  const flaw = askFile({
    relative: rel, is_there: !!stat, is_link: !!stat?.isSymbolicLink(), is_real: real !== undefined && real === join(realpathSync(root), rel), is_file: !!stat?.isFile(),
  });
  if (flaw || real === undefined) throw new Error(FILE_FLAW[flaw ?? 'Missing']);
  return real;
}

const readJson = <S extends Schema.ConstraintDecoder<unknown>>(root: string, file: string, schema: S): S['Type'] =>
  Schema.decodeUnknownSync(schema)(JSON.parse(readFileSync(safeFile(root, file), 'utf8')));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((at, key) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value);

/** Only how a summary starts matters, and one a model wrote may be long. */
const SUMMARY_START = 1024;
/** Every pack names its Nodes `<pack>.<suffix>`, with any prefix defineNode takes; the rules know the ones they read as `app.<suffix>`. */
export const canonicalNode = (node: string): string =>
  node.replace(/^[A-Za-z0-9_.-]+\.(browser|dbRowExists|dbRowAbsent|dbFieldEmpty|flowStep|flowOpen)$/, 'app.$1');
type RawStep = { node?: unknown; status?: unknown; output?: unknown };
/** A node or a status that is no text is the empty one, which no rule knows. */
const stepFacts = ({ node, status, output }: RawStep): StepFacts => {
  const flag = field(output, 'data', 'skipped');
  const summary = field(output, 'summary');
  return {
    node: typeof node === 'string' ? canonicalNode(node) : '', status: typeof status === 'string' ? status : '',
    flag: flag === undefined ? 'Absent' : flag === true ? 'Yes' : 'Other', summary: typeof summary === 'string' ? summary.slice(0, SUMMARY_START) : undefined,
  };
};
/** A database check that MSQA_VERIFY_DB=false turned off: it succeeded without checking anything. */
export const skippedDb = (step: RawStep): boolean => askStepStatuses([stepFacts(step)])[0] === 'Skipped';

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

function epoch(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : undefined;
}

function iso(text: string): string {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`bad date ${redact(text)}`);
  return date.toISOString();
}

export function readResult(summaryPath: string, root: string): Run {
  let summary: typeof Summary.Type;
  try {
    summary = readJson(root, summaryPath, Summary);
  } catch (error) {
    rethrowRattle(error);
    throw new Error(`summary.json ${message(error)}`);
  }
  const base = resolve(dirname(summaryPath), summary.factsRoot ?? '.');
  const warnings: string[] = [];
  const optional = <S extends Schema.ConstraintDecoder<unknown>>(what: string, file: string | undefined, schema: S): S['Type'] | undefined => {
    if (file === undefined) return undefined;
    try {
      return readJson(root, resolve(base, file), schema);
    } catch (error) {
      rethrowRattle(error);
      warnings.push(`${what} ${message(error)}`);
    }
  };

  const cases = summary.projects.flatMap((project) => project.cases).map((item) => ('attempts' in item ? item : { ...item, attempts: [] }));
  const documents = summary.projects.flatMap((project) => project.documents);
  const collectionErrors = summary.projects.flatMap((project) => project.collectionErrors ?? []);
  const paths = [...new Set([...cases, ...documents, ...collectionErrors].map((item) => item.sourcePath))];
  const flaw = askSummaryNames(summary.runId, paths);
  if (flaw?.tag === 'BadRunId') throw new Error(`bad run id ${redact(summary.runId)}`);
  if (flaw?.tag === 'BadPath') throw new Error(`bad case path ${redact(paths[flaw.at])}`);
  if (flaw) throw new Error('summary.json names no case file');
  const casePath = paths[0];
  if (paths.length > 1) warnings.push(`also ran ${paths.slice(1).join(', ')}`);

  // Steps of the last attempt per case, between the file's beforeAll and afterAll.
  const docs = documents.map((document) => optional(`${document.sourcePath}: document`, document.resultFile, DocumentFile));
  const lifecycle = (phase: 'beforeAll' | 'afterAll') => docs.flatMap((doc) => doc?.[phase] ?? []).map((step) => ['', step] as const);
  const raw: (readonly [string, Step])[] = [
    ...lifecycle('beforeAll'),
    ...cases.flatMap((item) => {
      const prefix = cases.length > 1 ? `${item.name}: ` : '';
      return (optional(`${item.name}: steps`, item.attempts.at(-1)?.resultFile, StepFile)?.steps ?? []).map((step) => [prefix, step] as const);
    }),
    ...lifecycle('afterAll'),
  ];
  const shown = askStepStatuses(raw.map(([, step]) => stepFacts(step)));
  const steps = raw.map(([prefix, step], i) => defined({
    name: redact(`${prefix}${step.phase === 'steps' ? '' : `${step.phase} `}${step.node}`),
    status: { Skipped: 'skipped', Passed: 'passed', AsWritten: step.status }[shown[i]],
    durationMs: step.durationMs,
    startedAt: epoch(step.startedAt),
    endedAt: epoch(step.endedAt),
    error: step.error?.message === undefined ? undefined : redact(step.error.message),
  }));

  const ends = cases.map((item) => {
    const last = item.attempts.at(-1);
    return { status: last?.status, reason: last?.retryDecision?.reason };
  });
  const { status, diagnostics } = askRunEnd(summary.status === 'success', ends);
  cases.forEach((item, i) => {
    if (diagnostics[i]) warnings.push(`${item.name}: ${ends[i].reason}`);
  });

  const models = [...new Set(summary.metrics?.models?.map((entry) => entry.modelName))];
  if (models.length > 1) warnings.push(`models ${models.join(', ')}`);
  const commits = raw.map(([, step]) => field(step.output, 'data', 'commit')).filter((value) => typeof value === 'string');
  const urls = raw
    .map(([, step]) => field(step.input, 'url'))
    .flatMap((value) => (typeof value === 'string' && URL.canParse(value) ? [new URL(value)] : []));
  const found = askRunEvidence(commits, urls.map((url) => url.protocol));
  const commit = found.commit === undefined ? undefined : commits[found.commit];
  const target = found.target === undefined ? undefined : urls[found.target].origin;

  let report: string | undefined;
  try {
    if (summary.report === undefined) throw new Error('missing');
    report = safeFile(root, resolve(dirname(summaryPath), summary.report));
  } catch (error) {
    rethrowRattle(error);
    warnings.push(`report ${message(error)}`);
  }

  // The first message of each kind; the rule says which kind stands for the run.
  const errors = {
    Step: steps.find((step) => step.error)?.error,
    Collection: collectionErrors.map((entry) => entry.error.message).find(Boolean),
    Setup: summary.projects.map((project) => project.lifecycle?.setupError?.message).find(Boolean),
    NotRun: cases.map((item) => ('notRunReason' in item ? item.notRunReason : undefined)).find((reason): reason is string => typeof reason === 'string' && reason !== ''),
  };
  const source = askFailureSource({ step: !!errors.Step, collection: !!errors.Collection, setup: !!errors.Setup, reason: !!errors.NotRun });
  const failure = source ? errors[source] : undefined;
  const startedAt = iso(summary.startedAt);
  return defined<Run>({
    id: summary.runId,
    midsceneId: summary.runId,
    casePath,
    title: redact(cases.map((item) => item.name).join('; ') || casePath),
    status,
    queuedAt: startedAt,
    startedAt,
    endedAt: iso(summary.endedAt),
    durationMs: summary.durationMs,
    model: models[0],
    target,
    commit,
    report,
    retries: cases.reduce((sum, item) => sum + Math.max(item.attempts.length - 1, 0), 0),
    error: failure === undefined ? undefined : redact(failure),
    steps,
    warnings: warnings.length ? warnings.map(redact) : undefined,
  });
}

export function scanResults(root: string): Run[] {
  const dir = join(root, 'test-results');
  if (!existsSync(dir)) return [];
  // Dirent.isDirectory() is false for symlinks. A run still in progress has no summary yet, so unreadable ones are skipped.
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => {
      try {
        return [readResult(join(dir, name, 'summary.json'), root)];
      } catch (error) {
        rethrowRattle(error);
        return [];
      }
    });
}

// Text safe to show and store: no ANSI or control/bidi chars, known secret shapes masked, cut when long.
export const redact = askRedact;

// Also used when rendering diagnostics stored before home paths were removed.
export const shortPaths = askShortPaths;

// Errors on the run detail page retain their full text, with the same secret masking.
export const redactFull = askRedactFull;
