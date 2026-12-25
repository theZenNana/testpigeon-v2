// A live recording: sign in, then run each JSON line on the page at once, save a screenshot and the redacted ARIA
// snapshot after every step, and return the case YAML only when `finish` passes. The first failure throws.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from '@midscene/test';
import type { Page } from 'playwright';
import { stringify } from 'yaml';
import { guardLoading } from '../nodes/load-policy.ts';
import { BROWSER_GROUPS } from './categories.ts';
import { loadPack } from './pack.ts';
import {
  afterEvidence, beforeEvidence, captureOf, checkStart, mayFinish, readLine, readOptions, refusesEntry, stepOf, takesWrongText, type Step,
} from './rattle-record.ts';
import { redact, redactFull } from './result.ts';
import type { Placement, Run } from './store.ts';

// Which lines, steps, screens and endings a recording takes is Rattle's to say: rattle/rules/10-record and 06-redact.
// The line break between /pair's public link and its href, which Playwright writes on the next line, indented as its
// child: redactFull would take `password":` and that line's `-` for a secret. Page text never holds a raw line break.
const SIGN_IN_LINK = /(?<=^ *- link "Sign in with a password":)\n(?= +- \/url: \/sign-in$)/m;
const EMAIL = z.string().email();
const OPTIONS = 'options are --zone <zone> --group <group>, and at most one of --role reader|admin, --account <email> or --no-pair, each once with its value';
const PLACEMENT = `placement is --zone <zone> --group <group>, each once, a pair of ${JSON.stringify(BROWSER_GROUPS)}`;
const NODES = 'app.browser, app.reload, app.session, app.signIn, app.dbRowExists, app.dbRowAbsent, app.dbFieldEmpty';

type Login = { role?: 'admin' | 'reader'; account?: string } | false;
type Line = { node: string; original: Record<string, unknown>; step: Step };
// dom is cut at 6000 characters; domPath holds the full labels. look is set only on a `look` line.
type Info = { step: number; look?: number; screenshot: string; dom: string; domPath: string };

// The pack's Nodes that need no model, loaded on first use: scripts/record.ts refuses a .env before the pack's project
// can load it. A line still names only one that Rattle takes. Tests swap them here; app.pairLogin calls Docker directly.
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
    if (refusesEntry(value, false)) refuse();
    // A function replacer: a string one would read $& or $$ in qaId as patterns.
    return value.replaceAll('${qaId}', () => qaId);
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, qaId));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (refusesEntry(key, true)) refuse();
    return [key, resolve(child, qaId)];
  }));
}

// Rattle says from its address whether a screen may be saved; one whose labels hold a secret shape is not. Password values
// are masked in the labels and the image.
async function captureOnce(page: Page, records: string, label: number | string, pairing = false) {
  const url = new URL(page.url());
  const capture = captureOf(url, pairing);
  // Not quoted: a longer pairing path can hold the link.
  if (capture === 'LongPairing') throw new Error('a pairing path other than /pair is never saved');
  if (capture !== 'Save') throw new Error(`${url.pathname} is a pairing or key screen, never saved`);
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

// The answer names places among the arguments; here they become their texts again.
function readArgs(args: string[]) {
  const answer = readOptions(args.map((text) => ({ text, isEmail: EMAIL.safeParse(text).success })), BROWSER_GROUPS);
  if (answer.tag !== 'Accepted') return { flaw: answer.tag };
  const { placement: at, login: way } = answer.value;
  const placement: Placement | undefined = at ? { zone: args[Number(at.zone)], group: args[Number(at.group)] } : undefined;
  let login: Login | undefined;
  if (way?.tag === 'Unpaired') login = false;
  else if (way?.tag === 'Account') login = { account: args[Number(way.value)] };
  else if (way) login = { role: way.tag === 'Admin' ? 'admin' : 'reader' };
  return { placement, login };
}

// The optional end of scripts/record.ts: none, or --zone and --group once each in any order, an exact BROWSER_GROUPS pair.
export function parseRecordingPlacement(args: string[]): Placement | undefined {
  const { flaw, placement, login } = readArgs(args);
  if (flaw || login !== undefined) throw new Error(PLACEMENT);
  return placement;
}

// The whole optional end of scripts/record.ts, flags in any order: the placement, and at most one of --role, --account or
// --no-pair. No error quotes an argument.
export function parseRecordingOptions(extra: string[]): { placement?: Placement; login?: Login } {
  const { flaw, placement, login } = readArgs(extra);
  if (flaw) throw new Error(flaw === 'BadPlacement' ? PLACEMENT : OPTIONS);
  return { ...(placement ? { placement } : {}), ...(login === undefined ? {} : { login }) };
}

// What a refused end of a recording still needs, in words.
function unfinished(end: Exclude<ReturnType<typeof mayFinish>, { tag: 'Publish' }>, zone: string | undefined, recorded: readonly Line[]): string {
  const hint = 'value' in end && end.value === true ? `; or, in zone ${zone} with no database check, a app.session assert after the last change` : '';
  switch (end.tag) {
    case 'NoFinishLine': return 'the input ended without a finish line';
    case 'NoCube': return `finish needs at least one app.browser open on a cube in zone ${zone}`;
    case 'NoNavigation': return `finish needs at least one app.browser open or route${hint}`;
    case 'NoCheck':
      return 'finish needs a visible, text, value, once or download check after the last change or navigation; hidden alone does not count, nor at alone';
    case 'NoDatabase': return `finish needs at least one database check after the last change or navigation${hint}`;
    case 'UnseenRow': {
      const { cube, match } = recorded[Number(end.value)].original;
      return `finish needs a app.dbRowExists or app.dbFieldEmpty before the last change on the row a final app.dbRowAbsent checks: ${cube} ${JSON.stringify(match)}`;
    }
  }
}

export async function recordSession(options: {
  context: { page: Page; startedAt: Date }; run: Run; runDir: string; qaId: string; signal: AbortSignal; lines: AsyncIterable<string>; notify: (info: Info) => void;
  // Undefined signs in as app.pairLogin {} does; false opens /sign-in without pairing.
  placement?: Placement; login?: Login; onStepPending?: (pending: boolean) => void;
}): Promise<string> {
  const { context, run, runDir, qaId, signal, lines, notify, placement, login, onStepPending } = options;
  const refused = checkStart(run.midsceneId, process.env.MSQA_VERIFY_DB === 'false', run.verifyDb);
  if (refused) throw new Error({ BadId: 'the run has no valid midsceneId', NoDatabase: 'a recording needs the database checks on' }[refused]);
  // Rattle has refused a run without an id.
  const root = join(runDir, 'test-results', run.midsceneId!);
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

  const execute = async (step: number, node: string, input: Record<string, unknown>) => {
    onStepPending?.(true);
    const definition = nodes.get(node);
    const startedAt = Date.now();
    let result, error: string | undefined;
    try {
      signal.throwIfAborted();
      if (!definition?.inputSchema) throw new Error(`${node} is not loaded`);
      input = definition.inputSchema.parse(input) as Record<string, unknown>;
      result = await definition.execute({ input, context, signal } as never);
    } catch (caught) {
      error = message(caught);
    }
    const endedAt = Date.now();
    const { flaw, may_stay } = beforeEvidence({
      step: stepOf(node, input), hasError: error !== undefined,
      isSkipped: !!(result?.data as { skipped?: boolean } | undefined)?.skipped, wasOnPair: onPair(),
    });
    if (flaw === 'SkippedDatabase') error = `${node} skipped the database`;
    let shot, unsaved = '';
    try {
      shot = await show(step, step, undefined, may_stay);
    } catch (caught) {
      unsaved = message(caught);
    }
    const url = context.page.url();
    const { outcome, is_on_pair } = afterEvidence({
      has_flaw: flaw !== null, has_shot: shot !== undefined, may_stay, is_clean_pair: URL.canParse(url) && url === `${new URL(url).origin}/pair`,
    });
    if (outcome === 'NoEvidence') error = `no evidence: ${unsaved}`;
    paired = is_on_pair ? { page: context.page, url } : undefined;
    const status = outcome === 'Passed' ? 'passed' : 'failed';
    // The bare node name, as the SDK stores it: views.ts nodeOf reads it; the input stays in summary.json below.
    run.steps!.push({ name: node, status, startedAt, endedAt, durationMs: endedAt - startedAt, ...(error ? { error } : {}) });
    const uiContext = shot && { screenshot: { storage: 'file', path: './screenshots/' + shot.file, capturedAt: shot.capturedAt } };
    steps.push({ node, input, status, startedAt, endedAt, ...(uiContext ? { uiContext } : {}) });
    writeFileSync(join(root, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
    onStepPending?.(false);
    // A new Error without cause: Playwright's messages can quote the pairing link.
    if (outcome !== 'Passed') throw new Error(error);
    return result;
  };

  // Step 0 and beforeAll run the same line.
  const [first, firstInput] = login === false ? ['app.browser', { action: 'route', path: '/sign-in' }] : ['app.pairLogin', { ...login }];
  const signedIn = await execute(0, first, firstInput);
  run.commit = (signedIn?.data as { commit?: string } | undefined)?.commit;

  const recorded: Line[] = [];
  let finished = false;
  let looks = 0;
  for await (const line of lines) {
    signal.throwIfAborted();
    const { kind, node, original } = readLine(line);
    if (kind === 'Skip') continue;
    if (kind === 'Finish') {
      finished = true;
      break;
    }
    // A fresh screenshot and labels of the screen as it is now, e.g. still loading: no step, nothing in the YAML.
    if (kind === 'Look') {
      looks++;
      await show(recorded.length, `look-${looks}`, looks, onPair()).catch((caught) => {
        throw new Error(`look ${looks}: ${message(caught)}`);
      });
      continue;
    }
    // Not quoted: the line can hold what the check refuses.
    if (kind !== 'Step') throw new Error(`a step is one JSON line {"<node>": {...}}, the node one of ${NODES}, or finish`);
    const step = stepOf(node, original);
    const { text: shown, ...rest } = original;
    // The one text with a refused word that a step may hold.
    const wrong = typeof shown === 'string' && takesWrongText(step, shown, recorded.map((line) => line.step));
    const input = resolve(wrong ? rest : original, qaId) as Record<string, unknown>;
    await execute(recorded.length + 1, node, wrong ? { ...input, text: shown } : input);
    recorded.push({ node, original, step });
  }
  signal.throwIfAborted();

  const end = mayFinish(finished, placement?.zone, recorded.map((line) => line.step));
  if (end.tag !== 'Publish') throw new Error(unfinished(end, placement?.zone, recorded));
  const uiOnly = end.value;
  return stringify({
    beforeAll: [{ [first]: firstInput }],
    cases: [{
      name: run.title,
      tags: ['live', ...(uiOnly ? ['ui-only'] : []), ...(placement ? [`zona:${placement.zone}`, `grup:${placement.group}`] : [])],
      steps: recorded.map(({ node, original }) => ({ [node]: original })),
    }],
  });
}
