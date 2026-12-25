// Midscene summary.json v3 on disk, read into the console's Run. Read-only: every file must sit under root
// (MIDSCENE_RUN_DIR) and be reached without a symlink. No HTML, no raw output; text goes through redact.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as Schema from 'effect/Schema';
import { askPaths } from './rattle.ts';
import type { Run, Status } from './store.ts';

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
const RUN_ID = /^[\w-]+$/;
// Retry reasons that are plain test outcomes; any other one is a diagnostic worth showing.
const OUTCOMES = ['passed', 'attempt-failed', 'budget-exhausted'];

// The real path of a regular file under root, reached without any symlink; throws the reason otherwise.
function safeFile(root: string, file: string): string {
  const rel = relative(resolve(root), resolve(file));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('outside root');
  const real = join(realpathSync(root), rel);
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    throw new Error('missing');
  }
  if (stat.isSymbolicLink() || realpathSync(file) !== real) throw new Error('symlink');
  if (!stat.isFile()) throw new Error('not a file');
  return real;
}

const readJson = <S extends Schema.ConstraintDecoder<unknown>>(root: string, file: string, schema: S): S['Type'] =>
  Schema.decodeUnknownSync(schema)(JSON.parse(readFileSync(safeFile(root, file), 'utf8')));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((at, key) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value);

// With MSQA_VERIFY_DB=false these nodes succeed with data.skipped true; shown as skipped. Runs from before the flag
// only have a summary starting with SKIPPED DB, read as skipped only when data.skipped is absent.
const DB_NODES = new Set(['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty', 'app.flowStep']);
export const skippedDb = (step: { node?: unknown; status?: unknown; output?: unknown }): boolean => {
  if (step.status !== 'success' || !DB_NODES.has(step.node as string)) return false;
  const flag = field(step.output, 'data', 'skipped');
  if (flag !== undefined) return flag === true;
  const summary = field(step.output, 'summary');
  return typeof summary === 'string' && summary.startsWith('SKIPPED DB');
};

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
    throw new Error(`summary.json ${message(error)}`);
  }
  if (!RUN_ID.test(summary.runId)) throw new Error(`bad run id ${redact(summary.runId)}`);
  const base = resolve(dirname(summaryPath), summary.factsRoot ?? '.');
  const warnings: string[] = [];
  const optional = <S extends Schema.ConstraintDecoder<unknown>>(what: string, file: string | undefined, schema: S): S['Type'] | undefined => {
    if (file === undefined) return undefined;
    try {
      return readJson(root, resolve(base, file), schema);
    } catch (error) {
      warnings.push(`${what} ${message(error)}`);
    }
  };

  const cases = summary.projects.flatMap((project) => project.cases).map((item) => ('attempts' in item ? item : { ...item, attempts: [] }));
  const documents = summary.projects.flatMap((project) => project.documents);
  const collectionErrors = summary.projects.flatMap((project) => project.collectionErrors ?? []);
  const paths = [...new Set([...cases, ...documents, ...collectionErrors].map((item) => item.sourcePath))];
  for (const path of paths) if (!isCasePath(path)) throw new Error(`bad case path ${redact(path)}`);
  const casePath = paths[0];
  if (casePath === undefined) throw new Error('summary.json names no case file');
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
  const steps = raw.map(([prefix, step]) => defined({
    name: redact(`${prefix}${step.phase === 'steps' ? '' : `${step.phase} `}${step.node}`),
    status: skippedDb(step) ? 'skipped' : step.status === 'success' ? 'passed' : step.status,
    durationMs: step.durationMs,
    startedAt: epoch(step.startedAt),
    endedAt: epoch(step.endedAt),
    error: step.error?.message === undefined ? undefined : redact(step.error.message),
  }));

  const reasons = cases.map((item) => item.attempts.at(-1)?.retryDecision?.reason);
  cases.forEach((item, i) => {
    const reason = reasons[i];
    if (reason !== undefined && !OUTCOMES.includes(reason)) warnings.push(`${item.name}: ${reason}`);
  });
  const status: Status = summary.status === 'success'
    ? 'passed'
    : reasons.includes('interrupted')
      ? 'interrupted'
      : reasons.some((reason) => reason === 'infrastructure-error' || reason === 'fatal-error') ||
          !cases.some((item) => item.attempts.at(-1)?.status === 'failed')
        ? 'error'
        : 'failed';

  const models = [...new Set(summary.metrics?.models?.map((entry) => entry.modelName))];
  if (models.length > 1) warnings.push(`models ${models.join(', ')}`);
  const commit = raw
    .map(([, step]) => field(step.output, 'data', 'commit'))
    .find((value): value is string => typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value));
  const target = raw
    .map(([, step]) => field(step.input, 'url'))
    .flatMap((value) => (typeof value === 'string' && URL.canParse(value) ? [new URL(value)] : []))
    .find((url) => url.protocol === 'https:' || url.protocol === 'http:')?.origin;

  let report: string | undefined;
  try {
    if (summary.report === undefined) throw new Error('missing');
    report = safeFile(root, resolve(dirname(summaryPath), summary.report));
  } catch (error) {
    warnings.push(`report ${message(error)}`);
  }

  const failure = steps.find((step) => step.error)?.error ??
    collectionErrors.map((entry) => entry.error.message).find(Boolean) ??
    summary.projects.map((project) => project.lifecycle?.setupError?.message).find(Boolean) ??
    cases.map((item) => ('notRunReason' in item ? item.notRunReason : undefined)).find((reason): reason is string => typeof reason === 'string' && reason !== '');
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
      } catch {
        return [];
      }
    });
}

const LIMIT = 2000;
const SECRETS: [RegExp, string][] = [
  // Playwright's browser log echoes every launch arg (proxy, profile dir); the FATAL lines after it stay.
  [/^(<launching>) .*$/gm, '$1 [redacted]'],
  [/\b(authorization|cookie|set-cookie)(\s*[=:]\s*)[^\n]+/gi, '$1$2[redacted]'],
  [/\b(Bearer)\s+[\w.~+/=-]+/gi, '$1 [redacted]'],
  [/\b([a-z][\w+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[redacted]@'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]'],
  [/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr])[-_][\w-]{10,}/g, '[redacted]'],
  [/(?<![a-z\d])((?:access_|refresh_|id_)?token|api[-_]?key|secret|password|passwd|session)(["']?\s*[=:]\s*["']?)[^\s&#"',;]+/gi, '$1$2[redacted]'],
];

// Text safe to show and store: no ANSI or control/bidi chars, known secret shapes masked, at most LIMIT chars.
export function redact(text: string): string {
  const out = redactFull(text);
  return out.length > LIMIT ? `${out.slice(0, LIMIT)}…` : out;
}

// Also used when rendering diagnostics stored before home paths were removed.
export const shortPaths = (text: string) => text.replace(
  /(?<![\w./-])(?:file:\/\/)?\/home\/[^/\s"'():,]+(\/[^\s"'():,]*)?/g,
  (_, path = '') => basename(path) || '~',
);

// Errors on the run detail page retain their full text, with the same secret masking.
export function redactFull(text: string): string {
  let out = text
    // oxlint-disable-next-line no-control-regex -- Strip terminal escape sequences from diagnostics.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // oxlint-disable-next-line no-control-regex -- Remove control bytes while keeping tabs and newlines.
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]/g, '');
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  return shortPaths(out);
}
