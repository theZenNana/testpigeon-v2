// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit 4da28f8. The vectors are the
// reference and never follow the new code. To repeat it, extract that commit, link node_modules, copy the installed binary,
// then run this in a directory of its own, outside the sandbox of an agent:
//   MSQA_OFFLINE=1 node rattle/rules/10-record/tests/generate.ts <extracted dir> > vectors.jsonl
// The old rules mostly answer with sentences, HTML and side effects. PROBES below adds to the extracted sources, in memory
// only, exports and notes of values they already computed. No probe changes a decision.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Loose = Record<string, any>;

const old = resolve(process.argv[2]);
const notes: Loose = {};
(globalThis as Loose).notes = notes;

// ---- What the probes note. Each anchor stands exactly once in its file.
const PROBES: Record<string, { at?: [anchor: string, text: string][]; end?: string }> = {
  'console/record-session.ts': {
    at: [
      ['    let shot;\n', '    globalThis.notes.before = { was, error, onPairing };\n    let shot;\n'],
      ['    const onPairing = ', '    const was = onPair();\n    const onPairing = '],
      ["    const status = error === undefined ? 'passed' : 'failed';\n", "    const status = error === undefined ? 'passed' : 'failed';\n    globalThis.notes.after = { status, error, shot: !!shot, clean: url === `${new URL(url).origin}/pair`, paired: !!paired };\n"],
      ['    await execute(recorded.length + 1, node, wrong', '    globalThis.notes.wrong = wrong;\n    await execute(recorded.length + 1, node, wrong'],
      ['  for (const { node, original } of finalSteps) {\n', '  for (const { node, original } of finalSteps) {\n    globalThis.notes.place = recorded.findIndex((line) => line.original === original);\n'],
    ],
    end: 'export { EMAIL };',
  },
  'scripts/record.ts': {
    at: [['  let runId: string | undefined;\n', '  let runId: string | undefined;\n  globalThis.notes.launched(process.env.WAYLAND_DISPLAY);\n']],
    end: 'export { main };',
  },
  'nodes/loading.ts': {
    at: [
      ["  if (parts[0] === 'pair') return null;\n", "  globalThis.notes.parts = parts;\n  if (parts[0] === 'pair') return null;\n"],
      ['    timer = setTimeout(tick, intervalMs).unref();\n', '    globalThis.notes.ticked?.(load);\n    timer = setTimeout(tick, intervalMs).unref();\n'],
    ],
    end: 'export { pathOf };',
  },
  'nodes/load-policy.ts': { end: 'export { policies, timeLists };' },
  'console/automation-api.ts': {
    at: [['scenarioStates(staged, state.store.list()).filter', 'globalThis.notes.states(staged).filter']],
    end: 'export { saved, stages };',
  },
  'console/views.ts': {
    at: [
      ['executionModel(path, view.models, view.defaultModel, view.caseModels?.get(path)) : stagedModel(view, entry);', "globalThis.notes.model('Saved') : globalThis.notes.model('Stage');"],
    ],
    end: 'export { ACTIONS, BROWSER, DB_NODES, caseModel, describe, nodeOf, rerunActions, reviewable, reviewModels, setupFailed, shared, words };',
  },
};
/** The one piece of a source between two anchors. */
const cut = (text: string, from: string, to: string) => {
  assert.equal(text.split(from).length, 2, from);
  const rest = text.split(from)[1];
  return rest.slice(0, rest.indexOf(to));
};
registerHooks({
  load(url, context, next) {
    const file = Object.keys(PROBES).find((it) => url === pathToFileURL(join(old, it)).href);
    const loaded = next(url, context);
    if (!file) return loaded;
    let source = String(loaded.source);
    // Two decisions live inside other functions: their own text becomes a function here.
    const inner = file === 'scripts/record.ts'
      ? `\nexport const filmed = (run: any, evidence: number, lookPending: boolean) => ${cut(source, "        if (run.steps?.[0]?.status === 'passed'", ') {').replace(/^/, "run.steps?.[0]?.status === 'passed'")};`
      : file === 'console/views.ts'
        ? `\nexport const autoOffWith = (card: any) => { const view = undefined;\n  const autoOff = ${cut(source, '  const autoOff = ', '\n  };')}\n  };\n  return autoOff; };`
        : '';
    for (const [anchor, text] of PROBES[file].at ?? []) {
      assert.equal(source.split(anchor).length, 2, `${file}: ${anchor}`);
      source = source.replace(anchor, () => text);
    }
    return { ...loaded, source: `${source}\n${PROBES[file].end ?? ''}${inner}\n` };
  },
});

const load = (file: string): Promise<Loose> => import(pathToFileURL(join(old, file)).href);
const session = await load('console/record-session.ts');
const record = await load('scripts/record.ts');
const loading = await load('nodes/loading.ts');
const policy = await load('nodes/load-policy.ts');
const automation = await load('console/automation-api.ts');
const views = await load('console/views.ts');
const { BROWSER_GROUPS, isArchived, ARCHIVE } = await load('console/categories.ts');
const { modelLabel } = await load('console/models.ts');
const { MidsceneError } = await load('console/mcp-client.ts');
const { z } = await import(pathToFileURL(join(old, 'node_modules/@midscene/test/dist/es/index.mjs')).href).catch(() => load('node_modules/zod/index.js'));
const Effect = await import(pathToFileURL(join(old, 'node_modules/effect/dist/Effect.js')).href);

const temp = mkdtempSync(join(tmpdir(), 'record-vectors-'));
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
const written = new Set<string>();
const write = (rule: string, input: Json, expected: Json) => {
  const line = JSON.stringify({ rule, input, expected });
  if (!written.has(line)) console.log(line);
  written.add(line);
};
const tagged = (tag: string, value?: Json): Json => (value === undefined ? { tag } : { tag, value });
const silent = async <T>(run: () => Promise<T>): Promise<T> => {
  const { log, error, warn } = console;
  console.log = console.error = console.warn = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, { log, error, warn });
  }
};

// ---- The recording session, on a page and nodes that do nothing by themselves
type Line = Record<string, Loose>;
type Play = {
  id?: string; env?: string; verifyDb?: boolean; zone?: string; lines?: string[];
  /** What a step does: throw, skip the database, or leave the page at an address. */
  act?: (node: string, input: Loose, page: Loose) => unknown; shoots?: () => boolean;
};
let played = 0;
async function play({ id = 'live-1', env, verifyDb, zone, lines = [], act, shoots }: Play) {
  const page: Loose = { at: 'http://app.test/' };
  Object.assign(page, {
    url: () => page.at,
    locator: () => ({ evaluateAll: async () => [], ariaSnapshot: async () => '- heading "Organizations" [level=1]' }),
    screenshot: async () => { if (shoots && !shoots()) throw new Error('no screen'); return Buffer.from('jpeg'); },
  });
  const ran: string[] = [];
  const looks: number[] = [];
  const names = ['app.pairLogin', 'app.browser', 'app.reload', 'app.session', 'app.signIn', 'app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty'];
  session.io.nodes = async () => names.map((name) => ({
    name, inputSchema: { parse: (input: unknown) => input },
    execute: async ({ input }: Loose) => { ran.push(name); return act?.(name, input, page) ?? { data: {} }; },
  }));
  if (env === undefined) delete process.env.MSQA_VERIFY_DB;
  else process.env.MSQA_VERIFY_DB = env;
  let error = '';
  let yaml = '';
  try {
    yaml = await session.recordSession({
      context: { page, startedAt: new Date() }, runDir: join(temp, String(++played)), qaId: 'q1', signal: new AbortController().signal,
      run: { id: 'r', midsceneId: id, verifyDb, title: 'Case', casePath: 'cases/a.yaml' },
      placement: zone === undefined ? undefined : { zone, group: 'Group' },
      lines: (async function* () { yield* lines; })(), notify: (info: Loose) => { if (info.look) looks.push(info.look); },
    });
  } catch (caught) {
    error = (caught as Error).message;
  }
  delete process.env.MSQA_VERIFY_DB;
  return { error, yaml, ran, looks };
}

const ACTIONS: Record<string, string> = {
  open: 'Open', click: 'Click', fill: 'Fill', press: 'Press', route: 'Route', openRow: 'OpenRow', upload: 'Upload', switch: 'Switch', pair: 'Pair',
  reuse: 'Reuse', visible: 'Visible', text: 'Text', value: 'Value', once: 'Once', download: 'Download', assert: 'Assert',
};
const sorted = (value: any): any => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;
/** A step as the rules take it. The key of a row is its match with the names in order. */
const stepOf = (line: Line): Json => {
  const [[node, input]] = Object.entries(line);
  const row = () => ({ cube: String(input.cube), key: JSON.stringify(sorted(input.match)) });
  switch (node) {
    case 'app.browser': return tagged('Browser', ACTIONS[input.action] ?? 'Other');
    case 'app.session': return tagged('Session', ACTIONS[input.action] ?? 'Other');
    case 'app.reload': return tagged('Reload');
    case 'app.signIn': return tagged('SignIn', input.attempt === 'wrong' ? 'Wrong' : 'Other');
    case 'app.dbRowExists': return tagged('RowExists', row());
    case 'app.dbRowAbsent': return tagged('RowAbsent', row());
    case 'app.dbFieldEmpty': return tagged('FieldEmpty', row());
    default: return tagged('PairLogin');
  }
};
const browser = (action: string, more: Loose = {}): Line => ({ 'app.browser': { action, ...more } });
const inSession = (action: string): Line => ({ 'app.session': { action } });
const reload: Line = { 'app.reload': {} };
const signIn = (attempt?: string): Line => ({ 'app.signIn': attempt ? { attempt } : {} });
const row = (node: string, cube = 'work/orgs', match: Loose = { name: 'Zorbix' }): Line => ({ [node]: { cube, match } });
const [exists, absent, empty] = ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty'].map((node) => (cube?: string, match?: Loose) => row(node, cube, match));
const text = (lines: Line[]) => lines.map((line) => JSON.stringify(line));

for (const id of ['live-1', 'A', '7_-', '_a', '', '.', 'é', 'a'.repeat(128), 'a'.repeat(129)]) {
  for (const [env, verifyDb] of [[undefined, undefined], ['false', undefined], ['true', false], [undefined, false], ['0', true]] as const) {
    if (id !== 'live-1' && (env === '0' || (env !== undefined && id !== '') || verifyDb === false)) continue;
    const { error } = await play({ id, env, verifyDb });
    const flaw = error === 'the run has no valid midsceneId' ? 'BadId' : error === 'a recording needs the database checks on' ? 'NoDatabase' : null;
    if (!flaw) assert.equal(error, 'the input ended without a finish line');
    write('check_start', { id, is_env_off: env === 'false', verify_db: verifyDb ?? null }, flaw);
  }
}

for (const line of ['', '   ', 'finish', ' finish ', 'Finish', 'look', '\tlook', 'looks', '{}', '[]', 'null', 'not json', '{"app.browser":',
  '{"app.browser":{"action":"open"}}', ' {"app.browser":{}} ', '{"app.reload":{}}', '{"app.session":{"action":"assert"}}', '{"app.signIn":{}}', '{"app.dbRowExists":{}}',
  '{"app.dbRowAbsent":{}}', '{"app.dbFieldEmpty":{}}', '{"app.pairLogin":{}}', '{"app.eval":{}}', '{"app.Browser":{}}', '{"app.browser":null}', '{"app.browser":[]}',
  '{"app.browser":"open"}', '{"app.browser":{},"app.reload":{}}', '{"":{}}']) {
  const { error, ran, looks } = await play({ lines: [line] });
  let parsed: any;
  try { parsed = JSON.parse(line); } catch { /* no entry */ }
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : undefined;
  const [node, value] = entries?.[0] ?? ['', null];
  const kind = error.startsWith('a step is one JSON line') ? 'Refused' : error.startsWith('finish needs') ? 'Finish' : looks.length ? 'Look' : ran.length > 1 ? 'Step' : 'Skip';
  write('read_line', { text: line.trim(), entry: entries ? { count: entries.length, node, is_object: !!value && typeof value === 'object' && !Array.isArray(value) } : null }, kind);
}

const WRONG = 'Wrong email or password';
for (const done of [[], [signIn('wrong')], [signIn()], [signIn('wrong'), signIn()], [signIn(), signIn('wrong')], [signIn('wrong'), browser('visible')], [signIn('wrong'), exists()],
  [signIn('wrong'), reload], [signIn('wrong'), browser('click')], [signIn('wrong'), inSession('assert')], [signIn('wrong'), inSession('switch')]]) {
  for (const [step, shown] of [[browser('text', { text: WRONG }), WRONG], [browser('once', { text: WRONG }), WRONG], [browser('text', { text: 'Wrong email' }), 'Wrong email'],
    [browser('visible', { text: 'Saved' }), 'Saved'], [inSession('text'), '']] as [Line, string][]) {
    if ((shown !== WRONG || step['app.browser'].action === 'once') && done.length !== 1) continue;
    delete notes.wrong;
    const { error } = await play({ lines: text([...done, step]) });
    if (error.startsWith('a step holds no $ key')) assert.equal(notes.wrong, false);
    write('takes_wrong_text', { step: stepOf(step), shown, done: done.map(stepOf) }, notes.wrong);
  }
}

// What a step leaves behind, right after a passed session pair and right after an ordinary step
const EVERY = [...Object.keys(ACTIONS), 'hidden'].map((action) => browser(action)).concat(['open', 'click', 'text', 'switch', 'pair', 'reuse', 'assert'].map(inSession), reload, signIn(), signIn('wrong'), exists(), absent(), empty());
// The steps that may keep the pairing screen, and one that may not.
const KEEPERS = [browser('click'), browser('text'), browser('visible'), inSession('pair'), inSession('reuse'), inSession('assert')].map((line) => JSON.stringify(line));
for (const line of EVERY) for (const isAfterPair of [false, true]) for (const fate of ['passes', 'throws', 'skips', 'blind', 'moves', 'pairs'] as const) {
  const isKeeper = KEEPERS.includes(JSON.stringify(line));
  if (!isKeeper && (['blind', 'moves', 'pairs'].includes(fate) || (isAfterPair && fate !== 'passes') || (fate === 'throws' && !('app.reload' in line)))) continue;
  if (fate === 'throws' && isKeeper && !isAfterPair && JSON.stringify(line) !== KEEPERS[0]) continue;
  if (fate === 'skips' && ('app.browser' in line || 'app.session' in line) && JSON.stringify(line) !== KEEPERS[0]) continue;
  if (isAfterPair && !isKeeper && ![browser('open'), browser('once'), inSession('open'), exists()].some((it) => JSON.stringify(it) === JSON.stringify(line))) continue;
  if (!isAfterPair && ['press', 'openRow', 'upload', 'switch', 'pair', 'reuse', 'value', 'download', 'route', 'hidden'].includes(line['app.browser']?.action)) continue;
  let isLast = false;
  let count = 0;
  const { error } = await play({
    lines: text(isAfterPair ? [inSession('pair'), line] : [line]),
    act: (node, _input, page) => {
      isLast = node !== 'app.pairLogin' && ++count === (isAfterPair ? 2 : 1);
      if (!isLast) { if (node === 'app.session') page.at = 'http://app.test/pair'; return; }
      if (fate === 'moves') page.at = 'http://app.test/organizations';
      if (fate === 'pairs') page.at = 'http://app.test/pair';
      if (fate === 'throws') throw new Error('broken');
      return { data: { skipped: fate === 'skips' } };
    },
    shoots: () => !(isLast && fate === 'blind'),
  });
  const { before, after } = notes;
  const flaw = before.error === undefined ? null : before.error.endsWith('skipped the database') ? 'SkippedDatabase' : 'Failed';
  write('before_evidence', { step: stepOf(line), has_error: fate === 'throws', is_skipped: fate === 'skips', was_on_pair: before.was }, { flaw, may_stay: before.onPairing });
  const outcome = after.status === 'passed' ? 'Passed' : flaw === null ? 'NoEvidence' : 'Failed';
  if (outcome === 'NoEvidence') assert.match(error, /^no evidence: /);
  write('after_evidence', { has_flaw: flaw !== null, has_shot: after.shot, may_stay: before.onPairing, is_clean_pair: after.clean }, { outcome, is_on_pair: after.paired });
}
// The one answer written by hand. The old code never keeps the pairing screen after an error (`onPairing = error === undefined
// && ...`), so no play gets here with all four true, but the wire can carry it.
write('after_evidence', { has_flaw: true, has_shot: true, may_stay: true, is_clean_pair: true }, { outcome: 'Failed', is_on_pair: false });

const [open, route, click, visible, assertion] = [browser('open'), browser('route'), browser('click'), browser('visible'), inSession('assert')];
const RECORDINGS: Line[][] = [
  [], [open], [route], [open, visible], [open, exists()], [open, visible, exists()], [route, visible, exists()], [open, exists(), visible], [visible, exists(), open],
  [open, visible, exists(), click], [open, click, visible, exists()], [open, reload, visible, exists()], [open, visible, exists(), reload],
  [open, visible, exists(), signIn()], [open, visible, exists(), inSession('switch')], [click, visible, exists()], [inSession('open'), visible, exists()],
  ...['text', 'value', 'once', 'download'].map((check) => [open, browser(check), exists()]),
  ...['fill', 'openRow', 'scroll', 'visible'].map((action) => [open, visible, exists(), browser(action)]),
  [route, visible, assertion], [route, assertion], [route, assertion, click, visible], [visible, assertion], [open, visible, assertion], [route, visible, assertion, exists()], [route, exists(), click, visible, assertion],
  // A row that is gone, seen before the change or not
  [open, visible, absent()], [exists(), open, visible, absent()], [empty(), open, visible, absent()], [absent(), open, visible, absent()], [open, exists(), visible, absent()], [open, visible, exists(), absent()],
  [open, exists(), click, visible, absent()], [open, exists(), click, visible, exists(), absent()], [open, exists('work/teams'), click, visible, absent()], [open, exists('work/orgs', { name: 'Other' }), click, visible, absent()],
  [open, exists('work/orgs', { a: 1, b: { c: [2], d: null } }), click, visible, absent('work/orgs', { b: { d: null, c: [2] }, a: 1 })], [open, exists('work/orgs', { a: [1, 2] }), click, visible, absent('work/orgs', { a: [2, 1] })],
  [open, exists(), click, visible, absent(), absent('work/teams')], [open, exists(), exists('work/teams'), click, visible, absent(), absent('work/teams')], [open, exists('work/teams'), click, visible, absent(), absent('work/teams')],
  [exists(), click, visible, absent()], [open, absent(), exists(), click, visible, empty()], [open, exists(), click, absent()], [open, exists(), click, visible, absent(), reload],
];
for (const steps of RECORDINGS) for (const [zone, isFinished] of [[undefined, true], ['Aplicație', true], ['Motor', true], ['Fluxuri', true], ['Altceva', true], [undefined, false], ['Aplicație', false]] as const) {
  const at = RECORDINGS.indexOf(steps);
  if (['Motor', 'Fluxuri', 'Altceva'].includes(zone ?? '') && ![2, 5].includes(at)) continue;
  // Only the steps around the session check and the first ones differ in the application zone.
  if (zone === 'Aplicație' && isFinished && at % 24 && !steps.includes(assertion)) continue;
  if (!isFinished && at % 30) continue;
  const { error, yaml } = await play({ zone, lines: [...text(steps), ...(isFinished ? ['finish'] : [])] });
  const hinted = error.includes('; or, in zone');
  const found = yaml ? tagged('Publish', yaml.includes('ui-only'))
    : error === 'the input ended without a finish line' ? tagged('NoFinishLine')
    : error.startsWith('finish needs at least one app.browser open on a cube') ? tagged('NoCube')
    : error.startsWith('finish needs at least one app.browser open or route') ? tagged('NoNavigation', hinted)
    : error.startsWith('finish needs a visible, text') ? tagged('NoCheck')
    : error.startsWith('finish needs at least one database check') ? tagged('NoDatabase', hinted)
    : error.startsWith('finish needs a app.dbRowExists or') ? tagged('UnseenRow', notes.place) : assert.fail(error);
  write('may_finish', { is_finished: isFinished, zone: zone ?? null, steps: steps.map(stepOf) }, found);
}

// ---- The command line of the recorder
const zones = Object.entries(BROWSER_GROUPS as Record<string, string[]>).map(([zone, groups]) => ({ zone, groups: [...groups] }));
const [first, second] = zones;
const pairing = ['--zone', first.zone, '--group', first.groups[0]];
const COMMANDS: string[][] = [
  [], pairing, ['--group', first.groups[0], '--zone', first.zone], ['--zone', first.zone, '--group', second.groups.at(-1)! + '?'],
  ['--zone', first.zone], ['--group', first.groups[0]], ['--zone'], ['--zone', first.zone, '--group'], ['--zone', '--group', '--group', first.groups[0]], ['--zone', 'Nowhere', '--group', first.groups[0]],
  ['--zone', '', '--group', ''], ['--role', 'reader'], ['--role', 'admin'], ['--role', 'owner'], ['--role'], ['--account', 'ana@example.com'], ['--account', 'ana'], ['--account'],
  ['--no-pair'], ['--no-pair', '--no-pair'], ['--no-pair', '--role', 'reader'], ['--role', 'reader', '--no-pair'], ['--account', 'ana@example.com', '--no-pair'],
  [...pairing, '--role', 'admin'], ['--no-pair', ...pairing],
  [...pairing, '--account', 'ana@example.com'], [...pairing, '--role', 'owner'], ['--zone', first.zone, '--no-pair'],
  ['--role', '--no-pair'], ['--verbose'], [''], [...pairing, 'extra'], [...pairing, '--no-pair', '--role', 'reader'],
];
for (const args of COMMANDS) {
  const place = (flag: string, value: string) => { const at = args.findIndex((it, index) => it === value && args[index - 1] === flag); assert(at > 0); return at; };
  let expected: Json;
  try {
    const { placement, login } = session.parseRecordingOptions(args);
    expected = tagged('Accepted', {
      placement: placement ? { zone: place('--zone', placement.zone), group: place('--group', placement.group) } : null,
      login: login === undefined ? null : login === false ? tagged('Unpaired') : login.role ? tagged(login.role === 'admin' ? 'Admin' : 'Reader') : tagged('Account', place('--account', login.account)),
    });
  } catch (error) {
    expected = tagged((error as Error).message.startsWith('options are') ? 'BadOptions' : 'BadPlacement');
  }
  write('read_options', { args: args.map((it) => ({ text: it, is_email: session.EMAIL.safeParse(it).success })), zones }, expected);
}

// ---- The validation of a new case: the first wait, then one answer of the console
type Counts = { passed?: number; failed?: number; error?: number; interrupted?: number; queued?: number; running?: number };
const outcome = async (waited: number, status?: Loose): Promise<{ first: Json; next?: Json }> => {
  const slept: number[] = [];
  let queued = 0;
  record.io.startBatch = () => { queued++; return Effect.succeed({ batchId: 'b', url: 'u', pollAfterSeconds: waited }); };
  let asked = 0;
  // The second answer stops the wait, so only what follows the first one is read.
  record.io.batchStatus = () => (status && asked++ === 0 ? Effect.succeed(status) : Effect.fail(new MidsceneError({ message: 'stop' })));
  record.io.sleep = (seconds: number) => Effect.sync(() => void slept.push(seconds));
  const error = await silent(() => Effect.runPromise(record.validate('cases/a.yaml')).then(() => '', (caught: Error) => caught.message));
  const pause = (at: number, total: number) => tagged('Wait', { seconds: slept[at], waited: total });
  if (!slept.length) { assert.match(error, /nu s-a terminat/); return { first: tagged('TimedOut') }; }
  if (!status) return { first: pause(0, waited) };
  const next = slept.length > 1 ? pause(1, waited + slept[1]) : queued === 2 ? tagged('Passed')
    : tagged(/nu s-a terminat/.test(error) ? 'TimedOut' : /nu a trecut/.test(error) ? 'Failed' : /s-a oprit/.test(error) ? 'Stopped' : assert.fail(error));
  return { first: pause(0, waited), next };
};
for (const waited of [0, 30, 3600, 3601]) write('validate_step', { waited: 0, poll: waited, batch: null }, (await outcome(waited)).first);
const DONE = { done: true, count: 1, counts: { passed: 1 } as Counts, models: ['m'], blocked: false, stoppedUnverified: false, pollAfterSeconds: null as number | null };
const ANSWERS: Loose[] = [
  DONE, { ...DONE, pollAfterSeconds: 30 }, { ...DONE, count: 0, counts: {} }, { ...DONE, count: 2, counts: { passed: 2 } }, { ...DONE, models: [] }, { ...DONE, models: ['m', 'n'] }, { ...DONE, blocked: true }, { ...DONE, stoppedUnverified: true },
  ...(['failed', 'error', 'interrupted'] as const).flatMap((name) => [{ ...DONE, counts: { [name]: 1 } }, ...(name === 'failed' ? [{ ...DONE, done: false, counts: { failed: 1, passed: 3, running: 2 }, count: 6 }] : []), { ...DONE, counts: { passed: 1, [name]: 1 } }]),
  ...[null, 0, 1, 30, 31, 3600, 3601].flatMap((pollAfterSeconds) => [{ ...DONE, done: false, counts: { running: 1 }, pollAfterSeconds }, { ...DONE, done: false, counts: { queued: 1 }, blocked: true, pollAfterSeconds }]),
  { ...DONE, done: false, counts: { passed: 1 } },
];
for (const status of ANSWERS) for (const waited of [30, 3570, 3571, 3600]) {
  if ((status.done || status.blocked || !status.counts.running || status.count > 1) && waited !== 30) continue;
  if (status.blocked && !status.done && status.pollAfterSeconds !== 30) continue;
  if (waited !== 30 && ![0, 30, 31].includes(status.pollAfterSeconds)) continue;
  const { passed = 0, failed = 0, error = 0, interrupted = 0 } = status.counts as Counts;
  write('validate_step', {
    waited, poll: status.pollAfterSeconds,
    batch: { passed, failed, errors: error, interrupted, runs: status.count, models: status.models.length, is_done: status.done, is_blocked: status.blocked, is_unverified: status.stoppedUnverified },
  }, (await outcome(waited, status)).next!);
}

// ---- What stops the recorder before its browser, and the display it takes
class Stop extends Error {}
const EMPTY = mkdtempSync(join(temp, 'empty-'));
const HISTORY = mkdtempSync(join(temp, 'history-'));
writeFileSync(join(HISTORY, 'history.sqlite'), '');
type Launch = { args?: string[]; env?: Record<string, string>; hasEnvFile?: boolean };
async function launch({ args = ['a', 'Title'], env = {}, hasEnvFile = false }: Launch) {
  const saved = { ...process.env };
  const { argv, exit } = process;
  for (const name of ['MSQA_OFFLINE', 'NODE_TEST_CONTEXT', 'MSQA_VERIFY_DB', 'WAYLAND_DISPLAY', 'DISPLAY', 'XDG_RUNTIME_DIR']) delete process.env[name];
  Object.assign(process.env, { MSQA_DIR: HISTORY, ...env });
  process.argv = ['node', 'record', ...args];
  let said = '';
  let display: string | undefined;
  let isLaunched = false;
  process.exit = (() => { throw new Stop(); }) as never;
  notes.launched = (value: string | undefined) => { isLaunched = true; display = value; throw new Stop(); };
  const { error } = console;
  console.error = (line: string) => { said += line; };
  if (hasEnvFile) writeFileSync(join(old, '.env'), '');
  try {
    await record.main();
  } catch (caught) {
    if (!(caught instanceof Stop)) throw caught;
  } finally {
    if (hasEnvFile) rmSync(join(old, '.env'));
    console.error = error;
    Object.assign(process, { argv, exit });
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  return { said, isLaunched, display };
}
const bad = ['a', 'Title', '--role'];
for (const [args, env, hasEnvFile] of [
  [undefined, {}, false], [[], {}, false], [['a'], {}, false], [['', 'Title'], {}, false], [['a', ''], {}, false], [bad, {}, false], [['', 'Title', '--role'], {}, true],
  [undefined, { MSQA_OFFLINE: '1' }, false], [undefined, { NODE_TEST_CONTEXT: 'child' }, false], [bad, { MSQA_OFFLINE: '1' }, true], [undefined, { MSQA_OFFLINE: '1' }, true],
  [undefined, {}, true], [undefined, { MSQA_VERIFY_DB: 'false' }, true], [undefined, { MSQA_VERIFY_DB: 'true' }, false], [undefined, { MSQA_VERIFY_DB: 'false' }, false], 
  [undefined, { MSQA_VERIFY_DB: 'TRUE' }, false], [undefined, { MSQA_DIR: EMPTY }, false], [undefined, { MSQA_DIR: EMPTY, MSQA_VERIFY_DB: 'false' }, false],
] as [string[] | undefined, Record<string, string>, boolean][]) {
  const { said, isLaunched } = await launch({ args, env: { DISPLAY: ':0', ...env }, hasEnvFile });
  const flaw = isLaunched ? null : said.includes('options are') ? 'Options' : said.startsWith('Folosire') ? 'Usage' : said.includes('MSQA_OFFLINE sau') ? 'Offline' : said.includes('.env există') ? 'EnvFile'
    : said.includes('oprește verificările DB') ? 'DatabaseOff' : said.endsWith('history.sqlite nu există.') ? 'NoHistory' : assert.fail(said);
  const [slug, title] = args ?? ['a', 'Title'];
  write('check_launch', {
    has_slug: !!slug, has_title: title !== undefined, has_options: args?.length !== 3, is_offline: 'MSQA_OFFLINE' in env, is_test: 'NODE_TEST_CONTEXT' in env,
    has_env_file: hasEnvFile, verify_db: env.MSQA_VERIFY_DB ?? null, has_history: !('MSQA_DIR' in env),
  }, flaw);
}

const listen = (path: string) => new Promise<() => void>((done) => { const server = createServer().listen(path, () => done(() => server.close())); });
for (const names of [[], ['wayland-0'], ['wayland-0', 'wayland-1'], ['bus', 'wayland-3'], ['bus'], ['wayland-'], ['wayland-x'], ['wayland-0a', 'wayland-5'], ['Wayland-0'], ['wayland-0', 'wayland-1', 'wayland-2']]) {
  const runtime = mkdtempSync(join(tmpdir(), 'rt-'));
  const close = await Promise.all(names.map((name) => listen(join(runtime, name))));
  for (const env of [{ XDG_RUNTIME_DIR: runtime }, { WAYLAND_DISPLAY: 'wayland-9', XDG_RUNTIME_DIR: runtime }, { DISPLAY: ':0', XDG_RUNTIME_DIR: runtime }, { WAYLAND_DISPLAY: 'wayland-9', DISPLAY: ':0' }, {}, { WAYLAND_DISPLAY: '', DISPLAY: '', XDG_RUNTIME_DIR: '' }] as Record<string, string>[]) {
    if (names[0] !== 'wayland-0' && !('XDG_RUNTIME_DIR' in env && Object.keys(env).length === 1)) continue;
    if (names.length > 1 && Object.keys(env).length !== 1) continue;
    const { said, isLaunched, display } = await launch({ env });
    const expected = !isLaunched ? (said.includes('lipsesc DISPLAY') ? tagged('NoRuntime') : tagged('NotOne', Number(/are (\d+) socketuri/.exec(said)![1])))
      : !display ? tagged('Other') : display === env.WAYLAND_DISPLAY ? tagged('Wayland') : tagged('Socket', names.indexOf(display));
    write('pick_display', { has_wayland: !!env.WAYLAND_DISPLAY, has_x11: !!env.DISPLAY, has_runtime: !!env.XDG_RUNTIME_DIR, sockets: names }, expected);
  }
  close.forEach((stop) => stop());
  rmSync(runtime, { recursive: true, force: true });
}

for (const login of [null, 'passed', 'failed']) for (const [steps, shots] of login === null ? [[0, 0]] : login === 'failed' ? [[1, 1], [3, 3]] : [[1, 1], [1, 0], [3, 3], [3, 2], [3, 4]]) for (const isPending of [false, true]) {
  if (isPending && (steps !== 1 || login === 'failed')) continue;
  const run = { steps: Array.from({ length: steps }, (_, at) => ({ status: at === 0 ? login : 'passed' })) };
  write('is_film_complete', { login: login && login === 'passed', steps, shots, is_look_pending: isPending }, record.filmed(run, shots, isPending));
}

// ---- One continuous load, on a clock of its own
const loadIds = new Map<string, string>();
const digest = (value: string) => {
  let id = loadIds.get(value);
  if (!id) {
    id = `load-${String(loadIds.size + 1).padStart(2, '0')}`;
    loadIds.set(value, id);
  }
  return id;
};
type Look = [now: number, href: string | null, shown?: boolean, origin?: number];
/** Without a limit the old code takes its own default. */
async function watch(looks: Look[], limitMs?: number) {
  const now = Date.now;
  const events: Loose[] = [];
  let at = 0;
  let load: Json = null;
  let stop = () => {};
  await new Promise<void>((done) => {
    notes.ticked = (next?: Loose) => {
      const [clock, href, shown = true, origin = 1] = looks[at];
      const seen = href === null ? null : { key: digest(`${origin} ${href}`), is_shown: shown, is_watched: loading.pathOf(href) !== null };
      const after: Json = next ? { key: digest(next.key), started_at: next.startedAt, is_reported: next.reported } : null;
      const event = events.splice(0)[0];
      write('slow_event', { load, seen, now: clock, limit_ms: limitMs ?? null }, { load: after, slow: event ? event.elapsedMs : null });
      if (event && next) assert.equal(event.startedAt, next.startedAt);
      load = after;
      if (++at === looks.length) { stop(); done(); }
    };
    const page = {
      isClosed: () => false,
      evaluate: async () => {
        const [clock, href, shown = true, origin = 1] = looks[at];
        Date.now = () => clock;
        if (href === null) throw new Error('gone');
        return { href, origin, shown };
      },
    };
    stop = loading.watchLoading(page, (event: Loose) => events.push(event), limitMs, 0);
    // The polls do not keep the process alive.
    const alive = setInterval(() => { if (at === looks.length) clearInterval(alive); }, 1);
  });
  Date.now = now;
  delete notes.ticked;
}
const HOME = 'http://app.test/cubes/work/orgs';
const OTHER = 'http://app.test/cubes/work/teams';
const T = 1_766_000_000_000;
for (const start of [T, -3000]) await watch([[start, HOME], [start + 4999, HOME], [start + 5000, HOME], [start + 5001, HOME]]);
await watch([[T, HOME], [T + 5200, HOME], [T + 5400, HOME, false], [T + 5600, HOME], [T + 10_599, HOME], [T + 10_600, HOME]]);
await watch([[T, HOME], [T + 3000, OTHER], [T + 6000, OTHER], [T + 8000, OTHER], [T + 9000, HOME]]);
await watch([[T, HOME], [T + 4000, HOME, true, 2], [T + 6000, HOME, true, 2], [T + 9000, HOME, true, 2]]);
await watch([[T, HOME], [T + 4000, null], [T + 6000, HOME], [T + 11_000, HOME], [T + 11_200, null]]);
await watch([[T, 'http://app.test/pair#token'], [T + 9200, HOME], [T + 14_199, HOME], [T + 14_200, 'http://app.test/pair/x']]);
await watch([[T, HOME, false], [T + 5000, HOME], [T + 2000, HOME], [T + 10_000, HOME], [T + 10_200, OTHER, false]]);
await watch([[T, HOME], [T + 199, HOME], [T + 200, HOME], [T + 201, HOME], [T + 300, OTHER], [T + 750, OTHER]], 200);
await watch([[T, HOME], [T + 5000, HOME], [T + 5999, HOME], [T + 6000, HOME]], 6000);
await watch([[T, HOME], [T - 1, HOME]], 1);

for (const path of ['/', '/organizations', '/cubes/work', '/cubes/work/orgs', '/cubes/work%2Forgs/0b9c5f7e', '/cubes/work/orgs/more', '/cubes/Work/orgs', '/cubes/work/orgs2', '/pair', '/pair/x', '/pairs',
  '//cubes//work//', '/-a', '/a_b', '/' + 'a'.repeat(32), '/' + 'a'.repeat(33), '/%E0%A4%A', '/caf%C3%A9', '/%70air', '/cubes%2Fwork%2Forgs?x=1#y', '/cubes/-/orgs', '/cubes/work/a--b-']) {
  const kept = loading.pathOf('http://app.test' + path);
  write('route_parts', [...notes.parts], kept === null ? null : kept === '/' ? 0 : kept.split('/').length - 1);
}

// ---- What a load that took too long stops
for (const node of ['app.flowClose', 'app.browser']) for (const [startsLate, endsLate] of [[false, false], [false, true], [true, true]]) {
  for (const fate of ['passes', 'throws', 'refuses'] as const) {
    if (fate === 'refuses' && !endsLate) continue;
    const page = {};
    const slow = new AbortController();
    const reason = new Error('too long');
    policy.policies.set(page, { signal: slow.signal, action: () => {} });
    if (startsLate) slow.abort(reason);
    const own = new Error('broken');
    let ran = false;
    const guarded = policy.guardLoading({
      name: node, execute: async () => {
        ran = true;
        if (endsLate) slow.abort(reason);
        if (fate !== 'passes') throw fate === 'throws' ? own : reason;
        return 'done';
      },
    });
    const caught = await guarded.execute({ context: { page }, input: { index: 0 } }).then(() => undefined, (error: unknown) => error);
    write('guard_node', { node, is_exceeded: startsLate, moment: tagged('Before') }, ran ? 'Go' : 'Refuse');
    if (!ran) continue;
    if (fate === 'passes') write('guard_node', { node, is_exceeded: endsLate, moment: tagged('Passed') }, caught === undefined ? 'Go' : 'Refuse');
    else write('guard_node', { node, is_exceeded: endsLate, moment: tagged('Failed', fate === 'refuses') }, caught === own || caught === reason ? 'Rethrow' : 'Explain');
  }
}

type Socket = { sent: (message: unknown) => void; received: (message: unknown) => void };
const socketOf = (log: (event: Loose) => void) => {
  let observe: (socket: Loose) => void = () => {};
  const pending: (path: string) => number[] = policy.timeLists({ on: (_name: string, read: typeof observe) => { observe = read; } }, log);
  const on: Record<string, (frame: Loose) => void> = {};
  observe({ on: (name: string, read: (frame: Loose) => void) => { on[name] = read; }, once: () => {} });
  const socket: Socket = { sent: (message) => on.framesent({ payload: JSON.stringify(message) }), received: (message) => on.framereceived({ payload: JSON.stringify(message) }) };
  return { pending, socket };
};
for (const kind of ['Request', 'request', 'Exit']) for (const method of ['cubes.list', 'cubes.get']) for (const cube of ['work/orgs', 'w-1/o-2', 'work', '/orgs', 'work/orgs/x', 'Work/orgs', '', '-/-', null]) {
  if ((kind !== 'Request' || method !== 'cubes.list') && cube !== 'work/orgs') continue;
  const { pending, socket } = socketOf(() => {});
  socket.sent({ _tag: kind, tag: method, id: 1, payload: cube === null ? {} : { cube } });
  write('list_call', tagged('Sent', { kind, method, cube }), tagged(pending('/cubes/' + cube).length ? 'Start' : 'Ignore'));
}
for (const [isPending, exit] of [[true, undefined], [true, 'Success'], [true, 'Failure'], [true, 'success'], [true, ''], [false, 'Success'], [false, undefined]] as const) {
  const events: Loose[] = [];
  const { socket } = socketOf((event) => events.push(event));
  socket.sent({ _tag: 'Request', tag: 'cubes.list', id: 1, payload: { cube: 'work/orgs' } });
  socket.received({ requestId: isPending ? 1 : 2, ...(exit === undefined ? {} : { exit: { _tag: exit } }) });
  write('list_call', tagged('Received', { has_exit: exit !== undefined, is_pending: isPending, exit: exit ?? '' }), events.length ? tagged('Done', events[0].ok) : tagged('Ignore'));
}
for (const [path, cubes] of [['/cubes/work/orgs', ['work/orgs', 'work/teams', 'work/orgs']], ['/cubes/work/teams', ['work/orgs']], ['/cubes/work', ['work/orgs']], ['/', ['work/orgs']], ['/cubes', ['work/orgs']], ['/cubes/work/orgs', []], ['/cubes/a/b', ['a/b', 'a/bc', 'a/b']],
  ['/Cubes/a/b', ['a/b']]] as [string, string[]][]) {
  const { now } = Date;
  const { pending, socket } = socketOf(() => {});
  cubes.forEach((cube, at) => { Date.now = () => at; socket.sent({ _tag: 'Request', tag: 'cubes.list', id: at, payload: { cube } }); });
  Date.now = () => 0;
  // Each list was asked for at the time of its place, so its age gives the place back.
  const ages = pending(path);
  Date.now = now;
  write('pending_lists', { path, cubes }, ages.map((age) => Math.abs(age)));
}
for (const [startedAt, runStartedAt] of [[T, T], [T + 999, T], [T + 1000, T], [T + 1999, T], [T + 61_500, T], [T - 1, T], [0, 0], [-1, -2001], [5000, -1]]) {
  let second = -1;
  policy.loadPolicy((item: Loose) => { second = item.startSec; }, () => [], runStartedAt).slow({ path: '/', startedAt, elapsedMs: 5000 });
  write('start_second', { started_at: startedAt, run_started_at: runStartedAt }, second);
}

// ---- What a program reads through MCP
const invitation = 'cases/local/invitation-shared.ts';
const GLOBAL = ['global-reviewer'];
const OWN = ['own-reviewer'];
type Case = { path: string; error?: string; hidden?: boolean; archived?: boolean; playwright?: boolean; reviews?: boolean };
const CASES: Case[] = [];
for (const error of [undefined, 'broken']) for (const hidden of [false, true]) for (const archived of [false, true]) for (const playwright of [undefined, false, true]) for (const reviews of [false, true]) {
  CASES.push({ path: `cases/c${CASES.length}.yaml`, error, hidden, archived, playwright, reviews });
}
CASES.push({ path: 'cases/eval/a.yaml' }, { path: 'cases/eval/b.yaml', playwright: true }, { path: 'cases/evaluation.yaml' }, { path: invitation, playwright: true }, { path: 'cases/e2e/a.yaml', reviews: true });
const inputs = CASES.map((it) => ({ path: it.path, has_error: it.error !== undefined, is_hidden: !!it.hidden, is_archived: false, plan: it.playwright ?? null, has_reviews: !!it.reviews }));
const known = CASES.map((it) => ({
  path: it.path, title: it.path, hash: 'a'.repeat(64), error: it.error, playwright: it.playwright, tags: [], stepCount: 1,
  placement: it.archived ? { zone: ARCHIVE, group: 'Altele' } : undefined,
}));
known.forEach((it, at) => { inputs[at].is_archived = isArchived(it); });
assert(inputs.some((it) => it.is_archived) && inputs.some((it) => !it.is_archived));
const MODELS = ['claude-opus-5-5', 'sub/glm-5.3-flash'];
const state = {
  key: 'k', models: MODELS, targets: ['http://app.test'], cases: () => known,
  store: {
    useless: () => new Set(CASES.filter((it) => it.hidden).map((it) => it.path)), groups: () => new Map(), caseReviews: () => new Map(CASES.filter((it) => it.reviews).map((it) => [it.path, OWN])),
    caseModels: () => new Map(), defaultModel: () => MODELS[0], autoReviewModels: () => GLOBAL, list: () => [],
  },
};
for (const withArchive of [false, true]) {
  const response = automation.automationResponse(state, new URL('http://x/?includeArchive=' + (withArchive ? '1' : '0')));
  const listed = new Map<string, Loose>(JSON.parse(new TextDecoder().decode(response.body.body)).cases.map((it: Loose) => [it.path, it]));
  const rows = CASES.map(({ path }) => {
    const it = listed.get(path);
    if (!it) return { kind: 'Out', reviewers: 'Nobody' };
    const [reviewer] = it.requiredReviewModels;
    return {
      kind: 'complete' in it ? 'Staged' : it.playwright === true ? 'Local' : 'Single',
      reviewers: reviewer === OWN[0] ? 'Own' : reviewer === GLOBAL[0] ? 'Global' : 'Nobody',
    };
  });
  write('catalog_rows', { with_archive: withArchive, cases: inputs }, rows);
  // The cases that differ from an ordinary one on their own too, so a failure names one.
  for (const at of [0, 6, CASES.length - 5, CASES.length - 2]) write('catalog_rows', { with_archive: withArchive, cases: [inputs[at]] }, [rows[at]]);
}

const [A, B] = ['model-a', 'model-b'];
for (const runs of [
  [{}], [{ model: A }], [{ model: '' }], [{ model: A }, { model: B }, { model: A }], [{ model: B }, {}, { model: A }], [{ requiredReviewModels: [] }], [{ requiredReviewModels: [A] }], [{ requiredReviewModels: [A] }, { requiredReviewModels: [A] }],
  [{ requiredReviewModels: [A] }, { requiredReviewModels: [B] }], [{ requiredReviewModels: [A, B] }, { requiredReviewModels: [B, A] }], [{ requiredReviewModels: [A] }, {}],
  [{ requiredReviewModels: [A, B] }, { requiredReviewModels: [A] }], [{ requiredReviewModels: [A] }, { requiredReviewModels: [A, B] }], [{ verifyDb: false }], [{ verifyDb: false }, { verifyDb: true }], [{}, { verifyDb: false }],
] as Loose[][]) {
  const found = automation.saved(runs);
  write('saved_batch', runs.map((it) => ({ model: it.model ?? null, reviewers: it.requiredReviewModels ?? null, verify_db: it.verifyDb ?? null })),
    { models: found.models, reviewed: found.requiredReviewCount, is_shared: found.requiredReviewModels !== undefined, verify_db: found.verifyDb });
}

const staged = (path: string, complete: boolean | null, error?: string) => ({ path, complete, error, playwright: complete === null ? undefined : false });
const played2 = (casePath: string, isPlaywright = false) => ({ casePath, engine: isPlaywright ? 'playwright' : undefined });
notes.states = (entries: Loose[]) => entries;
for (const [runs, cases] of [
  [[], []], [[played2('a')], []], [[played2('a', true)], []], [[played2('a', true), played2('b')], []], [[played2('a', true), played2('b', true)], [staged('a', true)]], [[played2('a')], [staged('a', true)]], [[played2('a')], [staged('a', false)]], [[played2('a')], [staged('a', null)]],
  [[played2('a')], [staged('b', true)]], [[played2('a')], [staged('a', true, 'broken')]], [[played2('a'), played2('a'), played2('b')], [staged('a', true), staged('b', true), staged('c', true)]], [[played2('a'), played2('b')], [staged('a', false), staged('b', true)]],
  [[played2('a'), played2('b')], [staged('a', null), staged('b', false)]], [[played2('a'), played2('b')], [staged('a', true, 'broken'), staged('b', null)]],
] as [Loose[], Loose[]][]) {
  const found = automation.stages({ cases: () => cases, store: { list: () => [] } }, runs);
  write('stage_report', { runs: runs.map((it) => ({ path: it.casePath, is_playwright: it.engine === 'playwright' })), cases: cases.map((it) => ({ path: it.path, has_error: it.error !== undefined, completion: it.complete })) },
    { is_engine: found.engine === 'playwright', complete: found.completeCount ?? null });
}

// ---- The titles of the steps. A title is found again among all the sentences the page could have said.
const VERBS: Record<string, string> = {
  open: 'Open', goto: 'Goto', search: 'Search', 'see-chat': 'SeeChat', see: 'See', say: 'Say', thread: 'Thread', click: 'Click', tap: 'Tap', type: 'Type', fill: 'Fill', assert: 'Assert',
};
const BROWSER_VERBS: Record<string, string> = {
  open: 'Open', text: 'Text', click: 'Click', fill: 'Fill', press: 'Press', value: 'Value', visible: 'Visible', hidden: 'Hidden', noText: 'NoText', openRow: 'OpenRow', scroll: 'Scroll',
};
const NODES: Record<string, string> = { 'app.dbRowExists': 'Exists', 'app.dbRowAbsent': 'Absent', 'app.dbFieldEmpty': 'Empty' };
const isRecord = (value: unknown): value is Loose => !!value && typeof value === 'object' && !Array.isArray(value);
const flat = (value: string) => value.replace(/\s+/g, ' ');
function describe(name: string, input?: string) {
  const { title, text: whole, db } = views.describe({ name, input });
  const full = whole || title;
  const node = views.nodeOf({ name });
  const trimmed = input?.trim() ?? '';
  let data: unknown;
  try { data = JSON.parse(trimmed); } catch { /* plain words */ }
  const keysOf = (value: Loose) => Object.entries(value).map(([key, field]) => ({ name: key, has_words: !!views.words(field), is_text: typeof field === 'string' && !!field.trim() }));
  const said: [Json, string][] = [];
  if (views.DB_NODES.has(node)) said.push([tagged('Node', NODES[node]), views.DB_NODES.get(node)]);
  if (isRecord(data)) {
    const raw = isRecord(data.raw) ? data.raw : undefined;
    if (views.DB_NODES.has(node)) said.push([tagged('Row', NODES[node]), `${views.DB_NODES.get(node)}: ${[data.cube, data.field, data.match].map(views.words).filter(Boolean).join(' · ')}`]);
    if (raw && 'check' in raw) said.push([tagged('Check'), `Verifică în DB: ${views.words(raw.check)}`]);
    if (node === 'app.browser' && views.BROWSER.has(data.action)) said.push([tagged('Browser', BROWSER_VERBS[data.action]), views.BROWSER.get(data.action)(data)]);
    for (const [scope, in_raw] of [[raw, true], [data, false]] as const) {
      if (!scope) continue;
      for (const [key, say] of views.ACTIONS) if (views.words(scope[key])) said.push([tagged('Act', { verb: VERBS[key], in_raw }), say(views.words(scope[key]))]);
      Object.values(scope).forEach((value, at) => { if (typeof value === 'string' && value.trim()) said.push([tagged('Text', { at, in_raw }), value.trim()]); });
    }
  } else if (trimmed) for (const [key, say] of views.ACTIONS) if (name.toLowerCase().includes(key)) said.push([tagged('Words', VERBS[key]), say(trimmed)]);
  said.push([tagged('Name'), name]);
  const found = said.filter(([, sentence]) => flat(sentence) === full);
  // Two verbs may say the same sentence only when each has its own words, which the inputs below take care of.
  const titles = new Set(found.map(([title]) => JSON.stringify(title)));
  assert.equal(titles.size, 1, `${name} ${input}: ${full}, ${[...titles].join(' ')}`);
  write('describe_step', {
    node, name: name.toLowerCase(),
    input: isRecord(data) ? tagged('Record', { raw: isRecord(data.raw) ? keysOf(data.raw) : null, own: keysOf(data), action: typeof data.action === 'string' ? data.action : null }) : tagged(trimmed ? 'Words' : 'Nothing'),
  }, { title: found[0][0], is_db: db });
}
const ROW = '{"cube": "work/orgs", "field": "notes", "match": {"name": "Zorbix"}}';
const OPENED = '{"action": "open", "cube": "work/orgs"}';
const TITLED = '{"title": "Hello"}';
for (const [name, inputs] of [
  ['app.dbRowExists', ['plain words', '{}', ROW, OPENED, '{"raw": {"check": "row", "search": "Zorbix"}}']], ['beforeAll app.dbRowAbsent', [undefined, ROW]], ['app.dbFieldEmpty', ['plain words', TITLED]],
  ['app.browser', ['plain words', TITLED]], ['Custom step', [undefined, TITLED]], ['app.dbRowExists extra', [undefined]],
  ['app.flowStep', ['  ', 'plain words', '[1, 2]', '{}', ROW, OPENED, '{"n": 1, "blank": " ", "title": "Hello"}', '{"raw": {"check": {"cube": "work/orgs"}}}', '{"raw": {"check": "row", "search": "Zorbix"}}',
    '{"index": 0, "raw": {"search": "Zorbix"}}', '{"raw": {"note": "from raw"}, "click": "Save"}', '{"raw": {"note": "from raw"}, "title": "own"}', '{"raw": {}, "title": "own"}', '{"raw": [1], "title": "own"}',
    '{"raw": "text"}', '{"check": "row"}', '{"raw": {"check": null}}', '{"n": 1}']],
] as [string, (string | undefined)[]][]) for (const input of inputs) describe(name, input);
for (const [key] of views.ACTIONS) {
  describe('Step', JSON.stringify({ [key]: `own ${key}` }));
  if (['open', 'click'].includes(key)) describe('Step', JSON.stringify({ [key]: `own ${key}`, raw: { [key]: `raw ${key}` } }));
  if (key === 'open') {
    describe('Step', JSON.stringify({ [key]: ' ', title: 'left' }));
    describe('Step', JSON.stringify({ [key]: 0, assert: 'last' }));
  }
  describe(`Do ${key.toUpperCase()} now`, 'some words');
}
describe('Step', JSON.stringify(Object.fromEntries([...views.ACTIONS].reverse().map(([key]: [string]) => [key, `own ${key}`]))));
for (const action of [...views.BROWSER.keys(), 'at', 'route', '']) {
  describe('app.browser', JSON.stringify({ action, cube: 'work/orgs', name: 'Save', text: 'Saved', key: 'Enter', cell: 'Zorbix' }));
  if (action === 'click') describe('beforeAll app.browser', JSON.stringify({ action, name: 'Save' }));
  if (action === 'text') describe('app.session', JSON.stringify({ action, title: 'first', name: 'Save' }));
}

for (const chars of [1, 80, 81, 82, 5000]) for (const letter of ['x', '😀']) {
  const { title, text: whole } = views.describe({ name: letter.repeat(chars) });
  write('title_cut', chars, whole === '' ? null : [...title].length - 1);
}
for (const name of ['app.flowOpen', 'beforeAll app.flowOpen', 'app.flowOpen 2', 'app.flowopen', 'app.flowOpe', 'app.flowStep', '']) for (const [status, kind] of [['passed', 'Passed'], ['failed', 'Failed'], ['error', 'Error'], ['skipped', 'Other']]) {
  if (name !== 'app.flowOpen' && status !== 'failed') continue;
  write('setup_failed', { name, status: kind }, views.setupFailed({ name, status }));
}
write('setup_failed', null, views.setupFailed(undefined));

// ---- What the pages offer for a case or a run
notes.model = (source: string) => source;
for (const path of ['cases/a.yaml', invitation, 'cases/eval/a.yaml']) for (const playwright of [undefined, false, true]) {
  const model = views.caseModel({ cases: [{ path, playwright }] }, path);
  write('case_model', { path, plan: playwright ?? null }, model === 'auto' ? 'Auto' : model);
}
for (const playwright of [undefined, false, true]) for (const busy of [false, true]) for (const e2eReady of [false, true]) {
  const why = views.autoOffWith(() => ({ busy, e2eReady }))({ playwright });
  write('auto_off', { plan: playwright ?? null, is_busy: busy, is_e2e_ready: e2eReady }, why === '' ? null : why.startsWith('Cazul are o rulare') ? 'Busy' : 'Passed');
}
const STATUSES = { queued: 'Queued', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Error', interrupted: 'Interrupted' };
const TEST: string = views.TEST_URL;
const LAB = 'http://lab.test';
const rerun = (more: Loose = {}) => {
  const it = { status: 'failed', engine: undefined, model: 'm', models: ['m', 'n'], valid: true, target: undefined, targets: [LAB, TEST], ...more } as Loose;
  notes.model = () => it.model;
  const view = { csrf: 'c', targets: it.targets, models: it.models, cases: it.valid === null ? [] : [{ path: 'cases/a.yaml', error: it.valid ? undefined : 'broken' }] };
  const html = views.rerunActions(view, { id: 'r1', status: it.status, engine: it.engine, target: it.target, casePath: 'cases/a.yaml' });
  const page = String(html?.text ?? html);
  const target = /name="target" value="([^"]*)"/.exec(page)?.[1];
  const offer = page === '' ? tagged('Nothing') : target === undefined ? tagged('Dialog') : tagged('Direct', views.shared(view) ? 'Test' : target === '' ? 'Auto' : 'Same');
  if (target && !views.shared(view)) assert.equal(target, it.target);
  write('rerun_actions', {
    status: STATUSES[it.status as keyof typeof STATUSES], is_playwright: it.engine === 'playwright', model: it.model, models: it.models, has_valid_case: it.valid === true, target: it.target ?? null, targets: it.targets, test_target: TEST,
  }, offer);
};
for (const status of Object.keys(STATUSES)) rerun({ status });
for (const status of ['running', 'passed']) rerun({ status, engine: 'playwright' });
for (const targets of [[], [TEST], [LAB], [LAB, TEST]]) for (const target of [undefined, '', TEST, LAB]) if (targets.length > 1 || (targets.length ? target !== '' : !target)) rerun({ targets, target });
rerun({ targets: [TEST, TEST], target: TEST });
rerun({ target: 'http://gone.test' });
for (const more of [{ model: '' }, { model: 'gone' }, { models: [] }, { model: '', models: [''] }, { valid: false }, { valid: false, status: 'running' }, { model: '', targets: [TEST] }]) rerun(more);

for (const path of ['cases/a.yaml', 'cases/eval/a.yaml', 'cases/evaluation.yaml', invitation]) for (const [status, kind] of Object.entries(STATUSES)) {
  if (path !== 'cases/a.yaml' && status !== 'passed') continue;
  write('is_reviewable', { path, status: kind }, views.reviewable({ casePath: path, status }));
}
const REVIEWERS = ['alpha', 'beta', 'gamma'];
const labels = new Map(REVIEWERS.map((model) => [modelLabel(model), model]));
assert.equal(labels.size, REVIEWERS.length);
for (const answered of [[], ['beta', 'alpha']]) for (const required of [[], ['alpha'], ['alpha', 'beta'], ['gamma', 'alpha', 'beta'], ['beta', 'beta']]) {
  const reviews = answered.map((model, id) => ({ id: id + 1, runId: 'r', model, status: 'confirmed', requestedAt: '2026-12-01T00:00:00.000Z' }));
  const html = views.reviewModels({ id: 'r' }, reviews, required);
  const missing = [...String(html?.text ?? '').matchAll(/m-missing"><a [^>]*>([^<]*)</g)].map(([, label]) => labels.get(label)!);
  write('review_models', { answered, required }, { missing, is_shown: html !== false });
}
process.exit(0);
