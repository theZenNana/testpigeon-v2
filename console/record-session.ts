// A live recording: sign in, then run each JSON line on the page at once, save a screenshot and the redacted ARIA
// snapshot after every step, and return the case YAML only when `finish` passes. The first failure throws.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from '@midscene/test';
import type { Page } from 'playwright';
import { stringify } from 'yaml';
import { guardLoading } from '../nodes/load-policy.ts';
import { BROWSER_GROUPS } from './categories.ts';
import { loadPack } from './pack.ts';
import { redact, redactFull } from './result.ts';
import type { Placement, Run } from './store.ts';

const DB = new Set(['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty']);
// app.pairLogin stays out: only step 0 and beforeAll sign in that way.
const ALLOWED = new Set(['app.browser', 'app.reload', 'app.session', 'app.signIn', ...DB]);
// hidden and at are left out: both also pass on a screen that has not loaded yet. download passes only for a finished, non-empty file.
const CHECKS = ['visible', 'text', 'value', 'once', 'download'];
const SEEN = new Set(['app.dbRowExists', 'app.dbFieldEmpty']);
// app.browser and app.session actions, and whole nodes by name.
const CHANGES = ['open', 'click', 'fill', 'press', 'route', 'openRow', 'upload', 'switch', 'pair', 'reuse', 'app.reload', 'app.signIn'];
const NAVIGATION = ['open', 'route'];
// The only steps whose evidence may stay on the clean /pair a passed app.session pair or reuse left; look may too.
const AFTER_PAIR = ['app.browser click', 'app.browser text', 'app.session assert'];
// the app's en.json label after a wrong password: REFUSED takes it for a secret, so only a text or once check of it with
// app.signIn {attempt: wrong} as the last change passes.
const WRONG_SIGN_IN = 'Wrong email or password';
// The only zone a case may pass without a database check, and then only with a final app.session assert.
const UI_ONLY_ZONE = 'Aplicație';
// Zones whose cases must open a cube: a route alone does not count there.
const CUBE_ZONES = ['Motor', 'Fluxuri'];
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REFUSED = /<script|javascript:|password|passwd|secret|token|api[-_ ]?key|bearer|cookie|authorization/i;
const PAIRING = /^\/pair/i;
// The line break between /pair's public link and its href, which Playwright writes on the next line, indented as its
// child: redactFull would take `password":` and that line's `-` for a secret. Page text never holds a raw line break.
const SIGN_IN_LINK = /(?<=^ *- link "Sign in with a password":)\n(?= +- \/url: \/sign-in$)/m;
const KEYS = /api-?keys?/i;
const EMAIL = z.string().email();
const OPTIONS = 'options are --zone <zone> --group <group>, and at most one of --role reader|admin, --account <email> or --no-pair, each once with its value';

type Login = { role?: 'admin' | 'reader'; account?: string } | false;
type Line = { node: string; original: Record<string, unknown> };
// dom is cut at 6000 characters; domPath holds the full labels. look is set only on a `look` line.
type Info = { step: number; look?: number; screenshot: string; dom: string; domPath: string };

// The pack's Nodes that need no model, loaded on first use: scripts/record.ts refuses a .env before the pack's project
// can load it. A line still names only an ALLOWED one. Tests swap them here; app.pairLogin calls Docker directly.
export const io = {
  nodes: async () => (await loadPack()).playwrightNodes.map(guardLoading),
};

// Never empty: an empty message would let a failure pass as a step without error.
const message = (error: unknown) =>
  redact(String((error instanceof Error ? error.message : error) ?? '')) || 'the step failed without an error message';

// The input with ${qaId} replaced in values only; a $ key, any other ${...}, a script or a secret shape refuses the line.
function resolve(value: unknown, qaId: string): unknown {
  const refuse = () => {
    throw new Error('a step holds no $ key, no variable but ${qaId}, no script and no secret');
  };
  if (typeof value === 'string') {
    if (REFUSED.test(value) || redactFull(value) !== value || value.replaceAll('${qaId}', '').includes('${')) refuse();
    // A function replacer: a string one would read $& or $$ in qaId as patterns.
    return value.replaceAll('${qaId}', () => qaId);
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, qaId));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (key.startsWith('$') || REFUSED.test(key)) refuse();
    return [key, resolve(child, qaId)];
  }));
}

// The parse error and the line are never quoted: the line can hold what the check refuses.
function parseLine(text: string): Line {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch { /* reported below */ }
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : [];
  const [node, original] = entries[0] ?? [];
  if (entries.length !== 1 || !ALLOWED.has(node) || !original || typeof original !== 'object' || Array.isArray(original))
    throw new Error(`a step is one JSON line {"<node>": {...}}, the node one of ${[...ALLOWED].join(', ')}, or finish`);
  return { node, original };
}

// Key screens are never saved, nor pairing screens but the exact /pair after a passed app.session pair or reuse whose
// link (hash and query) is gone; nor is a screen whose labels hold a secret shape. Password values are masked in the labels and the image.
async function captureOnce(page: Page, records: string, label: number | string, pairing = false) {
  const { pathname, hash, search } = new URL(page.url());
  // Not quoted: a longer pairing path can hold the link.
  if (PAIRING.test(pathname) && pathname !== '/pair') throw new Error('a pairing path other than /pair is never saved');
  if (KEYS.test(pathname) || (PAIRING.test(pathname) && !(pairing && !hash && !search)))
    throw new Error(`${pathname} is a pairing or key screen, never saved`);
  const passwords = page.locator('input[type=password]');
  const typed = (await passwords.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).filter(Boolean);
  // The ARIA snapshot quotes every input's value, a password's too, escaped as below inside quotes. Each piece around
  // a value, and each side of SIGN_IN_LINK, is redacted on its own: redactFull would take `"Password": [password]` for
  // a secret shape and refuse the screen.
  const pieces = typed.flatMap((value) => [value, value.replace(/[\\"]/g, '\\$&')])
    .reduce((parts, value) => parts.flatMap((part) => part.split(value)), [await page.locator('body').ariaSnapshot()]);
  const dom = pieces.map((piece) => piece.split(SIGN_IN_LINK).map(redactFull).join('\n')).join('[password]');
  if (dom.includes('[redacted]')) throw new Error('the screen shows a secret, never saved');
  const image = await page.screenshot({ type: 'jpeg', mask: [passwords] });
  const capturedAt = Date.now();
  const file = createHash('sha256').update(image).digest('hex') + '.jpeg';
  const domPath = join(records, `dom-${label}.txt`);
  writeFileSync(join(records, 'screenshots', file), image, { mode: 0o600 });
  writeFileSync(domPath, dom, { mode: 0o600 });
  return { file, capturedAt, dom, domPath };
}

// A navigation right after a step (e.g. app.pairLogin) can destroy the page mid-read: wait for the new page, then read
// it once more with every URL and secret check. Any other error, and a second one, throws.
async function capture(...args: Parameters<typeof captureOnce>) {
  try {
    return await captureOnce(...args);
  } catch (caught) {
    if (!(caught instanceof Error && caught.message.includes('Execution context was destroyed'))) throw caught;
    await args[0].waitForLoadState('domcontentloaded', { timeout: 5000 });
    return captureOnce(...args);
  }
}

// The optional end of scripts/record.ts: none, or --zone and --group once each in any order, an exact BROWSER_GROUPS pair.
export function parseRecordingPlacement(args: string[]): Placement | undefined {
  if (!args.length) return undefined;
  // Two flag-value pairs; a repeated or unknown flag leaves --zone or --group unset.
  const values = new Map<string, string>(args.length === 4 ? [[args[0], args[1]], [args[2], args[3]]] : []);
  const zone = values.get('--zone');
  const group = values.get('--group');
  const pairs = Object.entries(BROWSER_GROUPS) as [string, readonly string[]][];
  if (zone === undefined || group === undefined || !pairs.some(([name, groups]) => name === zone && groups.includes(group)))
    throw new Error(`placement is --zone <zone> --group <group>, each once, a pair of ${JSON.stringify(BROWSER_GROUPS)}`);
  return { zone, group };
}

// The whole optional end of scripts/record.ts, flags in any order: the placement, and at most one of --role, --account or
// --no-pair. No error quotes an argument.
export function parseRecordingOptions(extra: string[]): { placement?: Placement; login?: Login } {
  const values = new Map<string, string | undefined>();
  for (let index = 0; index < extra.length; index++) {
    const flag = extra[index];
    if (values.has(flag) || !['--zone', '--group', '--role', '--account', '--no-pair'].includes(flag)) throw new Error(OPTIONS);
    const value = flag === '--no-pair' ? undefined : extra[++index];
    if (flag !== '--no-pair' && value === undefined) throw new Error(OPTIONS);
    values.set(flag, value);
  }
  if (['--role', '--account', '--no-pair'].filter((flag) => values.has(flag)).length > 1) throw new Error(OPTIONS);
  const placement = parseRecordingPlacement(['--zone', '--group'].filter((flag) => values.has(flag)).flatMap((flag) => [flag, values.get(flag)!]));
  // Checked on the next line.
  const role = values.get('--role') as 'reader' | 'admin' | undefined;
  const account = values.get('--account');
  if (role !== undefined && role !== 'reader' && role !== 'admin') throw new Error(OPTIONS);
  if (account !== undefined && !EMAIL.safeParse(account).success) throw new Error(OPTIONS);
  const login: Login | undefined = values.has('--no-pair') ? false : role ? { role } : account ? { account } : undefined;
  return { ...(placement ? { placement } : {}), ...(login === undefined ? {} : { login }) };
}

export async function recordSession(options: {
  context: { page: Page; startedAt: Date }; run: Run; runDir: string; qaId: string; signal: AbortSignal; lines: AsyncIterable<string>; notify: (info: Info) => void;
  // Undefined signs in as app.pairLogin {} does; false opens /sign-in without pairing.
  placement?: Placement; login?: Login;
}): Promise<string> {
  const { context, run, runDir, qaId, signal, lines, notify, placement, login } = options;
  if (!run.midsceneId || !SLUG.test(run.midsceneId)) throw new Error('the run has no valid midsceneId');
  if (process.env.MSQA_VERIFY_DB === 'false' || run.verifyDb === false) throw new Error('a recording needs the database checks on');
  const root = join(runDir, 'test-results', run.midsceneId);
  const records = join(root, 'records');
  mkdirSync(join(records, 'screenshots'), { recursive: true, mode: 0o700 });
  const nodes = new Map((await io.nodes()).map((node) => [node.name, node]));
  const steps: object[] = [];
  const summary = { projects: [{ cases: [{ steps }] }] };
  run.steps = [];

  const show = async (step: number, label: number | string, look?: number, pairing?: boolean) => {
    const shot = await capture(context.page, records, label, pairing);
    const screenshot = join(records, 'screenshots', shot.file);
    notify({ step, ...(look ? { look } : {}), screenshot, dom: shot.dom.slice(0, 6000), domPath: shot.domPath });
    return shot;
  };

  // The Page and exact clean /pair URL a passed app.session pair or reuse left; another Page, URL or a failed step ends it.
  let paired: { page: Page; url: string } | undefined;
  const onPair = () => {
    if (paired?.page !== context.page || paired.url !== context.page.url()) paired = undefined;
    return paired !== undefined;
  };

  const execute = async (step: number, node: string, input: unknown) => {
    const definition = nodes.get(node);
    const startedAt = Date.now();
    let result, error: string | undefined;
    try {
      signal.throwIfAborted();
      if (!definition?.inputSchema) throw new Error(`${node} is not loaded`);
      input = definition.inputSchema.parse(input);
      result = await definition.execute({ input, context, signal } as never);
      if (DB.has(node) && (result?.data as { skipped?: boolean } | undefined)?.skipped) throw new Error(`${node} skipped the database`);
    } catch (caught) {
      error = message(caught);
    }
    const endedAt = Date.now();
    const kind = `${node} ${String((input as { action?: unknown }).action)}`;
    const pairing = kind === 'app.session pair' || kind === 'app.session reuse';
    const onPairing = error === undefined && (pairing || (AFTER_PAIR.includes(kind) && onPair()));
    let shot;
    try {
      shot = await show(step, step, undefined, onPairing);
    } catch (caught) {
      // A failed step keeps its own error; a passed one without evidence fails.
      error ??= `no evidence: ${message(caught)}`;
    }
    const url = context.page.url();
    paired = onPairing && shot && url === `${new URL(url).origin}/pair` ? { page: context.page, url } : undefined;
    const status = error === undefined ? 'passed' : 'failed';
    // The bare node name, as the SDK stores it: views.ts nodeOf reads it; the input stays in summary.json below.
    run.steps!.push({ name: node, status, startedAt, endedAt, durationMs: endedAt - startedAt, ...(error ? { error } : {}) });
    const uiContext = shot && { screenshot: { storage: 'file', path: './screenshots/' + shot.file, capturedAt: shot.capturedAt } };
    steps.push({ node, input, status, startedAt, endedAt, ...(uiContext ? { uiContext } : {}) });
    writeFileSync(join(root, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
    // A new Error without cause: Playwright's messages can quote the pairing link.
    if (error !== undefined) throw new Error(error);
    return result;
  };

  // Step 0 and beforeAll run the same line.
  const [first, firstInput] = login === false ? ['app.browser', { action: 'route', path: '/sign-in' }] : ['app.pairLogin', { ...login }];
  const signedIn = await execute(0, first, firstInput);
  run.commit = (signedIn?.data as { commit?: string } | undefined)?.commit;

  const action = ({ node, original }: Line) => (node === 'app.browser' || node === 'app.session' ? String(original.action) : node);
  const recorded: Line[] = [];
  let finished = false;
  let looks = 0;
  for await (const line of lines) {
    signal.throwIfAborted();
    const text = line.trim();
    if (!text) continue;
    if (text === 'finish') {
      finished = true;
      break;
    }
    // A fresh screenshot and labels of the screen as it is now, e.g. still loading: no step, nothing in the YAML.
    if (text === 'look') {
      looks++;
      await show(recorded.length, `look-${looks}`, looks, onPair()).catch((caught) => {
        throw new Error(`look ${looks}: ${message(caught)}`);
      });
      continue;
    }
    const { node, original } = parseLine(text);
    const { text: shown, ...rest } = original;
    const change = recorded.filter((line) => CHANGES.includes(action(line))).at(-1);
    const wrong = node === 'app.browser' && ['text', 'once'].includes(String(original.action)) && shown === WRONG_SIGN_IN &&
      change?.node === 'app.signIn' && change.original.attempt === 'wrong';
    await execute(recorded.length + 1, node, wrong ? { ...(resolve(rest, qaId) as object), text: shown } : resolve(original, qaId));
    recorded.push({ node, original });
  }
  signal.throwIfAborted();
  if (!finished) throw new Error('the input ended without a finish line');

  const lastChange = recorded.map((line) => CHANGES.includes(action(line))).lastIndexOf(true);
  const finalSteps = recorded.slice(lastChange + 1);
  const db = recorded.some((line) => DB.has(line.node));
  // Without any database check, only an Aplicație case with a final session assert passes; any database check keeps every rule below.
  const uiOnly = !db && placement?.zone === UI_ONLY_ZONE && finalSteps.some((line) => line.node === 'app.session' && action(line) === 'assert');
  const assertHint = !db && placement?.zone === UI_ONLY_ZONE ? `; or, in zone ${UI_ONLY_ZONE} with no database check, a app.session assert after the last change` : '';
  if (placement && CUBE_ZONES.includes(placement.zone) && !recorded.some((line) => action(line) === 'open'))
    throw new Error(`finish needs at least one app.browser open on a cube in zone ${placement.zone}`);
  if (!uiOnly && !recorded.some((line) => NAVIGATION.includes(action(line))))
    throw new Error(`finish needs at least one app.browser open or route${assertHint}`);
  if (!finalSteps.some((line) => CHECKS.includes(action(line))))
    throw new Error('finish needs a visible, text, value, once or download check after the last change or navigation; hidden alone does not count, nor at alone');
  if (!uiOnly && !finalSteps.some((line) => DB.has(line.node)))
    throw new Error(`finish needs at least one database check after the last change or navigation${assertHint}`);
  // An absent row proves a deletion only if a check saw that same row before the change.
  const seen = recorded.slice(0, lastChange).filter((line) => SEEN.has(line.node));
  for (const { node, original } of finalSteps) {
    if (node === 'app.dbRowAbsent' && !seen.some((line) => line.original.cube === original.cube && isDeepStrictEqual(line.original.match, original.match)))
      throw new Error(`finish needs a app.dbRowExists or app.dbFieldEmpty before the last change on the row a final app.dbRowAbsent checks: ${original.cube} ${JSON.stringify(original.match)}`);
  }
  return stringify({
    beforeAll: [{ [first]: firstInput }],
    cases: [{
      name: run.title,
      tags: ['live', ...(uiOnly ? ['ui-only'] : []), ...(placement ? [`zona:${placement.zone}`, `grup:${placement.group}`] : [])],
      steps: recorded.map(({ node, original }) => ({ [node]: original })),
    }],
  });
}
