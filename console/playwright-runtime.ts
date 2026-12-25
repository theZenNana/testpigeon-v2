// Runs one Playwright-only case without Midscene's runner, Agent or model, from the Playwright Test spec playwrightSpec
// writes: the case file checked as runner.ts does, its plan from playwright-plan.ts, the setups and teardowns of
// the pack's midscene.config.ts and its playwrightNodes. Under MIDSCENE_RUN_DIR it writes test-results/<runId>/{summary,steps}.json,
// a summary v3 that result.ts reads; never a success that did not happen. runId is playwright-<uuid>, new per run:
// result.ts makes it the midsceneId, unique in the store, as the live- prefix is for a recording.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineNode } from '@midscene/test';
import { javascriptInputSchema, recordToReportInputSchema } from '@midscene/test/midscene';
import { gotoUrlInputSchema } from '@midscene/web/playwright/test';
import type { Page } from 'playwright';
import { guardLoading } from '../nodes/load-policy.ts';
import { loadPack, PACK } from './pack.ts';
import { askFilledText, askPlaywrightEnd, askPlaywrightNodes, askPlaywrightStart, askStepEnd, askStepRuns } from './rattle-result.ts';
import { redact } from './result.ts';
import { checkCase } from './runner.ts';

type Step = { phase: string; node: string; status: 'success' | 'failed' | 'skipped'; startedAt?: string; endedAt?: string;
  durationMs?: number; error?: { message: string }; output?: { data: { commit: string } } };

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
  const results: Step[] = steps.map(({ phase, node }) => ({ phase: phase === 'case' ? 'steps' : phase, node, status: 'skipped' }));
  const errors: string[] = [];
  // The first setup or teardown error, as opposed to a failed step.
  let infrastructure: string | undefined;
  const broken: unknown[] = [];
  const stop = new AbortController();
  const onSignal = (name: NodeJS.Signals) => stop.abort(new Error(name));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(config.default.test!.testTimeout!)]);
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
      let data: { skipped?: unknown; commit?: unknown } | undefined;
      let thrown: { cause: unknown } | undefined;
      try {
        signal.throwIfAborted();
        const result = await definition.execute({ input, context, signal } as never);
        data = (result as { data?: typeof data } | undefined)?.data;
      } catch (cause) {
        thrown = { cause };
      }
      const end = new Date();
      const commit = typeof data?.commit === 'string' ? data.commit : undefined;
      const how = askStepEnd({ node, hasThrown: thrown !== undefined, isSkipped: !!data?.skipped, commit });
      const error = how === 'Threw' ? message(thrown?.cause) : how === 'SkippedDatabase' ? `${node} skipped the database` : undefined;
      const output: Step['output'] = how === 'PassedOnCommit' && commit !== undefined ? { data: { commit } } : undefined;
      if (error !== undefined) {
        failed.add(phase);
        errors.push(error);
      }
      results[index] = { ...results[index], status: error === undefined ? 'success' : 'failed', startedAt: start.toISOString(),
        endedAt: end.toISOString(), durationMs: end.getTime() - start.getTime(), ...(error === undefined ? { output } : { error: { message: error } }) };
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

  const runDir = process.env.MIDSCENE_RUN_DIR;
  if (runDir) {
    try {
      const endedAt = new Date();
      const status = ended.isSuccess ? 'success' : 'failed';
      const runId = 'playwright-' + randomUUID();
      const dir = join(runDir, 'test-results', runId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // wx: never replaces a result already there, nor follows a link in its place. No input and no output beyond the commit.
      const write = (name: string, data: object) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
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
