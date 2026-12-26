// Runs one Playwright-only case without Midscene's runner, Agent or model, from the Playwright Test spec playwrightSpec
// writes: the case file checked as runner.ts does, its plan from playwright-plan.ts, the setups and teardowns of
// the pack's midscene.config.ts and its playwrightNodes. Under MIDSCENE_RUN_DIR it writes test-results/<runId>/{summary,steps}.json,
// a summary v3 that result.ts reads; never a success that did not happen. runId is playwright-<uuid>, new per run:
// result.ts makes it the midsceneId, unique in the store, as the live- prefix is for a recording. The steps carry their
// input and summary without secrets; the screenshots go to records/, as Midscene's do, so screenshots.ts and steps.ts read both.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

// Never empty: an empty message would let a failure pass without error.
const message = (error: unknown) =>
  redact(String((error instanceof Error ? error.message : error) ?? '')) || 'failed without an error message';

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

const SECRET_KEY = /password|passwd|secret|token|api[-_]?key|authorization|cookie|session[-_]?id|script/i;
const SECRET_NAME = /password|passwd|secret|token|key|pin|otp/i;

// Every text redacted. The value under a secret's key, or beside the name of a secret field ({ name: 'Password', value }), is dropped.
function sanitize(value: unknown): unknown {
  if (typeof value === 'string') return redactFull(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== 'object') return value;
  const isSecretField = 'name' in value && SECRET_NAME.test(String(value.name));
  return Object.fromEntries(Object.entries(value).map(([key, child]) =>
    [key, SECRET_KEY.test(key) || (isSecretField && key === 'value') ? '[redacted]' : sanitize(child)]));
}

/** What steps.json may say a step was asked to do. */
export function shownInput(node: string, input: Record<string, unknown>, baseUrl: string): unknown {
  if (node === 'javascript') return undefined;
  if (node === 'gotoUrl') {
    if (!URL.canParse(String(input.url), baseUrl)) return undefined;
    const url = new URL(String(input.url), baseUrl);
    // The rest of a longer pairing path is the link itself.
    return { url: redactFull(url.origin + (captureOf(url, false) === 'LongPairing' ? '/pair' : url.pathname)) };
  }
  return sanitize(node.endsWith('.signIn') ? { attempt: input.attempt } : input);
}

// The cases about API keys, which are never filmed either.
const SENSITIVE_CASE = /api-keys|(?:^|\/)31-/;
// What a passed step shows on the screen. Filling a form is seen at the step that follows.
const VISUAL = /^(?:gotoUrl|javascript|.+\.(?:reload|session|portal|pairLogin|signIn|browser))$/;
const isVisual = (node: string, input: Record<string, unknown>) => VISUAL.test(node) && !(node.endsWith('.browser') && input.action === 'fill');
const BLANK = /^(?:(?:loading|pairing)(?:\.{1,3}|…)?)?$/i;
const SECRET_INPUTS = 'input[type=password]:visible, input[autocomplete=one-time-code]:visible, input[name*=token i]:visible, input[name*=secret i]:visible';
/** A page that hangs must not hold the run. */
const CAPTURE_MS = 8000;
/** Of passed steps. A failed step and the end of the case are captured past it too. */
const MAX_IMAGES = 50;

// The screen as JPEG, or undefined when it may hold a secret or, after a passed step, has nothing on it yet.
async function shoot(page: Page, isFailed: boolean): Promise<Buffer | undefined> {
  if (page.isClosed() || !URL.canParse(page.url())) return undefined;
  const url = new URL(page.url());
  if (!['http:', 'https:'].includes(url.protocol) || /^\/(?:sign-in|reset-password)(?:\/|$)/i.test(url.pathname) || captureOf(url, false) !== 'Save') return undefined;
  if (!isFailed && BLANK.test(await page.evaluate(() => (document.body?.innerText ?? '').trim()))) return undefined;
  if (await page.locator(SECRET_INPUTS).count() || await page.getByRole('heading', { name: /^Key created:/ }).count()) return undefined;
  if (askShowsSecret(await page.locator('body').ariaSnapshot({ timeout: 5000 }))) return undefined;
  const image = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 5000, mask: [page.locator('input[type=password]')] });
  // Another address is another screen, which nobody checked.
  return page.url() === url.href ? image : undefined;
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
  const results: Step[] = steps.map(({ phase, node, input }) => ({
    phase: phase === 'case' ? 'steps' : phase, node, status: 'skipped', input: shownInput(node, input as Record<string, unknown>, baseUrl),
  }));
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
      let result: { summary?: unknown; data?: { skipped?: unknown; commit?: unknown } } | undefined;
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
      const error = how === 'Threw' ? message(thrown?.cause) : how === 'SkippedDatabase' ? `${node} skipped the database` : undefined;
      // Never the rest of data: it may hold rows.
      const summary = typeof result?.summary === 'string' ? redactFull(result.summary.trim()) : '';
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
      const dir = join(runDir, 'test-results', runId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // wx: never replaces a result already there, nor follows a link in its place.
      const write = (name: string, data: object) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      if (images.size) {
        try {
          mkdirSync(join(dir, 'records', 'screenshots'), { recursive: true, mode: 0o700 });
          for (const [file, image] of images) writeFileSync(join(dir, 'records', 'screenshots', file), image, { mode: 0o600, flag: 'wx' });
          // No `executions`: steps.ts would take them for Midscene's tasks.
          write('records/playwright.json', { captures });
        } catch (caught) {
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
