// The demo pack: the smallest project the engine can load. It opens the site's testUrl and checks the page without a model.
// Copy this directory, point MSQA_PACK at the copy and add your own cases and Nodes.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodeDefinition } from '@midscene/test';
import { defineFileSetup, defineProjectSetup, defineTestProject } from '@midscene/test/config';
import { createMidsceneNodes } from '@midscene/test/midscene';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { type Browser, type BrowserContext, type BrowserContextOptions, chromium, type Page } from 'playwright';
import { TRIAGE } from '../../console/models.ts';
import { site } from '../../console/site.ts';
import { guardLoading, monitorPage } from '../../nodes/load-policy.ts';
import { OPUS, opusClient } from '../../nodes/opus-client.ts';
import { captureTriage } from '../../nodes/triage-capture.ts';
import { appEnv, appNodes } from './nodes/app.ts';

interface ProjectContext {
  browser: Browser;
}
interface FileContext {
  page: Page;
  startedAt: Date;
  agent?: PlaywrightAgent;
}

// The page reaches only the target's origin; any other request or WebSocket is refused inside the browser.
export async function blockExternal(context: BrowserContext, baseUrl: string) {
  const { origin } = new URL(baseUrl);
  const wsOrigin = origin.replace(/^http/, 'ws');
  await context.route((url) => url.origin !== origin, (route) => route.abort('blockedbyclient'));
  await context.routeWebSocket((url) => url.origin !== wsOrigin, (ws) => ws.close({ code: 1008, reason: 'external origin' }));
}

export const setup = defineProjectSetup<ProjectContext>({
  name: 'browser',
  async setup({ env, onTeardown }) {
    const headless = env.HEADLESS !== 'false';
    const browser = await chromium.launch({ headless, slowMo: Number(env.SLOW_MO ?? 0), args: headless ? [] : ['--ozone-platform=wayland'] });
    onTeardown(() => browser.close());
    return { browser };
  },
});

// Each YAML file gets its own browser context, filmed when the run has a directory.
export const fileSetup = defineFileSetup<FileContext, ProjectContext>({
  name: 'page',
  async setup({ projectContext, file, signal, onTeardown }) {
    if (!projectContext) throw new Error('the project setup did not create a browser');
    const runDir = process.env.MIDSCENE_RUN_DIR;
    const source = file?.sourcePath || process.argv.at(-1);
    const size = { width: 1440, height: 900 };
    // A case that shows API keys is never filmed.
    const recordVideo = runDir && !source?.includes('api-keys') ? { dir: join(runDir, 'video'), size } : undefined;
    const { baseUrl } = appEnv();
    const options: BrowserContextOptions = { viewport: size, recordVideo, locale: 'en-US', baseURL: baseUrl, serviceWorkers: 'block' };
    const browserContext = await projectContext.browser.newContext(options);
    onTeardown(async () => {
      await browserContext.close();
      if (recordVideo) {
        // The console reads a video only once it is marked complete. Never follow or truncate an existing marker.
        const marker = await open(join(recordVideo.dir, '.complete'),
          constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        await marker.close();
      }
    });
    await blockExternal(browserContext, baseUrl);
    signal.throwIfAborted();
    const context: FileContext = { page: await browserContext.newPage(), startedAt: new Date() };
    onTeardown(monitorPage(context, runDir));
    onTeardown(async () => {
      await context.agent?.destroy();
    });
    // Teardowns run last registered first, so the page is still open here.
    if (runDir && source && process.env.MSQA_STAGE === 'large' && process.env.MIDSCENE_MODEL_NAME === TRIAGE) {
      onTeardown(() => captureTriage(context.page, runDir, source, baseUrl));
    }
    return context;
  },
});

// The file's Agent, created on first use and reused within the file; on Opus in the large stage it asks opusClient, not the network.
export const getAgent = ({ context }: { context: FileContext }) =>
  (context.agent ??= new PlaywrightAgent(
    context.page,
    process.env.MIDSCENE_MODEL_NAME === OPUS && process.env.MSQA_STAGE === 'large' ? { createOpenAIClient: opusClient() } : undefined,
  ));

// Your own Nodes that need no model go here; javascript, gotoUrl and recordToReport are built in.
export const playwrightNodes: NodeDefinition<any, any, FileContext>[] = appNodes;

// The rest of what the engine takes from a pack: one target, and the ported cases under cases/e2e/ and cases/eval/.
export const targets: string[] = [site.testUrl];
export const PORT_MODEL: string = 'claude-haiku-5-5';
export const isPorted = (path: string): boolean => /^cases\/(e2e|eval)\//.test(path);
export const isCatalogueEval = (path: string): boolean => /^cases\/eval\/catalogue(?![A-Za-z0-9])/.test(path);
export const checkPort = async (..._args: unknown[]): Promise<void> => {};
export const prepare = async (run: { id: string; target?: string }, ..._args: unknown[]): Promise<Record<string, string>> => {
  if (!run.target || !targets.includes(run.target)) throw new Error(`run ${run.id}: target ${JSON.stringify(run.target)} is not an enabled probe target`);
  return {};
};
export const release = async (..._args: unknown[]): Promise<void> => {};
export const attachSessions = (..._args: unknown[]) => async (): Promise<void> => {};

export default defineTestProject<FileContext, ProjectContext>({
  projects: [{
    name: 'demo',
    setup,
    fileSetup,
    // Relative to this file: Midscene takes its directory as the root of cases/.
    files: { include: ['cases/**/*.{yaml,yml}'] },
    // qaId: one short id per process, so the names a run creates are its own.
    variables: { baseUrl: appEnv().baseUrl, qaId: randomUUID().slice(0, 8) },
  }],
  nodes: [
    ...playwrightNodes,
    ...createMidsceneNodes<FileContext>({ agentClass: PlaywrightAgent, getAgent }),
  ].map(guardLoading),
  test: { maxConcurrentFiles: 1, testTimeout: 900_000 },
});
