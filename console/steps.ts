// Join a workflow step to its Midscene tasks by report source. A dump path is
// only a lookup key in the already verified records, never a path to open.
import { basename } from 'node:path';
import type { StepState } from '../rattle/rules/09-timeline/timeline_wire/ts/codec.ts';
import { askOutcome, askSeats, askTaskPlaces, isTime } from './rattle-timeline.ts';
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
const number = (v: unknown) => isTime(v) ? v : undefined;
const epoch = (v: unknown) => number(typeof v === 'string' ? Date.parse(v) : v);

function display(value: unknown): string | undefined {
  if (value == null || value === '') return;
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, (key, v) => {
      if (/^(?:screenshot|uiContext|recorder|base64|reasoning_content)$/i.test(key)) return;
      if (/token|password|passwd|secret|api[-_]?key|authorization|cookie|session/i.test(key)) return '[redacted]';
      return v;
    }, 2);
  } catch {
    return; // Malformed or deeply nested payload.
  }
  // Outside the try: a text Rattle could not mask must fail the page, not vanish from it.
  if (text !== '{}' && text !== '[]') return redactFull(text);
}

const STATE = { Passed: 'passed', Failed: 'failed', Skipped: 'skipped', Unknown: 'unknown' };
function readAction(raw: Fields, name: string, isSkipped = false): { action: Action; state: StepState } {
  const timing = object(raw.timing);
  const startedAt = epoch(raw.startedAt ?? timing.start);
  const endedAt = epoch(raw.endedAt ?? timing.end);
  const messages = [display(raw.errorMessage), display(object(raw.error).message ?? raw.error), display(object(raw.error).stack)];
  const error = [...new Set(messages.filter(Boolean))].join('\n') || undefined;
  const input = raw.param ?? raw.input ?? raw.prompt ?? raw.url;
  const { prompt, userInstruction, url, dataDemand, ...rest } = object(input);
  const instruction = display(prompt ?? userInstruction ?? url ?? dataDemand);
  const { thought, ...result } = object(raw.output);
  const status = display(raw.status);
  const { state, durationMs } = askOutcome({
    status, hasError: error !== undefined, isSkipped, startedAt, endedAt, durationMs: number(raw.durationMs ?? timing.cost ?? timing.duration),
  });
  const shots: Shot[] = [];
  for (const item of [object(raw.uiContext), ...rows(raw.recorder)]) {
    const ref = object(item.screenshot);
    if (ref.storage === 'file' && typeof ref.path === 'string' && ref.path.startsWith('./screenshots/')) {
      const capturedAt = number(ref.capturedAt);
      shots.push({ file: ref.path.slice('./screenshots/'.length), ...(capturedAt === undefined ? {} : { capturedAt }) });
    }
  }
  return { state, action: {
    name, startedAt, endedAt, durationMs, error, files: [...new Set(shots.map(shot => shot.file))], shots,
    status: state === 'AsWritten' ? status ?? STATE.Unknown : STATE[state],
    input: instruction ?? display(input),
    parameters: instruction ? display(rest) : undefined,
    thought: display(raw.thought ?? thought), output: display(thought == null ? raw.output : result),
  } };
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
    return readAction(task, title || 'Acțiune').action;
  }));
}

export function timeline(run: Run, read: (file: unknown) => unknown, records: Map<string, unknown>): Step[] {
  const raw = readSteps(read);
  const stored = run.steps ?? [];
  const steps: Step[] = stored.map(step => ({ ...step, tasks: [] }));
  const linked = new Set<string>();
  const details = raw.map(source => {
    const phase = source.phase && source.phase !== 'steps' ? display(source.phase) + ' ' : '';
    return readAction(source, phase + (display(source.node ?? source.name ?? source.action) || 'Pas'), skippedDb(source));
  });
  const seats = askSeats(details.map(({ action, state }) => ({ startedAt: action.startedAt, state })), stored);
  for (const [i, source] of raw.entries()) {
    const { place, isSaved, takesStatus } = seats[i];
    const actions: Action[] = [];
    const step: Step = { ...details[i].action, tasks: actions };
    if (isSaved) {
      const saved = stored[place];
      step.name = saved.name;
      step.error ??= saved.error;
      step.durationMs ??= saved.durationMs;
      step.startedAt ??= saved.startedAt;
      step.endedAt ??= saved.endedAt;
      if (takesStatus) step.status = saved.status;
    }
    steps[place] = step;
    for (const ref of rows(object(source.report).sources)) {
      if (typeof ref.dumpPath !== 'string') continue;
      const key = basename(ref.dumpPath);
      linked.add(key);
      for (const task of tasks(records.get(key))) actions.push(task);
    }
  }
  // Old summaries may lack report sources. Keep unmatched tasks visible.
  const unlinked = [...records].filter(([key]) => !linked.has(key)).flatMap(([, record]) => tasks(record));
  for (const { task, step } of askTaskPlaces(steps, unlinked)) {
    if (step === undefined) steps.push(unlinked[task]);
    else steps[step].tasks!.push(unlinked[task]);
  }
  return steps;
}
