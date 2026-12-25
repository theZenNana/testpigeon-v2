// Join a workflow step to its Midscene tasks by report source. A dump path is
// only a lookup key in the already verified records, never a path to open.
import { basename } from 'node:path';
import { redactFull, skippedDb } from './result.ts';
import type { Run } from './store.ts';

type Fields = Record<string, unknown>;
type BasicStep = NonNullable<Run['steps']>[number];
export type Shot = { file: string; capturedAt?: number };
// shots: every screenshot ref of the action in record order, repeats kept; files: the distinct names.
export type Action = BasicStep & { input?: string; parameters?: string; thought?: string; output?: string; files?: string[]; shots?: Shot[] };
export type Step = Action & { tasks?: Action[] };

const object = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const rows = (v: unknown): Fields[] => Array.isArray(v) ? v.map(object) : [];
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const epoch = (v: unknown) => number(typeof v === 'string' ? Date.parse(v) : v);

function display(value: unknown): string | undefined {
  if (value == null || value === '') return;
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value, (key, v) => {
      if (/^(?:screenshot|uiContext|recorder|base64|reasoning_content)$/i.test(key)) return;
      if (/token|password|passwd|secret|api[-_]?key|authorization|cookie|session/i.test(key)) return '[redacted]';
      return v;
    }, 2);
    if (text !== '{}' && text !== '[]') return redactFull(text);
  } catch { /* malformed or deeply nested payload */ }
}

function action(raw: Fields, name: string): Action {
  const timing = object(raw.timing);
  const startedAt = epoch(raw.startedAt ?? timing.start);
  const endedAt = epoch(raw.endedAt ?? timing.end);
  const durationMs = number(raw.durationMs ?? timing.cost ?? timing.duration) ??
    (startedAt !== undefined && endedAt !== undefined ? endedAt - startedAt : undefined);
  const messages = [display(raw.errorMessage), display(object(raw.error).message ?? raw.error), display(object(raw.error).stack)];
  const error = [...new Set(messages.filter(Boolean))].join('\n') || undefined;
  const input = raw.param ?? raw.input ?? raw.prompt ?? raw.url;
  const { prompt, userInstruction, url, dataDemand, ...rest } = object(input);
  const instruction = display(prompt ?? userInstruction ?? url ?? dataDemand);
  const { thought, ...result } = object(raw.output);
  const status = display(raw.status) ?? (error ? 'failed' : 'unknown');
  const shots: Shot[] = [];
  for (const item of [object(raw.uiContext), ...rows(raw.recorder)]) {
    const ref = object(item.screenshot);
    if (ref.storage === 'file' && typeof ref.path === 'string' && ref.path.startsWith('./screenshots/')) {
      const capturedAt = number(ref.capturedAt);
      shots.push({ file: ref.path.slice('./screenshots/'.length), ...(capturedAt === undefined ? {} : { capturedAt }) });
    }
  }
  return {
    name, startedAt, endedAt, durationMs, error, files: [...new Set(shots.map(shot => shot.file))], shots,
    status: ['success', 'finished'].includes(status) ? 'passed' : status,
    input: instruction ?? display(input),
    parameters: instruction ? display(rest) : undefined,
    thought: display(raw.thought ?? thought), output: display(thought == null ? raw.output : result),
  };
}

function readSteps(read: (file: unknown) => unknown) {
  const projects = rows(object(read('summary.json')).projects);
  const docs = projects.flatMap(p => rows(p.documents)).map(doc => object(read(doc.resultFile)));
  const cases = projects.flatMap(p => [...rows(p.cases), ...rows(p.files).flatMap(f => rows(f.cases))]);
  return [
    ...docs.flatMap(doc => rows(doc.beforeAll)),
    ...cases.flatMap(c => rows(c.steps ?? object(read(rows(c.attempts).at(-1)?.resultFile)).steps)),
    ...docs.flatMap(doc => rows(doc.afterAll)),
  ];
}

function tasks(record: unknown) {
  return rows(object(record).executions).flatMap(exec => rows(exec.tasks).map(task => {
    const title = [display(exec.name), display(task.subType ?? task.type)].filter(Boolean).join(' · ');
    return action(task, title || 'Acțiune');
  }));
}

export function timeline(run: Run, read: (file: unknown) => unknown, records: Map<string, unknown>): Step[] {
  const raw = readSteps(read);
  const stored = run.steps ?? [];
  const steps: Step[] = stored.map(step => ({ ...step, tasks: [] }));
  const linked = new Set<string>();
  for (const [i, source] of raw.entries()) {
    const phase = source.phase && source.phase !== 'steps' ? display(source.phase) + ' ' : '';
    const detail = action(source, phase + (display(source.node ?? source.name ?? source.action) || 'Pas'));
    if (skippedDb(source)) detail.status = 'skipped';
    const saved = raw.length === stored.length ? stored[i] :
      stored.find(s => s.startedAt !== undefined && s.startedAt === detail.startedAt);
    const actions: Action[] = [];
    const step: Step = { ...detail, tasks: actions };
    if (saved) {
      step.name = saved.name;
      step.error ??= saved.error;
      step.durationMs ??= saved.durationMs;
      step.startedAt ??= saved.startedAt;
      step.endedAt ??= saved.endedAt;
      if (step.status === 'unknown' || (saved.status === 'skipped' && step.status === 'passed')) step.status = saved.status;
      steps[stored.indexOf(saved)] = step;
    } else steps.push(step);
    for (const ref of rows(object(source.report).sources)) {
      if (typeof ref.dumpPath !== 'string') continue;
      const key = basename(ref.dumpPath);
      linked.add(key);
      for (const task of tasks(records.get(key))) actions.push(task);
    }
  }
  // Old summaries may lack report sources. Keep unmatched tasks visible.
  const unlinked = [...records].filter(([key]) => !linked.has(key)).flatMap(([, record]) => tasks(record))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  for (const task of unlinked) {
    const step = steps.find(s => s.tasks && s.startedAt !== undefined && task.startedAt !== undefined &&
      task.startedAt >= s.startedAt && task.startedAt <= (s.endedAt ?? s.startedAt + (s.durationMs ?? 0)));
    if (step) step.tasks!.push(task);
    else steps.push(task);
  }
  return steps;
}
