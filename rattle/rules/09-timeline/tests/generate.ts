// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit 4da28f8. The vectors are the
// reference and never follow the new code. To repeat it, extract that commit, link node_modules, copy the installed binary,
// then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/09-timeline/tests/generate.ts <extracted dir> > vectors.jsonl
// Most of these rules are private to their file, so each question is played through a public function on a run laid out in a
// temporary directory, and the answer is read from what that function gives back. No rule is copied here.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as Haiku from '../../../../nodes/haiku.ts';
import type * as Reviews from '../../../../console/review-evidence.ts';
import type * as Screens from '../../../../console/screenshots.ts';
import type * as Steps from '../../../../console/steps.ts';
import type { Run } from '../../../../console/store.ts';

const old = process.argv[2];
const { openScreenshot, runArtifacts } = await import(join(old, 'console/screenshots.ts')) as typeof Screens;
const { timeline } = await import(join(old, 'console/steps.ts')) as typeof Steps;
const { cleanEvidence, evidence } = await import(join(old, 'console/review-evidence.ts')) as typeof Reviews;
const { executionRecord } = await import(join(old, 'nodes/haiku.ts')) as typeof Haiku;

// A fixed seed: the same commit gives the same file.
let seed = 20261225;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
const chance = (p: number) => random() < p;
const several = <T>(most: number, make: (at: number) => T, least = 0): T[] => Array.from({ length: least + Math.floor(random() * (most - least + 1)) }, (_, at) => make(at));

// ---- The form of a vector: a 64-bit integer is {"$n": "5"} and a string of bytes is {"$b": "text"}
const n = (value: number) => ({ $n: BigInt(value).toString() });
const time = (value: number | undefined) => value === undefined ? null : n(value);
const b = (text: string) => ({ $b: text });
const text = (value: string | undefined) => value === undefined ? null : b(value);
const written = new Set<string>();
function write(rule: string, input: unknown, expected: unknown) {
  const question = JSON.stringify([rule, input]);
  if (written.has(question)) return;
  written.add(question);
  console.log(JSON.stringify({ rule, input, expected }));
}

// ---- A run on disk
type Placed = { path: string; text?: string; size?: number; modified?: number; closed?: boolean };
const RUN: Run = { id: 'run', midsceneId: 'played', casePath: 'cases/a.yaml', title: 'a', status: 'failed', queuedAt: '2026-12-16T10:00:00.000Z' };
function inRun<T>(files: Placed[], work: (roots: string[]) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'timeline-vectors-'));
  const dir = join(root, 'runs/run/test-results/played');
  try {
    mkdirSync(join(dir, 'records/screenshots'), { recursive: true });
    for (const { path, text = '', size, modified, closed } of files) {
      const file = join(dir, path);
      assert(file.startsWith(root + '/'));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      // The rest is a hole: a large file takes no space.
      if (size !== undefined) truncateSync(file, size);
      if (modified !== undefined) utimesSync(file, modified / 1000, modified / 1000);
      if (closed) chmodSync(file, 0);
    }
    return work([join(root, 'runs'), join(root, 'project/report')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const summary = (steps: object[]) => ({ path: 'summary.json', text: JSON.stringify({ projects: [{ cases: [{ steps }] }] }) });
const shot = (path: string, capturedAt?: number) => ({ screenshot: { storage: 'file', path, capturedAt } });
const image = (at: number, ext = 'png') => `${at.toString(16).padStart(2, '0').repeat(32)}.${ext}`;
const here = (file: string) => './screenshots/' + file;

// ---- file_names
const KINDS: Record<string, string> = { 'image/jpeg': 'Jpeg', 'image/png': 'Png', 'image/webp': 'Webp' };
const kinds = (names: string[]) => write('file_names', names.map(b), names.map((name) => {
  const opened = (files: Placed[]) => inRun(files, (roots) => {
    const found = openScreenshot(roots, RUN, name);
    return found ? KINDS[found.contentType] : null;
  });
  try {
    return opened([{ path: join('records/screenshots', name) }]);
  } catch {
    // The system cannot hold a file with this name.
    return opened([]);
  }
}));
const HEX = image(0xa7).slice(0, 64);
const NAMES = [
  ...['jpg', 'jpeg', 'png', 'webp', 'gif', 'jpe', 'jpeeg', 'PNG', 'Jpg', 'web', 'webpp', 'png.png', 'png\n', 'png ', 'png/', 'png/..', 'svg', ''].map((ext) => `${HEX}.${ext}`),
  HEX, HEX + 'png', HEX.toUpperCase() + '.png', HEX.slice(1) + '.png', HEX + 'a.png', 'g' + HEX.slice(1) + '.png', ' ' + HEX + '.png', '\n' + HEX + '.png',
  '../' + HEX + '.png', '../../' + HEX + '.png', 'a/' + HEX + '.png', './' + HEX + '.png', '/' + HEX + '.png', '/etc/passwd', '..', '.', '', '.png', '/', '../' + HEX.slice(3) + '.png',
  'a/' + HEX.slice(2) + '.png', HEX.slice(0, 63) + '/.png', '..\\' + HEX + '.png', '%2e%2e%2f' + HEX.slice(9) + '.png', HEX + '.png\0', HEX.slice(1) + '\0.png', 'é' + HEX.slice(1) + '.png',
  'é' + HEX.slice(2) + '.png', '`' + HEX.slice(1) + '.png', '/' + HEX.slice(1) + '.png', ':' + HEX.slice(1) + '.png', '0'.repeat(64) + '.webp', '9f'.repeat(32) + '.jpeg',
];
for (const name of NAMES) kinds([name]);
kinds([]);
kinds(NAMES);
for (let i = 0; i < 4; i++) kinds(several(6, () => pick(NAMES), 2));

// ---- record_path
const PATHS = [
  'a.json', 'records/a.json', 'attempts/1/a-b_c.json', '.json', 'a/.json', './a.json', 'a//b.json', 'a/./b.json', 'a.b/c.json', '0.json', 'A/Z_9.json', '-.json', '_.json', 'a.json.json',
  '..a/b.json', 'a../b.json', 'a/..b.json', '.../b.json', 'a/b..json', '..json', 'a/...json',
  '../a.json', '../../a.json', 'a/../b.json', 'a/b/../../c.json', 'a/..', '..', '..//a.json', './../a.json', '/a.json', '//a.json', '/etc/a.json', '/',
  '', 'a', 'json', 'ajson', 'a.jso', 'a.JSON', 'a.json/', 'a.json ', ' a.json', 'a.json\n', 'a\n.json', 'a b.json', 'a\\b.json', 'é.json', 'a%2fb.json', 'a:b.json', 'a@b.json', 'a`b.json', 'a[b.json', 'a{b.json',
  'a,b.json', 'a+b.json', '~/a.json', 'a.json\0', 'a\0.json', 'a.json?x',
];
for (const path of PATHS) {
  const asks = { path: 'summary.json', text: JSON.stringify({ projects: [{ documents: [{ resultFile: path }] }] }) };
  const isRead = (files: Placed[]) => inRun(files, (roots) => runArtifacts(roots, RUN).steps.length === 1);
  let found;
  try {
    // The file is there for every path that the system can hold, also above the run.
    found = isRead([asks, { path, text: JSON.stringify({ beforeAll: [{ node: 'one' }] }) }]);
  } catch {
    found = isRead([asks]);
  }
  write('record_path', b(path), found);
}

// ---- budget
const LIMIT = 32 * 1024 * 1024;
const ONE_STEP = summary([{}]);
const LEAST = ONE_STEP.text.length;
function budget(used: number, size: number) {
  const isRead = inRun([
    // The records are read before the summary, and count even when they are no JSON.
    ...(used > 0 ? [{ path: 'records/a.json', size: used }] : []),
    { ...ONE_STEP, ...(size > LIMIT ? { size } : { text: ONE_STEP.text.padEnd(size) }) },
  ], (roots) => runArtifacts(roots, RUN).steps.length === 1);
  write('budget', { used: n(used), size: n(size) }, isRead ? n(used + size) : null);
}
for (const used of [0, 1, LIMIT / 2, LIMIT - 1000, LIMIT - LEAST - 1, LIMIT - LEAST, LIMIT - LEAST + 1, LIMIT - 1, LIMIT]) {
  for (const size of [LEAST, LIMIT - used - 1, LIMIT - used, LIMIT - used + 1, LIMIT, LIMIT + 1]) if (size >= LEAST) budget(used, size);
}
for (const size of [2 ** 32, 2 ** 32 + LEAST, 2 ** 40]) for (const used of [0, LIMIT]) budget(used, size);

// ---- screenshots
type File = { name: string; modified?: number; closed?: boolean; size?: number; text?: string };
type Captured = { path: string; at: number };
const laid = (files: File[]): Placed[] => files.map(({ name, ...rest }) => ({ path: 'records/screenshots/' + name, ...rest }));
const record = (captures: Captured[]): Placed => ({ path: 'records/a.json', text: JSON.stringify({ taken: captures.map(({ path, at }) => shot(path, at)) }) });
const shots = (found: Steps.Shot[]) => found.map(({ file, capturedAt }) => ({ file: b(file), captured: time(capturedAt) }));
/** `unread`: the old rule never looks at the time of a file that a record names, so it is asked as unknown. */
function screenshots(files: File[], captures: Captured[], unread = false) {
  const found = inRun([...laid(files), record(captures)], (roots) => runArtifacts(roots, RUN).screenshots);
  const named = new Set(captures.map(({ path }) => path));
  write('screenshots', {
    files: files.map(({ name, modified }) => ({ name: b(name), modified: unread && named.has(here(name)) ? null : time(modified) })),
    captures: captures.map(({ path, at }) => ({ path: b(path), captured: n(at) })),
  }, shots(found));
}
const [A, B, C, D, E] = [image(0xa1), image(0xb2, 'jpg'), image(0xc3, 'webp'), image(0xd4, 'jpeg'), image(0x05)];
const FILES = [A, B, C, D, E];
const file = (name: string, modified = 5000): File => ({ name, modified });
screenshots([], []);
screenshots([], [{ path: here(A), at: 1 }]);
screenshots([file(B), file(A)], []);
screenshots([file(A, 9000), file(B, 1000)], []);
for (const at of [4999, 5000, 5001]) screenshots([file(A), file(B)], [{ path: here(B), at }]);
screenshots([file(A), file(B)], [{ path: here(B), at: 5001 }, { path: here(B), at: 4000 }]);
screenshots([file(A), file(B)], [{ path: B, at: 1 }, { path: '/screenshots/' + B, at: 1 }, { path: './screenshots/../' + B, at: 1 }, { path: here(B) + 'x', at: 1 }]);
screenshots([file(A), file('notes.txt'), file(A + '.tmp'), file(image(0xa1, 'gif'))], [{ path: here('notes.txt'), at: 1 }]);
for (let i = 0; i < 16; i++) {
  screenshots(
    [...FILES, 'a.png', 'readme.md'].filter(() => chance(0.7)).sort(() => random() - 0.5).map((name) => file(name, pick([1000, 2000, 3000, 4000]))),
    several(7, () => ({ path: pick([...FILES.map(here), './screenshots/a.png', 'screenshots/' + A]), at: pick([-1, 0, 999, 1000, 1001, 2000, 2500, 3000, 9000]) })),
    chance(0.5),
  );
}

// ---- frames
type Taken = { file: string; at?: number };
const step = (taken: Taken[], more = {}) => ({ node: 'one', status: 'success', ...more, recorder: taken.map(({ file, at }) => shot(here(file), at)) });
const linksOf = (steps: Steps.Step[]) => steps.flatMap(({ shots = [] }, step) => shots.map(({ file, capturedAt }) => ({ file: b(file), captured: time(capturedAt), step })));
function frames(files: File[], captures: Captured[], steps: Taken[][]) {
  const found = inRun([...laid(files), record(captures), summary(steps.map((taken) => step(taken)))], (roots) => runArtifacts(roots, RUN));
  write('frames', { screenshots: shots(found.screenshots), links: linksOf(found.steps) },
    found.frames.map(({ file, capturedAt, stepIndices }) => ({ file: b(file), captured: time(capturedAt), steps: stepIndices })));
}
const ALL = FILES.map((name) => file(name));
const at = (file: string, at?: number): Taken => ({ file, at });
frames([], [], []);
frames(ALL, [], []);
frames([], [], [[at(A, 1)]]);
frames(ALL.slice(0, 2), [], [[at(A, 1), at(B, 2), at(A, 3)]]); // The repeat is not next to the first one.
frames(ALL.slice(0, 2), [], [[at(A, 1)], [at(B, 2)], [at(A, 3)]]);
frames(ALL.slice(0, 1), [], [[at(A, 1), at(A, 2)]]);
frames(ALL.slice(0, 1), [], [[at(A, 1)], [at(A, 2)], [at(A, 3)]]);
frames(ALL.slice(0, 2), [], [[at(A, 1), at(A, 2), at(B, 3), at(B, 4), at(A, 5), at(A, 6)]]);
frames(ALL.slice(0, 3), [], [[at(A, 3), at(B, 2)], [at(C, 1), at(A, 2)]]);
frames(ALL.slice(0, 2), [], [[at(A), at(B)], [at(A)]]);
frames(ALL.slice(0, 1), [], [[at(A), at(A, 7)]]);
frames(ALL.slice(0, 1), [], [[at(A, 7), at(A)]]);
frames(ALL.slice(0, 3), [{ path: here(C), at: 2 }], [[at(A, 2), at(B, 2)]]); // A step comes before an image that no step names.
frames(ALL.slice(0, 3), [{ path: here(C), at: 1 }], [[at(A, 2), at(B)], [at(A, 1)]]);
for (let i = 0; i < 22; i++) {
  frames(
    ALL.filter(() => chance(0.8)), several(3, () => ({ path: here(pick(FILES)), at: pick([1, 2, 3, 4, 5]) })),
    several(4, () => several(4, () => at(pick(FILES.slice(0, 3 + i % 3)), pick([undefined, 1, 2, 3, 4, 5, 6])))),
  );
}

// ---- pick_images
const MOST = 2 * 1024 * 1024;
/** The reviewer gets an image and the steps of its frame, not its place. A run where two frames look the same is left out. */
function pick_images(files: File[], steps: object[]) {
  const contents = new Map(files.map(({ name, size = 0 }, i) => [name, Buffer.concat([Buffer.from([i + 1]), Buffer.alloc(MOST)]).subarray(0, size)]));
  const { found, images, prompt } = inRun([
    ...laid(files.map((it, i) => ({ ...it, text: it.size ? String.fromCharCode(i + 1) : '' }))), summary(steps),
  ], (roots) => ({ found: runArtifacts(roots, RUN), ...evidence(roots, RUN, true) }));
  const labels = /^Imagini atașate, în ordine cronologică: (.*)\.$/m.exec(prompt)?.[1].split('; ') ?? [];
  assert.equal(labels.length, images.length);
  const places = images.map((url, i) => {
    const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    const like = found.frames.flatMap(({ file, stepIndices }, place) =>
      contents.get(file)!.equals(bytes) && labels[i] === `${i + 1} = ${stepIndices.length ? `pasul ${stepIndices.map((it) => it + 1).join(', ')}` : 'fără pas'}` ? [place] : []);
    return like.length === 1 ? like[0] : undefined;
  });
  if (places.includes(undefined)) return;
  const sizes = new Map(files.map(({ name, size, closed }) => [name, closed ? undefined : size]));
  write('pick_images', {
    steps: found.steps.map(({ status, error }) => ({ status: b(status), has_error: Boolean(error) })),
    frames: found.frames.map(({ file, stepIndices }) => ({ file: b(file), steps: stepIndices, size: time(sizes.get(file)) })),
  }, places.map((place) => n(place!)));
}
const MANY = Array.from({ length: 8 }, (_, i) => image(0x10 + i));
const [F, G, H, I, J] = MANY;
const sized = (name: string, size = 10, closed = false): File => ({ name, modified: 5000, size, closed });
const usual = MANY.map((name) => sized(name));
const each = (names: string[], failed?: number, more: object = { status: 'failed' }) => names.map((name, i) => step([at(name, i + 1)], i === failed ? more : {}));
for (const count of [0, 1, 3, 4, 5, 6, 8]) pick_images(usual.slice(0, count), each(MANY.slice(0, count)));
for (const failed of [0, 3, 4, 5, 7]) pick_images(usual, each(MANY, failed));
pick_images(usual, each(MANY, 5, { errorMessage: 'stopped' }));
pick_images(usual, [...each(MANY), step([], { status: 'failed' })]); // The failed step has no image, so all count.
pick_images(usual, each(MANY).map((it, i) => i === 2 || i === 6 ? { ...it, status: 'failed' } : it));
pick_images(usual, each([F, G, F, H, F, I, F, J]));
pick_images(usual.slice(0, 2), each([F, G, F, G, F, G]));
pick_images(usual.slice(0, 3), each([F, G, H, F, G, H], 3));
for (const [size, closed] of [[0, false], [1, false], [MOST - 1, false], [MOST, false], [MOST + 1, false], [10, true]] as const) {
  pick_images(MANY.map((name, i) => i === 7 ? sized(name, size, closed) : sized(name)), each(MANY));
  pick_images(MANY.map((name, i) => i === 6 ? sized(name, size, closed) : sized(name)), each([...MANY.slice(0, 7), F, G]));
}
for (let i = 0; i < 18; i++) {
  const failed = pick([undefined, 0, 1, 2, 3, 4, 5, 6]);
  pick_images(
    MANY.slice(0, 7).map((name) => sized(name, pick([1, 10, 10, 10, 0, MOST + 1]), chance(0.1))),
    several(10, (it) => step(several(2, () => at(pick(MANY.slice(0, 7)), it * 2 + pick([0, 1, 3]))), it === failed ? pick([{ status: 'failed' }, { errorMessage: 'stopped' }]) : {}), 2),
  );
}

// ---- outcomes
type Raw = { status?: string; has_error?: boolean; is_skipped?: boolean; started?: number; ended?: number; duration?: number };
const STATES: Record<string, string> = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', unknown: 'Unknown' };
const run = (steps?: Run['steps']): Run => ({ ...RUN, steps });
const reader = (steps: object[]) => (file: unknown) => file === 'summary.json' ? { projects: [{ cases: [{ steps }] }] } : undefined;
function outcomes(details: Raw[]) {
  const steps = timeline(run(), reader(details.map(({ status, has_error, is_skipped, started, ended, duration }) => ({
    node: 'app.dbRowExists', status, startedAt: started, endedAt: ended, durationMs: duration,
    ...(has_error && { errorMessage: 'stopped' }), ...(is_skipped && { output: { data: { skipped: true } } }),
  }))), new Map());
  assert.equal(steps.length, details.length);
  write('outcomes', details.map(({ status, has_error = false, is_skipped = false, started, ended, duration }) => ({
    status: text(status), has_error, is_skipped, started: time(started), ended: time(ended), duration: time(duration),
  })), steps.map(({ status, durationMs }, i) => {
    if (!(status in STATES)) assert.equal(status, details[i].status);
    return { state: STATES[status] ?? 'AsWritten', duration: time(durationMs) };
  }));
}
const WORDS = [undefined, '', 'success', 'finished', 'passed', 'failed', 'skipped', 'unknown', 'running', 'Success', 'success ', 'successful', 'timedOut', 'fail'];
for (const status of WORDS) for (const has_error of [false, true]) outcomes([{ status, has_error }]);
outcomes([]);
outcomes([{ status: 'success', is_skipped: true }, { status: 'success', is_skipped: true, has_error: true }]);
outcomes([{ started: 5, ended: 9 }, { started: 9, ended: 5 }, { started: 5 }, { ended: 5 }, { started: 5, ended: 9, duration: 1 }, { duration: 0, started: 1, ended: 2 }, { started: 0, ended: 0 }, { duration: -3 }]);
const INSTANTS = [undefined, -5, 0, 1, 1766000000000, 1766000001234, 2 ** 52, -(2 ** 52)];
for (let i = 0; i < 8; i++) {
  outcomes(several(5, () => {
    const is_skipped = chance(0.15);
    return { status: is_skipped ? 'success' : pick(WORDS), has_error: chance(0.3), is_skipped, started: pick(INSTANTS), ended: pick(INSTANTS), duration: pick([undefined, undefined, 0, 7, -1]) };
  }, 1));
}

// ---- seats
const TOLD = { Passed: 'passed', Failed: 'failed', Skipped: 'skipped', Unknown: 'unknown', AsWritten: 'running' };
type Read = { started?: number; state: keyof typeof TOLD };
type Saved = { started?: number; status: string };
function seats(steps: Read[], saved: Saved[]) {
  // A later step may take the same place, so each one is looked at while the later ones have no start.
  const seen = (at: number, change = (status: string) => status) => {
    const found = timeline(
      run(saved.map(({ started, status }, i) => ({ name: 'saved ' + i, startedAt: started, status: change(status) }))),
      reader(steps.map(({ started, state }, i) => ({ node: 'read', status: TOLD[state], startedAt: i > at ? undefined : started, output: 'step ' + i }))), new Map(),
    );
    const place = found.findIndex(({ output }) => output === 'step ' + at);
    return { place, is_saved: found[place].name.startsWith('saved'), status: found[place].status };
  };
  write('seats', { steps: steps.map(({ started, state }) => ({ started: time(started), state })), saved: saved.map(({ started, status }) => ({ started: time(started), status: b(status) })) },
    steps.map(({ state }, at) => {
      const { place, is_saved, status } = seen(at);
      // The same word on both sides does not say whose it is, so another one is saved in its place.
      const isSame = is_saved && saved[place].status === TOLD[state];
      const takes_status = is_saved && (isSame ? seen(at, () => 'other').status === 'other' : status !== TOLD[state]);
      return { place: n(place), is_saved, takes_status };
    }));
}
const HOW = Object.keys(TOLD) as Read['state'][];
for (const state of HOW) for (const status of ['skipped', 'passed', 'failed', 'odd']) seats([{ state }], [{ status }]);
seats([], []);
seats([], [{ status: 'passed', started: 1 }]);
seats([{ state: 'Passed', started: 1 }], []);
seats([{ state: 'Passed', started: 2 }, { state: 'Passed', started: 1 }], [{ status: 'skipped', started: 1 }, { status: 'passed', started: 2 }]); // As many on both sides: by place.
seats([{ state: 'Unknown', started: 1 }], [{ status: 'passed', started: 1 }, { status: 'failed', started: 1 }]);
seats([{ state: 'Unknown', started: 1 }, { state: 'Failed', started: 1 }, { state: 'Passed' }], [{ status: 'passed', started: 1 }]);
seats([{ state: 'Passed' }], [{ status: 'passed' }, { status: 'passed', started: 0 }]);
for (let i = 0; i < 14; i++) {
  const start = () => pick([undefined, 0, 1, 2, 3, 4]);
  seats(several(5, () => ({ started: start(), state: pick(HOW) }), 1), several(5, () => ({ started: start(), status: pick(['skipped', 'passed', 'failed', 'odd']) }), 1));
}

// ---- place_tasks
type Window = { started?: number; ended?: number; duration?: number };
function place_tasks(steps: Window[], tasks: (number | undefined)[]) {
  const records = new Map([['a.json', { executions: [{ tasks: tasks.map((start, i) => ({ timing: { start }, output: 'task ' + i })) }] }]]);
  const task = ({ output }: Steps.Action) => Number(output!.slice('task '.length));
  // With no step at all, the tasks come out in the order in which they look for one.
  const order = timeline(run(), reader([]), records).map(task);
  const saved = steps.map(({ started, ended, duration }) => ({ name: 'saved', status: 'passed', startedAt: started, endedAt: ended, durationMs: duration }));
  const found = timeline(run(saved), reader([]), records);
  const hosts = found.slice(0, steps.length).map((it) => it.tasks!.map(task));
  // The same order holds in each step and for the tasks without one.
  for (const placed of [...hosts, found.slice(steps.length).map(task)]) assert.deepEqual(placed, order.filter((it) => placed.includes(it)));
  write('place_tasks', { steps: steps.map(({ started, ended, duration }) => ({ started: time(started), ended: time(ended), duration: time(duration) })), tasks: tasks.map(time) },
    order.map((it) => {
      const host = hosts.findIndex((placed) => placed.includes(it));
      return { task: n(it), step: host < 0 ? null : n(host) };
    }));
}
place_tasks([], []);
place_tasks([], [3, 1, 2]);
place_tasks([], [1, undefined, -1, 0, undefined]);
place_tasks([{ started: 10, ended: 20 }], [9, 10, 15, 20, 21, undefined]);
place_tasks([{ started: 10, duration: 5 }], [9, 10, 15, 16]);
place_tasks([{ started: 10 }], [9, 10, 11]);
place_tasks([{ started: 10, ended: 12, duration: 50 }], [12, 13]);
place_tasks([{ ended: 20, duration: 20 }, { started: 0, ended: 5 }], [3, 7]);
place_tasks([{ started: 0, ended: 10 }, { started: 5, ended: 15 }], [5, 10, 11]);
place_tasks([{ started: 10, ended: 5 }], [5, 7, 10]);
for (let i = 0; i < 14; i++) {
  const start = () => pick([undefined, 0, 5, 10, 15, 20, 25]);
  place_tasks(several(4, () => ({ started: start(), ended: start(), duration: pick([undefined, 0, 5, 10]) })), several(7, start, 1));
}

// ---- flow_input
function flow_input(asked: { verb: string; words: string[] }[]) {
  const steps = asked.map(({ verb, words }) => ({ node: 'one', status: 'success', param: { index: 0, raw: { [verb]: words.length === 1 ? words[0] : words } } }));
  const { played, prompt } = inRun([summary(steps)], (roots) => ({ played: runArtifacts(roots, RUN).steps, prompt: evidence(roots, RUN, false).prompt }));
  const shown = JSON.parse(prompt.split('\n<<<DOVEZI\n')[1].split('\nDOVEZI>>>')[0]).pasi as { intrare?: string }[];
  for (const [i, { verb, words }] of asked.entries()) {
    // The masks for secrets and links touched neither the question nor the answer.
    assert.deepEqual(JSON.parse(played[i].input!), steps[i].param);
    assert.equal(cleanEvidence(played[i].input!), played[i].input);
    write('flow_input', { verb: b(verb), words: words.map(b) }, text(shown[i].intrare));
  }
}
const VERBS = ['open', 'a', 'see-chat', 'a1-', 'x'.repeat(24), 'x'.repeat(25), '', 'Open', '1open', '-open', 'open_it', 'open it', 'open\n', 'é', 'openÉ'];
const CUBES = ['crm/deals', 'a/b', '-/-', '0/9', 'a-1/b-2', 'a', '/', 'a/', '/b', 'a/b/c', 'A/b', 'a/B', 'a_b/c', 'a b/c', 'a/b\n', ' a/b', 'a//b', '', 'é/b', 'a/b,c/d', 'a/b.c'];
flow_input(VERBS.map((verb) => ({ verb, words: ['crm/deals'] })));
flow_input(CUBES.map((cube) => ({ verb: 'open', words: [cube] })));
flow_input([{ verb: 'open', words: [] }, { verb: 'open', words: ['a/b', 'c/d'] }, { verb: 'open', words: ['c/d', 'x', 'a/b', 'a/b'] }, { verb: 'open', words: ['x', 'y'] }, { verb: 'Open', words: [] }]);
flow_input(Array.from({ length: 14 }, () => ({ verb: pick(VERBS.slice(0, 6)), words: several(5, () => pick(CUBES), 2) })));

// ---- execution_record
type Planned = { phase: string; node: string; action?: unknown };
type Observed = { name: string; status: string; durationMs?: number };
function execution_record(planned: Planned[], observed: Observed[], verify?: string) {
  if (verify === undefined) delete process.env.MSQA_VERIFY_DB;
  else process.env.MSQA_VERIFY_DB = verify;
  let expected: unknown;
  try {
    const plan = { steps: planned.map(({ phase, node, action }) => ({ phase, node, input: { action } })) } as Parameters<typeof executionRecord>[0];
    const told = JSON.parse(executionRecord(plan, observed as Parameters<typeof executionRecord>[1])).planned as { expectedName: string; action?: string }[];
    expected = { tag: 'Ready', value: told.map(({ expectedName, action }) => ({ expected: b(expectedName), shows_action: action !== undefined })) };
  } catch (error) {
    const said = (error as Error).message;
    const [, at, why, name] = /^checkExecution: step (\d+) (has no plain phase and node|is not the planned |did not pass|has no duration)([^]*)$/.exec(said) ?? [];
    if (at === undefined) {
      assert.match(said, /^checkExecution: \d+ observed steps for \d+ planned$/);
      expected = { tag: 'OtherCount' };
    } else {
      const step = n(Number(at) - 1);
      expected = why === 'is not the planned ' ? { tag: 'Renamed', value: { step, expected: b(name) } }
        : { tag: why === 'did not pass' ? 'NotPassed' : why === 'has no duration' ? 'NoDuration' : 'NotPlain', value: step };
    }
  }
  write('execution_record', {
    planned: planned.map(({ phase, node, action }) => ({ phase: b(phase), node: b(node), action: typeof action === 'string' ? b(action) : null })),
    observed: observed.map(({ name, status, durationMs }) => ({ name: b(name), status: b(status), duration: Number.isFinite(durationMs) ? durationMs : null })),
    verify_db: text(verify),
  }, expected);
}
const seen = (it: Planned, over: Partial<Observed> = {}): Observed => ({ name: it.phase === 'case' ? it.node : `${it.phase} ${it.node}`, status: 'passed', durationMs: 12, ...over });
const OPEN: Planned = { phase: 'case', node: 'app.open' };
const FIRST: Planned = { phase: 'beforeAll', node: 'app.signIn' };
const LAST: Planned = { phase: 'afterAll', node: 'app.open', action: 'close' };
execution_record([], []);
execution_record([], [seen(OPEN)]);
execution_record([OPEN], []);
execution_record([OPEN], [seen(OPEN), seen(OPEN)]);
execution_record([FIRST, OPEN, LAST], [FIRST, OPEN, LAST].map((it) => seen(it)));
for (const over of [{ name: 'app.close' }, { name: 'case app.open' }, { name: '' }, { status: 'failed' }, { status: 'skipped' }, { status: 'success' }, { status: '' }, { durationMs: undefined }, { durationMs: 0 }, { durationMs: 0.5 },
  { durationMs: -0.5 }, { durationMs: -1 }, { durationMs: NaN }, { durationMs: 1e300 }, { name: 'x', status: 'failed' }, { status: 'failed', durationMs: -1 }]) execution_record([FIRST, OPEN], [seen(FIRST), seen(OPEN, over)]);
execution_record([FIRST], [seen(FIRST, { name: 'app.signIn' })]);
for (const action of ['click', 'a.b-c_9', 'x'.repeat(40), 'x'.repeat(41), '', 'two words', 'é', 'a$b', 'click\n', 7]) execution_record([{ ...OPEN, action }], [seen(OPEN)]);
for (const node of ['', 'x'.repeat(80), 'x'.repeat(81), 'a b', 'a$b', 'a/b', 'é', 'a-b_c.D9', 'a\n', 'a`']) for (const it of [{ phase: 'case', node }, { phase: node, node: 'app.open' }]) execution_record([it], [seen(it)]);
for (const node of ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty', 'app.dbRow', 'app.dbRowExists2', 'app.open']) {
  for (const verify of ['false', 'true', undefined, 'False', '']) execution_record([{ phase: 'case', node }], [seen({ phase: 'case', node }, { status: 'skipped' })], verify);
}
const CHECK: Planned = { phase: 'beforeAll', node: 'app.dbRowExists' };
execution_record([CHECK], [seen(CHECK, { status: 'skipped', durationMs: undefined })], 'false');
