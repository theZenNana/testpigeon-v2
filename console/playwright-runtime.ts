// Runs one Playwright-only case without Midscene's runner, Agent or model, from the Playwright Test spec playwrightSpec
// writes: the case file checked as runner.ts does, its plan from playwright-plan.ts, the setups and teardowns of
// the pack's midscene.config.ts and its playwrightNodes. Under MIDSCENE_RUN_DIR it writes test-results/<runId>/{summary,steps}.json,
// a summary v3 that result.ts reads; never a success that did not happen. runId is playwright-<uuid>, new per run:
// result.ts makes it the midsceneId, unique in the store, as the live- prefix is for a recording. The steps carry their
// input and summary without secrets; the screenshots go to records/, as Midscene's do, so screenshots.ts and steps.ts read both.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineNode } from '@midscene/test';
import { javascriptInputSchema, recordToReportInputSchema } from '@midscene/test/midscene';
import { gotoUrlInputSchema } from '@midscene/web/playwright/test';
import type { Page } from 'playwright';
import { guardLoading } from '../nodes/load-policy.ts';
import { loadPack, PACK } from './pack.ts';
import { captureOf } from './rattle-record.ts';
import { askShowsSecret } from './rattle-redact.ts';
import { askFilledText, askPlaywrightEnd, askPlaywrightNodes, askPlaywrightStart, askStepEnd, askStepRuns } from './rattle-result.ts';
import { canonicalNode, redact, redactFull } from './result.ts';
import { checkCase } from './runner.ts';

type Capture = { screenshot: { storage: 'file'; path: string; capturedAt: number } };
type Step = { phase: string; node: string; status: 'success' | 'failed' | 'skipped'; startedAt?: string; endedAt?: string;
  durationMs?: number; error?: { message: string }; input?: unknown; output?: { summary?: string; data?: { commit: string } }; uiContext?: Capture };

// The words of a name, with a space between them: apiToken, api_token and API-token are all `api token`.
const wordsOf = (name: string) => name.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
  .toLowerCase().split(/[^\p{L}]+/u).filter(Boolean).join(' ');
// Whole words where the letters are common in others: `pin` is in Shipping and `secret` in secretary.
const SECRET_WORD = new RegExp([
  'password|passwd|passphrase|credential|authorization|apikey|sessionid|privatekey|accesskey',
  '(?:token|secret|cookie|jwt)s?(?= |$)',
  '(?:^| )(?:pin|otp|pwd|bearer|(?:api|access|private) key|session id|one time code)s?(?= |$)',
].join('|'));
const isSecretWord = (name: string) => SECRET_WORD.test(wordsOf(name));
/** A field on the screen called only `Key` holds one too; a key of the input called `key` is on the keyboard. */
const isSecretField = (label: unknown) => typeof label === 'string' && (isSecretWord(label) || / keys? /.test(` ${wordsOf(label)} `));

/** Of one text. Far below the 800,000 units Rattle takes. */
const MAX_TEXT = 16_000;
const SECRET_PATH = /(\/|%2F)(pair|reset-password|invite)(\/|%2F)[^\s"'<>]+/gi;
const SECRET_LABEL = /\b(pin|otp|one[- ]time[- ]code|api[\s_-]?key)(\s*[:=]\s*["']?)[^\s"',;]+/gi;
const JSON_FIELD = /"([^"\\]{1,100})"\s*:\s*(?:"(?:[^"\\]|\\.)*"|[^\s,}\]]+)/g;

// Cut at a space, so that no half of a secret is left without the shape Rattle knows it by. Then what Rattle does not mask:
// links that sign in, codes after their label and the secret fields of quoted JSON.
function scrub(text: string, maxChars = MAX_TEXT): string {
  const end = Math.max(text.lastIndexOf(' ', maxChars), text.lastIndexOf('\n', maxChars), 0);
  return (text.length > maxChars ? text.slice(0, end) + '…' : text)
    .replace(SECRET_PATH, '$1$2$3[redacted]')
    .replace(SECRET_LABEL, '$1$2[redacted]')
    .replace(JSON_FIELD, (field, key: string) => (isSecretWord(key) ? `"${key}":"[redacted]"` : field));
}

/** For what is only shown: undefined, never the raw text and never an error, when it cannot be masked. */
export function safeRedact(text: string, maxChars = MAX_TEXT): string | undefined {
  try {
    return redactFull(scrub(text, maxChars));
  } catch {
    return undefined;
  }
}

// Never empty: an empty message would let a failure pass without error. secrets: those of the step's input, which an error may quote.
function message(error: unknown, secrets: readonly string[] = []): string {
  let text = String((error instanceof Error ? error.message : error) ?? '');
  // Short secrets are masked when quoted or assigned ("123", '123', `123`, =123, : 123) so they do not eat parts of words.
  const forms = secrets.filter(Boolean).flatMap((secret) => {
    const json = JSON.stringify(secret);
    return secret.length < 4 ? [json, `'${secret}'`, `\`${secret}\``] : [secret, json.slice(1, -1)];
  });
  for (const form of forms.sort((a, b) => b.length - a.length)) text = text.replaceAll(form, '[redacted]');
  for (const secret of secrets.filter((value) => value.length > 0 && value.length < 4)) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`([:=]\\s*)${escaped}(?![A-Za-z0-9_])`, 'g'), '$1[redacted]');
  }
  return redact(scrub(text)) || 'failed without an error message';
}

// Midscene's own Nodes that need no model, on the active page (a pack Node may switch it), with Midscene's input schemas.
const builtIns = (baseUrl: string) => [
  defineNode({
    name: 'javascript',
    inputSchema: javascriptInputSchema,
    async execute({ input, context }) {
      await (context as { page: Page }).page.evaluate(input.script);
    },
  }),
  defineNode({
    name: 'gotoUrl',
    inputSchema: gotoUrlInputSchema,
    async execute({ input, context }) {
      const { origin } = new URL(baseUrl);
      const url = new URL(input.url, baseUrl);
      if (url.origin !== origin) throw new Error(`gotoUrl stays on the test origin ${origin}`);
      // networkidle0 and networkidle2 are Puppeteer's; Playwright refuses them itself.
      await (context as { page: Page }).page.goto(url.href, { waitUntil: input.waitUntil as 'load', timeout: input.timeoutMs });
    },
  }),
  // A note for Midscene's HTML report, which this run does not write.
  defineNode({ name: 'recordToReport', inputSchema: recordToReportInputSchema, execute() {} }),
];

// ${qaId} and ${baseUrl} in values at any depth; any other ${...} or ${{ENV}} refuses the case, as Midscene does.
function resolve(value: unknown, vars: { qaId: string; baseUrl: string }): unknown {
  if (typeof value === 'string') {
    const out = askFilledText(value, vars);
    if (out === undefined) throw new Error('a step uses a variable other than ${qaId} and ${baseUrl}');
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, vars));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child, vars)]));
}

const leaves = (value: unknown): string[] =>
  value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : typeof value === 'string' || typeof value === 'number' ? [String(value)] : [];

/** Of one input, as JSON: the page of the run masks it again, whole. */
const MAX_SHOWN = 64_000;
type Shown = { input?: unknown; hadSecret: boolean; secrets: string[] };

/** What steps.json may say a step was asked to do. hadSecret: something was left out, so the step's own words may repeat it. */
export function shownInput(node: string, input: Record<string, unknown>, baseUrl: string): Shown {
  const shown: Shown = { hadSecret: false, secrets: [] };
  const hide = (value: unknown) => {
    shown.hadSecret = true;
    shown.secrets.push(...leaves(value));
    return '[redacted]';
  };
  const text = (value: string) => {
    const safe = safeRedact(value);
    if (safe !== value) shown.hadSecret = true;
    return safe;
  };
  // Without the query, the fragment and what follows a page that signs in: those are the link itself.
  const address = (value: string) => {
    const [path] = value.split(/[?#]/);
    if (path !== value) hide(value.slice(path.length));
    const page = path.replace(/\/(pair|reset-password|sign-in|auth|invite)\/.*$/is, '/$1');
    if (page !== path) shown.hadSecret = true;
    return text(page);
  };
  // The value under a secret's key, or beside the name of a secret field ({ name: 'Password', value }), is dropped.
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const { name, label, field, placeholder } = value as Record<string, unknown>;
    const isSecret = [name, label, field, placeholder].some(isSecretField);
    return Object.fromEntries(Object.entries(value).map(([key, child]) =>
      [key, isSecretWord(key) || (isSecret && ['value', 'text'].includes(key)) ? hide(child) : clean(child)]));
  };
  // All of it is cleaned, so that a secret beside the fields shown is known too. A text left out counts as one.
  const pick = (...keys: string[]) => {
    const safe = clean(input) as Record<string, unknown>;
    if (Object.entries(input).some(([key, value]) => !keys.includes(key) && typeof value !== 'number' && leaves(value).length)) shown.hadSecret = true;
    return Object.fromEntries(keys.filter((key) => input[key] !== undefined)
      .map((key) => [key, key === 'path' && typeof input.path === 'string' ? address(input.path) : safe[key]]));
  };
  const read = (): unknown => {
    if (node === 'javascript') return undefined;
    if (node === 'gotoUrl') {
      const url = new URL(String(input.url), baseUrl);
      return { url: address(url.origin + url.pathname + url.search + url.hash) };
    }
    if (node === 'recordToReport') return pick('title');
    if (node.endsWith('.signIn')) return typeof input.attempt === 'string' ? pick('attempt') : pick();
    if (node.endsWith('.pairLogin')) return pick('role');
    if (node.endsWith('.session')) return pick('action', 'to', 'state', 'role');
    switch (canonicalNode(node)) {
      case 'app.browser': return pick('action', 'cube', 'path', 'role', 'name', 'key', 'text', 'cell', 'extension', 'value');
      case 'app.dbRowExists': case 'app.dbRowAbsent': case 'app.dbFieldEmpty': return pick('cube', 'field', 'match');
      default: return clean(input);
    }
  };
  try {
    const safe = read();
    if (safe !== undefined && JSON.stringify(safe).length <= MAX_SHOWN) return { ...shown, input: safe };
  } catch {
    // A URL that cannot be read, or an input nested too deep: the step runs, and steps.json does not say with what.
  }
  return { ...shown, hadSecret: true };
}

type Result = { summary?: unknown; data?: { skipped?: unknown; commit?: unknown; count?: unknown } } | undefined;
/** What steps.json may say a passed step did. A pack's own words may quote its input, and the rest of data may hold rows. */
export function shownSummary(node: string, result: Result, { input, hadSecret }: Shown): string | undefined {
  if (node.endsWith('.pairLogin')) return 'Signed in';
  const { cube, field } = (input ?? {}) as Record<string, unknown>;
  const where = typeof cube === 'string' ? cube : 'the database';
  const count = result?.data?.count;
  switch (canonicalNode(node)) {
    case 'app.dbRowExists': return Number.isSafeInteger(count) ? `${count} row(s) in ${where}` : `passed for ${where}`;
    case 'app.dbRowAbsent': return `no row in ${where}`;
    case 'app.dbFieldEmpty': return `${typeof field === 'string' ? field : 'the field'} is empty in ${where}`;
    default: return hadSecret || typeof result?.summary !== 'string' ? undefined : safeRedact(result.summary.trim()) || undefined;
  }
}

// The cases about API keys, which are never filmed either.
const SENSITIVE_CASE = /api-keys|(?:^|\/)31-/;
// What a passed step shows on the screen. Filling a form is seen at the step that follows. So is pairing: the app still loads
// when it ends, and the first image is the poster of the film.
const VISUAL = /^(?:gotoUrl|javascript|.+\.(?:reload|session|portal|signIn|browser))$/;
const isVisual = (node: string, input: Record<string, unknown>) => VISUAL.test(node) && !(node.endsWith('.browser') && input.action === 'fill');
const BLANK = /^(?:(?:loading|pairing)(?:\s[\w\s]{0,40})?(?:\.{1,3}|…)?)?$/i;
const BUSY = '[role=progressbar]:visible, [aria-busy=true]:visible';
/** A busy page with less text than this is still loading. */
const BUSY_TEXT = 60;
const SECRET_INPUTS = ['input[type=password]', 'input[autocomplete=one-time-code]',
  ...['token', 'secret', 'pin', 'otp', 'key'].map((name) => `input[name*=${name} i]`)].map((input) => input + ':visible').join(', ');
const EDITABLE = 'input:visible, textarea:visible, [contenteditable]:not([contenteditable=false]):visible';
const SECRET_TEXT = /\bkey\s+created\b|\bapi[\s_-]?key(?:\s*[:=]\s*\S+|\s+(?=[A-Z0-9_-]{4,}\b|\S*\d\S*)\S+)|\/(?:pair|reset-password)\/[^\s"'<>]+|\b(?:pin|otp|one[- ]time[- ]code)(?:\s*[:=]\s*\S+|\s+\d{3,})/i;
/** A page that hangs must not hold the run. */
const CAPTURE_MS = 8000;
/** Of passed steps. A failed step and the end of the case are captured past it too. */
const MAX_IMAGES = 50;

const textOf = (page: Page) => page.evaluate(() => (document.body?.innerText ?? '').trim());

async function showsSecret(page: Page): Promise<boolean> {
  if (await page.locator(SECRET_INPUTS).count()) return true;
  const labels = await page.locator('body').ariaSnapshot({ timeout: 5000 });
  return SECRET_TEXT.test(labels) || SECRET_TEXT.test(await textOf(page))
    || [...labels.matchAll(/textbox "((?:[^"\\]|\\.)*)"/g)].some(([, name]) => isSecretWord(name)) || askShowsSecret(labels);
}

// The screen as JPEG, or undefined when it may hold a secret or, after a passed step, has nothing on it yet.
async function shoot(page: Page, isFailed: boolean): Promise<Buffer | undefined> {
  if (page.isClosed() || !URL.canParse(page.url())) return undefined;
  const url = new URL(page.url());
  if (!['http:', 'https:'].includes(url.protocol) || /^\/(?:sign-in|reset-password)(?:\/|$)/i.test(url.pathname) || captureOf(url, false) !== 'Save') return undefined;
  if (!isFailed) {
    const text = await textOf(page);
    if (BLANK.test(text) || (text.length < BUSY_TEXT && await page.locator(BUSY).count())) return undefined;
  }
  if (await showsSecret(page)) return undefined;
  const image = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 5000, mask: [page.locator(EDITABLE)] });
  // Another address is another screen, which nobody checked; the same address may have changed what it shows meanwhile.
  return page.url() === url.href && !await showsSecret(page) ? image : undefined;
}

/** `pack` holds the case at `path`; tests pass a folder of their own. */
export async function runPlaywright(path: string, hash: string, pack = PACK): Promise<void> {
  // checkCase also refuses a .env in the pack or at the root of the checkout, which the pack's project loads.
  checkCase(pack, path, hash);
  // The plan comes from these bytes, hashed again: the file may change after checkCase read it.
  const bytes = readFileSync(join(pack, path));
  const { playwrightPlan } = await import('./playwright-plan.ts');
  const plan = playwrightPlan(path, bytes.toString('utf8'));
  const unfit = askPlaywrightStart({
    hash: createHash('sha256').update(bytes).digest('hex'), queuedHash: hash, verifyDb: process.env.MSQA_VERIFY_DB, steps: plan?.steps.length ?? 0,
  });
  if (unfit || !plan) {
    throw new Error({
      Changed: `${path} changed since it was queued`,
      DatabaseOff: 'a Playwright run needs the database checks on',
      NoSteps: `${path} is not a Playwright case with steps`,
    }[unfit ?? 'NoSteps']);
  }

  const config = await loadPack();
  // The target is the pack's: ${baseUrl} of its project, as Midscene resolves it in the same case.
  const declared: unknown = config.default.projects?.[0]?.variables?.baseUrl;
  const baseUrl = typeof declared === 'string' ? declared : '';
  const nodes = new Map([...config.playwrightNodes, ...builtIns(baseUrl)].map(guardLoading).map((node) => [node.name, node]));
  const flaw = askPlaywrightNodes(typeof declared === 'string', plan.steps.map(({ node }) => nodes.get(node)?.inputSchema !== undefined));
  if (flaw?.tag === 'NoBaseUrl') throw new Error("the pack's project declares no baseUrl variable");
  if (flaw) throw new Error(`step ${flaw.at + 1}: ${plan.steps[flaw.at].node} is not a Playwright Node`);
  const vars = { qaId: randomUUID().slice(0, 8), baseUrl };
  // Every input checked before the browser starts: a bad step never runs after the ones that wrote data.
  const steps = plan.steps.map(({ phase, node, input }) => {
    const definition = nodes.get(node)!;
    return { phase, node, definition, input: definition.inputSchema!.parse(resolve(input, vars)) };
  });

  // A case step's phase is `steps` in Midscene's results, as result.ts reads them.
  const shown = steps.map(({ node, input }) => shownInput(node, input as Record<string, unknown>, baseUrl));
  const results: Step[] = steps.map(({ phase, node }, i) => ({ phase: phase === 'case' ? 'steps' : phase, node, status: 'skipped', input: shown[i].input }));
  const runDir = process.env.MIDSCENE_RUN_DIR;
  const images = new Map<string, Buffer>();
  const captures: Capture[] = [];
  const errors: string[] = [];
  // The first setup or teardown error, as opposed to a failed step.
  let infrastructure: string | undefined;
  const broken: unknown[] = [];
  const stop = new AbortController();
  const onSignal = (name: NodeJS.Signals) => stop.abort(new Error(name));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(config.default.test!.testTimeout!)]);
  // Never throws: a missing screenshot fails no step. A stopped run has only the grace period, which its teardowns need.
  const capture = async (context: unknown, isFailed: boolean): Promise<Capture | undefined> => {
    if (!runDir || SENSITIVE_CASE.test(path) || stop.signal.aborted) return undefined;
    try {
      const { page } = context as { page?: Page };
      const image = page && await Promise.race([shoot(page, isFailed), sleep(CAPTURE_MS, undefined, { ref: false })]);
      if (!image) return undefined;
      const file = createHash('sha256').update(image).digest('hex') + '.jpeg';
      images.set(file, image);
      const taken: Capture = { screenshot: { storage: 'file', path: './screenshots/' + file, capturedAt: Date.now() } };
      captures.push(taken);
      return taken;
    } catch {
      return undefined;
    }
  };
  const teardowns: (() => unknown)[] = [];
  // midscene.config.ts's setups read only env, signal, projectContext, file.sourcePath and onTeardown.
  const scope = { project: undefined as never, env: process.env, signal };
  const startedAt = new Date();
  try {
    const projectContext = await config.setup.setup({ ...scope, onTeardown: (fn) => teardowns.push(() => fn({} as never)) });
    const context = await config.fileSetup.setup({
      ...scope, projectContext, file: { documentId: path, documentRunId: path, sourcePath: path }, onTeardown: (fn) => teardowns.push(fn),
    });
    const failed = new Set<string>();
    for (const [index, { phase, node, definition, input }] of steps.entries()) {
      if (!askStepRuns(phase, failed)) continue;
      const start = new Date();
      let result: Result;
      let thrown: { cause: unknown } | undefined;
      try {
        signal.throwIfAborted();
        result = await definition.execute({ input, context, signal } as never) as typeof result;
      } catch (cause) {
        thrown = { cause };
      }
      const end = new Date();
      const data = result?.data;
      const commit = typeof data?.commit === 'string' ? data.commit : undefined;
      const how = askStepEnd({ node: canonicalNode(node), hasThrown: thrown !== undefined, isSkipped: !!data?.skipped, commit });
      const error = how === 'Threw' ? message(thrown?.cause, shown[index].secrets) : how === 'SkippedDatabase' ? `${node} skipped the database` : undefined;
      // Only of a passed step: a check that did not read the database says nothing about its rows.
      const summary = error === undefined ? shownSummary(node, result, shown[index]) : undefined;
      const output: Step['output'] = { ...(summary ? { summary } : {}), ...(how === 'PassedOnCommit' && commit !== undefined ? { data: { commit } } : {}) };
      if (error !== undefined) {
        failed.add(phase);
        errors.push(error);
      }
      results[index] = { ...results[index], status: error === undefined ? 'success' : 'failed', startedAt: start.toISOString(),
        endedAt: end.toISOString(), durationMs: end.getTime() - start.getTime(),
        ...(Object.keys(output).length ? { output } : {}), ...(error === undefined ? {} : { error: { message: error } }) };
      // The end of the case too, before afterAll cleans up.
      const isNeeded = error !== undefined || (phase === 'case' && steps[index + 1]?.phase !== 'case');
      if (isNeeded || (images.size < MAX_IMAGES && isVisual(node, input as Record<string, unknown>))) {
        const uiContext = await capture(context, error !== undefined);
        if (uiContext) results[index].uiContext = uiContext;
      }
    }
  } catch (caught) {
    infrastructure = message(caught);
    errors.push(infrastructure);
  } finally {
    // Last registered first: the file's teardowns, B's sessions before A's context and its video, then the browser.
    for (const teardown of teardowns.reverse()) {
      try {
        await teardown();
      } catch (caught) {
        broken.push(caught);
      }
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  const hasSetupError = infrastructure !== undefined;
  // Worded only now: a call to Rattle that fails must not keep a teardown from running.
  for (const caught of broken) {
    const error = message(caught);
    infrastructure ??= error;
    errors.push(error);
  }
  const ended = askPlaywrightEnd(results.map((step) => step.status), hasSetupError, broken.length);

  if (runDir) {
    try {
      const endedAt = new Date();
      const status = ended.isSuccess ? 'success' : 'failed';
      const runId = 'playwright-' + randomUUID();
      // Each folder is checked before anything goes in it: a link in its place would take the result out of the run.
      const folder = (...parts: string[]) => {
        const path = join(runDir, ...parts);
        mkdirSync(path, { recursive: true, mode: 0o700 });
        if (realpathSync(path) !== join(realpathSync(runDir), ...parts)) throw new Error(`${parts.join('/')} is reached through a link`);
        return path;
      };
      folder('test-results');
      const dir = folder('test-results', runId);
      // wx: never replaces a result already there, nor follows a link in its place.
      const write = (name: string, data: object) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      if (images.size) {
        try {
          folder('test-results', runId, 'records');
          const screenshots = folder('test-results', runId, 'records', 'screenshots');
          for (const [file, image] of images) writeFileSync(join(screenshots, file), image, { mode: 0o600, flag: 'wx' });
          // No `executions`: steps.ts would take them for Midscene's tasks.
          write('records/playwright.json', { captures });
        } catch (caught) {
          // All or none: no step points to an image that is not there.
          for (const step of results) delete step.uiContext;
          rmSync(join(dir, 'records'), { recursive: true, force: true });
          console.warn(`the screenshots were not saved: ${message(caught)}`);
        }
      }
      const outside = (phase: string) => results.filter((step) => step.phase === phase);
      // One file for both readers: result.ts takes the document's beforeAll and afterAll and the case's steps from it.
      write('steps.json', { beforeAll: outside('beforeAll'), steps: results.filter((step) => !['beforeAll', 'afterAll'].includes(step.phase)), afterAll: outside('afterAll') });
      write('summary.json', {
        schemaVersion: 3, runId, status, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(),
        durationMs: endedAt.getTime() - startedAt.getTime(),
        projects: [{
          documents: [{ sourcePath: path, resultFile: 'steps.json' }],
          cases: [{ name: plan.title, sourcePath: path, attempts: [{
            status, resultFile: 'steps.json', ...(ended.isInfrastructure ? { retryDecision: { reason: 'infrastructure-error' } } : {}),
          }] }],
          // result.ts reads only setupError, so a teardown error goes there too.
          ...(ended.isInfrastructure ? { lifecycle: { setupError: { message: infrastructure } } } : {}),
        }],
      });
    } catch (caught) {
      errors.push(`the result was not written: ${message(caught)}`);
    }
  }
  if (!ended.isSuccess || errors.length) throw new Error(errors.join('; '));
}
