// Generic app.* Nodes of the demo pack: the smallest set that exercises the engine's recording, replay and Playwright paths.
// Replace them with your application's own. Without a database behind io.composeExec, the app.db* Nodes fail.
import { stat } from 'node:fs/promises';
import { defineNode, type NodeDefinition, z } from '@midscene/test';
import type { Page } from 'playwright';
import { site } from '../../../console/site.ts';

const TIMEOUT = 10_000;

export const appEnv = (env: NodeJS.ProcessEnv = process.env) => ({
  baseUrl: env.TARGET_BASE_URL || site.testUrl,
  label: env.TARGET_EXPECT_LABEL || 'Test',
  account: env.TARGET_ACCOUNT || 'admin@fake.example',
});

export interface AppContext {
  page: Page;
  startedAt: Date;
  secondPage?: () => Promise<Page>;
}

// Where your application's command line goes: pairing links and database reads. Tests replace it.
export const io = {
  composeExec: async (_env: object, _command: string[], _signal: AbortSignal, _input = ''): Promise<string> => {
    throw new Error('the demo pack has no application command');
  },
};

// Midscene's defineNode takes only a z.object, so this lets every key through and the union decides.
const union = (schema: z.ZodType) =>
  z.looseObject({}).superRefine((input, ctx) => {
    for (const issue of schema.safeParse(input).error?.issues ?? []) ctx.addIssue({ ...issue });
  });

const cube = z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/);
const path = z.enum(['/', '/sign-in', '/settings', '/settings/accounts', '/settings/profile', '/settings/api-keys']);
const named = { role: z.enum(['button', 'link', 'textbox', 'heading']), name: z.string().min(1) };
const browserInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), cube }),
  z.strictObject({ action: z.enum(['route', 'at']), path }),
  z.strictObject({ action: z.enum(['click', 'visible', 'hidden']), ...named }),
  z.strictObject({ action: z.enum(['fill', 'value']), ...named, value: z.string() }),
  z.strictObject({ action: z.enum(['text', 'once']), text: z.string().min(1) }),
  z.strictObject({ action: z.literal('upload') }),
  z.strictObject({ action: z.literal('download'), ...named, extension: z.enum(['csv', 'pdf']).optional() }),
]);

export const browserNode = defineNode<z.output<typeof browserInput>, never, AppContext>({
  name: 'app.browser',
  title: 'Run one deterministic browser step',
  description: 'Without AI: open a cube, open or await a route, act on one element by role and exact name, or check an exact text.',
  inputSchema: union(browserInput),
  async execute({ input, context: { page } }) {
    const done = { summary: `${input.action} done` };
    if (input.action === 'open') await page.goto(`/cubes/${encodeURIComponent(input.cube)}`, { timeout: TIMEOUT });
    else if (input.action === 'route') await page.goto(input.path, { timeout: TIMEOUT });
    else if (input.action === 'at') await page.waitForURL(`${input.path}{,?**,#**}`, { timeout: TIMEOUT });
    else if (input.action === 'upload')
      await page.locator('input[type=file]').setInputFiles({ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('test') }, { timeout: TIMEOUT });
    else if (input.action === 'text' || input.action === 'once') {
      const text = page.getByText(input.text, { exact: true });
      await (input.action === 'once' ? text.filter({ visible: true }) : text).waitFor({ state: 'visible', timeout: TIMEOUT });
    } else if ('role' in input) {
      const element = page.getByRole(input.role, { name: input.name, exact: true });
      if (input.action === 'click') await element.click({ timeout: TIMEOUT });
      else if (input.action === 'fill') await element.fill(input.value, { timeout: TIMEOUT });
      else if (input.action === 'visible' || input.action === 'hidden') await element.waitFor({ state: input.action, timeout: TIMEOUT });
      else if (input.action === 'value') {
        if ((await element.inputValue({ timeout: TIMEOUT })) !== input.value) throw new Error(`${input.name} does not hold the expected value`);
      } else {
        const [download] = await Promise.all([page.waitForEvent('download', { timeout: TIMEOUT }), element.click({ timeout: TIMEOUT })]);
        if ('extension' in input && input.extension &&!download.suggestedFilename().endsWith(`.${input.extension}`)) throw new Error(`not a .${input.extension} file`);
        if ((await stat(await download.path())).size === 0) throw new Error('the download is empty');
        await download.delete();
      }
    }
    return done;
  },
});

const match = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), z.string()).refine((value) => Object.keys(value).length > 0, 'match needs a field');
const row = { cube, match };
const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

// The one database read of the app.db* Nodes; MSQA_VERIFY_DB=false skips it and says so.
const dbNode = <T extends z.ZodType>(
  name: string,
  inputSchema: T,
  check: (rows: Array<{ field_type?: string | null }>) => string | undefined,
) => defineNode<any, unknown, AppContext>({
  name,
  title: name,
  description: 'Read the rows of `cube` that hold every `match` field, and require what the Node name says.',
  inputSchema: inputSchema as never,
  async execute({ input, signal }) {
    if (process.env.MSQA_VERIFY_DB === 'false') return { summary: `SKIPPED DB check: ${name} did not read ${input.cube}`, data: { skipped: true } };
    const clauses = Object.entries(input.match as Record<string, string>).map(([field, value]) => `body ->> ${quote(field)} = ${quote(value)}`);
    const query = `select * from rows where ${[`cube = ${quote(input.cube)}`, ...clauses].join(' and ')}`;
    const rows: unknown = JSON.parse(await io.composeExec(appEnv(), ['app', 'query'], signal, JSON.stringify({ query })));
    if (!Array.isArray(rows)) throw new Error('the database read did not return a list of rows');
    const what = `${input.cube} ${JSON.stringify(input.match)}`;
    const failure = check(rows);
    if (failure) throw new Error(`${failure} in ${what}`);
    return { summary: `${name} passed for ${what}` };
  },
});

const pairInput = z.strictObject({ account: z.string().email().optional(), role: z.enum(['reader', 'admin']).optional() });

export const pairLoginNode = defineNode<z.output<typeof pairInput>, unknown, AppContext>({
  name: 'app.pairLogin',
  title: 'Sign in with a one-time pairing link',
  description: 'Check /api/health, ask the application for a pairing link, open it and require the session of that account or role.',
  inputSchema: pairInput,
  async execute({ input, context: { page }, signal }) {
    const env = appEnv();
    const get = async (url: string) => (await page.request.get(new URL(url, env.baseUrl).href)).json();
    if ((await get('/api/health')).label !== env.label) throw new Error(`the target is not labelled ${env.label}: refusing to pair`);
    const who = input.role ? ['--role', input.role] : ['--email', input.account ?? env.account];
    const link = (await io.composeExec(env, ['app', 'pair', ...who], signal)).trim();
    if (new URL(link).origin !== new URL(env.baseUrl).origin) throw new Error('the pairing link opens another origin');
    try {
      await page.goto(link);
      await page.waitForURL((url) => !url.pathname.startsWith('/pair'), { timeout: 30_000 });
    } catch {
      // Playwright's message quotes the link, token included.
      throw new Error('the pairing page did not open the app');
    }
    const { account } = await get('/api/auth/session');
    if (input.role ? account?.role !== input.role : account?.email !== (input.account ?? env.account)) throw new Error('the session is another account');
    return { summary: 'Signed in', data: { account: account.email, commit: 'unknown' } };
  },
});

const sessionInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('switch'), to: z.enum(['A', 'B']) }),
  z.strictObject({ action: z.literal('pair'), role: z.enum(['reader', 'admin']).optional() }),
  z.strictObject({ action: z.literal('reuse') }),
  z.strictObject({ action: z.literal('assert'), state: z.enum(['anonymous', 'authenticated']), role: z.enum(['reader', 'admin']).optional() }),
]);
const sessions = new WeakMap<Page, { A: Page; B?: Page }>();

export const sessionNode = defineNode<z.output<typeof sessionInput>, unknown, AppContext>({
  name: 'app.session',
  title: 'Switch between two signed-in sessions',
  description: 'switch moves later steps to session A or B; the first switch to B signs it in as a reader. The demo pack implements only switch.',
  inputSchema: union(sessionInput),
  async execute(step) {
    const { input, context } = step;
    if (input.action !== 'switch') throw new Error(`the demo pack does not implement app.session ${input.action}`);
    const pair = sessions.get(context.page) ?? { A: context.page };
    let target = pair[input.to];
    if (!target) {
      if (!context.secondPage) throw new Error('this run gives no second session');
      target = await context.secondPage();
      await pairLoginNode.execute({ ...step, input: { role: 'reader' }, context: { ...context, page: target } });
      pair.B = target;
    }
    sessions.set(pair.A, pair).set(target, pair);
    context.page = target;
    await target.bringToFront();
    return { summary: `Session ${input.to} is active` };
  },
});

// Schema-only fixtures: validated by the engine, run only by an application's own pack.
const declared = (name: string, inputSchema: z.ZodType) => defineNode<any, never, AppContext>({
  name,
  title: name,
  description: 'Declared by the demo pack; implement it for your application.',
  inputSchema: inputSchema as never,
  async execute() {
    throw new Error(`the demo pack does not implement ${name}`);
  },
});

const reloadNode = defineNode<Record<string, never>, never, AppContext>({
  name: 'app.reload',
  title: 'Reload the page',
  description: 'Reload the current page and wait for its load event.',
  inputSchema: z.strictObject({}),
  async execute({ context }) {
    await context.page.reload({ waitUntil: 'load' });
    return { summary: 'Reloaded' };
  },
});

export const appNodes: NodeDefinition<any, any, AppContext>[] = [
  pairLoginNode,
  browserNode,
  reloadNode,
  sessionNode,
  declared('app.signIn', z.strictObject({ attempt: z.enum(['wrong', 'valid']) })),
  declared('app.apiKeyLifecycle', z.strictObject({ name: z.string().min(1) })),
  dbNode('app.dbRowExists', z.strictObject(row), (rows) => (rows.length ? undefined : 'no row')),
  dbNode('app.dbRowAbsent', z.strictObject(row), (rows) => (rows.length ? 'a row, expected none,' : undefined)),
  dbNode('app.dbFieldEmpty', z.strictObject({ ...row, field: z.string().min(1) }), (rows) =>
    rows.length === 1 && (rows[0]?.field_type ?? 'null') === 'null' ? undefined : 'not one row with an empty field'),
];
