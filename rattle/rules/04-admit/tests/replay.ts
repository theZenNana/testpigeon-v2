// How a vector's input is played on the console, the same for the old rules that wrote the answers and for the ones that
// replaced them. It only calls the console's public functions and leaves out what a clock or a random number decides.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpRouter from 'effect/http/HttpRouter';
import type * as Automation from '../../../../console/automation-api.ts';
import type * as Https from '../../../../console/http.ts';
import type * as Clients from '../../../../console/mcp-client.ts';
import type * as Stores from '../../../../console/store.ts';

type Run = Stores.Run;
type State = Https.ConsoleState['Service'];
export type Api = Pick<typeof Automation, 'automationToken'> & Pick<typeof Https, 'ConsoleState' | 'consoleRoutes'> & Pick<typeof Stores, 'openStore'>
  & Pick<typeof Clients, 'batchStatus' | 'caseCorrection' | 'caseReview' | 'listCases' | 'startBatch'>;

/** What the console holds before the requests. A field left out is the usual one, and so is a case's hash. */
export type World = {
  models?: string[];
  targets?: string[];
  cases?: (Partial<ReturnType<State['cases']>[number]> & { path: string })[];
  runs?: (Partial<Run> & { id: string; casePath: string })[];
  useless?: string[];
  groups?: Record<string, Stores.Placement>;
  model?: string;
  caseModels?: Record<string, string>;
  /** Given to the store's readers as they are: a reviewer may be gone since it was saved. */
  reviewers?: string[];
  caseReviewers?: Record<string, string[]>;
};
/** A form, or a page when it has no fields. `client`: the header of the MCP adapter. */
export type Asked = { at: string; fields?: [string, string][]; client?: string };

const HOST = '127.0.0.1:7417';
const CSRF = 'c'.repeat(64);
const HASH = 'a'.repeat(64);
const NOW = '2026-12-16T10:00:00.000Z';
const untimed = ({ queuedAt, startedAt, endedAt, title, ...run }: Run) => run;

// ---- The usual console, for a world that names no other
export const APP = 'https://app-test.example.test';
export const [OPUS, LUNA, GLM, TRIAGE, HAIKU, ASTRA] = ['claude-opus-5-5', 'sub/gpt-5.6-luna', 'sub/glm-5.3-flash', 'gemini-decision-2-opus', 'claude-haiku-5-5', 'sub/gpt-6-astra'];
export const MODELS = [OPUS, LUNA, GLM, TRIAGE, HAIKU, ASTRA];
export const [A, B, VISUAL, PLAIN, PORTED, EVAL, EVAL2, ADMIN, ROLE, BROKEN, NESTED, SHORT, GONE] = ['cases/a.yaml', 'cases/b.yaml', 'cases/visual.yaml', 'cases/plain.yaml', 'cases/e2e/p.yaml', 'cases/eval/e.yaml',
  'cases/eval/f.yaml', 'cases/local/admin.ts', 'cases/local/reader.ts', 'cases/broken.yaml', 'cases/x/n.yaml', 'cases/short.yaml', 'cases/gone.yaml'];
export const CASES: NonNullable<World['cases']> = [
  { path: A, playwright: true }, { path: B, playwright: true }, { path: VISUAL, playwright: false }, { path: PLAIN }, { path: PORTED }, { path: EVAL }, { path: EVAL2 },
  { path: ADMIN }, { path: ROLE }, { path: BROKEN, playwright: true, error: 'bad yaml' }, { path: NESTED, playwright: true }, { path: SHORT, playwright: true, hash: 'a' },
];

/** What a request may change. */
const kept = (store: Stores.Store) => ({
  runs: store.list().map(untimed),
  archived: store.list().filter(({ id }) => store.isArchived(id)).map(({ id }) => id),
  reviews: [...store.reviews(store.list().map(({ id }) => id))].map(([id, reviews]) => [id, reviews.map(({ model }) => model)]),
  settings: [store.defaultModel() ?? null, store.autoReviewModels(), [...store.caseModels()], [...store.caseReviews()]],
});

async function inConsole<T>(api: Api, world: World, work: (state: State, before: ReturnType<typeof kept>) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'admit-vectors-'));
  const store = api.openStore(join(dir, 'history.sqlite'));
  try {
    // Runs go in as they are: a run waiting or working is one no import takes.
    const db = new DatabaseSync(join(dir, 'history.sqlite'));
    for (const run of world.runs ?? []) db.prepare('insert into runs (data) values (?)').run(JSON.stringify({ title: 'r', status: 'passed', queuedAt: NOW, hash: HASH, ...run }));
    db.close();
    for (const path of world.useless ?? []) store.setUseless(path, true);
    for (const [path, placement] of Object.entries(world.groups ?? {})) store.setGroups([path], placement);
    if (world.model !== undefined) store.setDefaults(world.model, store.autoReviewModels());
    for (const [path, runModel] of Object.entries(world.caseModels ?? {})) store.setPolicies([path], { runModel });
    const { reviewers, caseReviewers } = world;
    const cases = (world.cases ?? CASES).map((entry) => ({ title: entry.path, tags: [], hash: HASH, ...entry }));
    return await work(api.ConsoleState.of({
      store: { ...store, ...(reviewers && { autoReviewModels: () => reviewers }), ...(caseReviewers && { caseReviews: () => new Map(Object.entries(caseReviewers)) }) },
      dir, port: 7417, version: '0', csrf: CSRF, key: randomBytes(32), roots: [dir], models: world.models ?? MODELS, targets: world.targets ?? [APP, 'https://other.example'], cases: () => cases,
    }), kept(store));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the console answers the adapter. A case without a field gets the usual one. */
export type Console = {
  cases?: { path: string; title?: string; zone?: string; group?: string; requiredModel?: string; playwright?: boolean; next?: string }[];
  target?: string | null;
  /** The status codes of the catalog, of the posted form and of the batch. */
  catalog?: number;
  posted?: number;
  batch?: number;
  saved?: { models: string[]; engine?: 'playwright' };
};

export function rules(api: Api) {
  const mcp = async (console: Console, call: (api: Api) => unknown) => {
    const sent: [string, [string, string][]][] = [];
    const fetch = async (url: string | URL | globalThis.Request, init?: RequestInit) => {
      const { pathname, search } = new URL(String(url));
      if (init?.method === 'POST') {
        const form = new URLSearchParams(await new Response(init.body).text());
        sent.push([pathname, [...form].filter(([name]) => name !== 'csrf')]);
        return new Response(null, { status: console.posted ?? 303, headers: { location: '/runs' } });
      }
      if (search === '?includeArchive=1') {
        return Response.json({
          models: ['m1', 'm2'], autoReviewModels: [], csrf: CSRF, correctionCsrf: CSRF, target: console.target === undefined ? 'https://app.example' : console.target,
          cases: (console.cases ?? []).map((it) => ({ title: 'T', zone: 'Z', group: 'G', hash: HASH, requiredModel: 'm1', requiredReviewModels: [], ...it })),
        }, { status: console.catalog ?? 200 });
      }
      sent.push([pathname + search, []]);
      const { models, engine } = console.saved ?? { models: ['m1'] };
      return Response.json({
        batchId: 'b', count: 1, counts: {}, reviews: {}, models, requiredReviewCount: 0, verifyDb: true, ...(engine && { engine }), done: true, stoppedUnverified: false,
        unverified: 0, blocked: false, pollAfterSeconds: null, url: 'u', firstRun: 'f', nextOffset: null, failures: [],
      }, { status: console.batch ?? 200 });
    };
    try {
      const value = await Effect.runPromise((call(api) as Effect.Effect<object>).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)));
      const { requestId, ...rest } = value as { requestId?: string; cases?: { path: string }[] };
      return { value: { ...rest, ...(rest.cases && { cases: rest.cases.map(({ path }) => path) }) }, sent };
    } catch (error) {
      return { error: (error as Error).message, sent };
    }
  };
  return {
    /** The requests one after another, each with its answer and with what it changed. */
    ask: (world: World, requests: Asked[]) => inConsole(api, world, async (state, before) => {
      const web = HttpRouter.toWebHandler(api.consoleRoutes.pipe(Layer.provideMerge(Layer.succeed(api.ConsoleState, state))) as unknown as Layer.Layer<never>, { disableLogger: true });
      const answers = [];
      try {
        for (const { at, fields, client } of requests) {
          const csrf = client === 'stdio' && at === '/runs' ? api.automationToken(state) : CSRF;
          const answer = await web.handler(new Request(`http://${HOST}${at}`, {
            headers: { host: HOST, ...(fields && { origin: `http://${HOST}`, 'content-type': 'application/x-www-form-urlencoded' }), ...(client !== undefined && { 'x-midscene-client': client }) },
            ...(fields && { method: 'POST', body: new URLSearchParams([['csrf', csrf], ...fields]).toString() }),
          }));
          const text = await answer.text();
          const now = kept(state.store);
          const old = new Set(before.runs.map((run) => JSON.stringify(run)));
          const runs = now.runs.filter((run) => !old.has(JSON.stringify(run)));
          answers.push({
            status: answer.status, to: answer.headers.get('location') ?? undefined, file: answer.headers.get('content-disposition') ?? undefined,
            page: /<h1[^>]*>([^<]*)</.exec(text)?.[1], message: /<p class="callout flash" role="status">([^<]*)</.exec(text)?.[1] ?? (text.length < 100 && text ? text : undefined),
            ...(runs.length && { runs }),
            ...Object.fromEntries((['archived', 'reviews', 'settings'] as const).filter((name) => JSON.stringify(now[name]) !== JSON.stringify(before[name])).map((name) => [name, now[name]])),
          });
          before = now;
        }
        return answers;
      } finally {
        await web.dispose();
      }
    }),
    listCases: (console: Console, input: Parameters<Api['listCases']>[0]) => mcp(console, (it) => it.listCases(input)),
    startBatch: (console: Console, input: Parameters<Api['startBatch']>[0]) => mcp(console, (it) => it.startBatch(input)),
    batchStatus: (console: Console, input: Parameters<Api['batchStatus']>[0]) => mcp(console, (it) => it.batchStatus(input)),
    caseReview: (console: Console, casePath: string) => mcp(console, (it) => it.caseReview({ casePath })),
    caseCorrection: (console: Console, casePath: string) => mcp(console, (it) => it.caseCorrection({ casePath, hash: HASH, author: 'QA', body: 'text' })),
  };
}
