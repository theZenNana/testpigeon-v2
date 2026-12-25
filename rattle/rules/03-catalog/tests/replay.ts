// How a vector's input is played on the console, the same for the old rules that wrote the answers and for the ones that
// replaced them. It only calls the console's public functions and leaves out what a clock or a random number decides.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import type * as Automation from '../../../../console/automation-api.ts';
import type * as Catalogs from '../../../../console/catalog.ts';
import type * as Categories from '../../../../console/categories.ts';
import type * as Https from '../../../../console/http.ts';
import type * as Invited from '../../../../console/invitations.ts';
import type * as Plans from '../../../../console/playwright-plan.ts';
import type * as Recordings from '../../../../console/record-create.ts';
import type * as Tags from '../../../../console/run-tags.ts';
import type * as Sites from '../../../../console/site.ts';
import type * as Stores from '../../../../console/store.ts';
import type * as Installs from '../../../../scripts/install.ts';

type Run = Stores.Run;
export type Api = Pick<typeof Automation, 'correctionToken'> & Pick<typeof Catalogs, 'catalog'> & Pick<typeof Categories, 'compareGroups' | 'compareZones' | 'isEval' | 'placement'>
  & Pick<typeof Https, 'ConsoleState' | 'consoleRoutes'> & Pick<typeof Invited, 'invitations' | 'isInvitation'> & Pick<typeof Plans, 'playwrightPlan' | 'playwrightSpec'>
  & Pick<typeof Recordings, 'createRecording'> & Pick<typeof Tags, 'releases' | 'runTags'> & Pick<typeof Sites, 'parseSite'> & Pick<typeof Stores, 'openStore'>
  & Pick<typeof Installs, 'install' | 'parseOptions'> & {
    installIo: typeof Installs.io;
    isRootCase: (path: string) => boolean;
    /** The path a Midscene summary may name. */
    isCasePath: (path: string) => boolean;
    isArea: (text: string) => boolean;
  };

const outcome = async (work: () => unknown) => {
  try {
    return { value: (await work()) ?? null };
  } catch (error) {
    return { error: (error as Error).message };
  }
};
async function inFolder<T>(work: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-vectors-'));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

// A git that answers from files: what it prints is the input of a vector, not the state of a repository.
async function withGit<T>(dir: string, answers: Record<string, string>, work: () => T | Promise<T>): Promise<T> {
  for (const [name, text] of Object.entries(answers)) put(join(dir, 'answers', name), text);
  put(join(dir, 'bin/git'), `#!/bin/sh\nshift 2\ncase "$1" in archive) exec head -c 10240 /dev/zero;; describe) f="describe-$4";; *) f="$1";; esac\n[ -f "${dir}/answers/$f" ] && exec cat "${dir}/answers/$f"\nexit 1\n`);
  chmodSync(join(dir, 'bin/git'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = join(dir, 'bin') + delimiter + before;
  try {
    return await work();
  } finally {
    process.env.PATH = before;
  }
}

const SOURCES = {
  app: ['media.ts', 'run.ts', 'room.ts', 'loopback.ts', 'workos.ts', 'frontends.ts', 'admin.ts', 'client.ts'].map((name) => 'apps/e2e/tests/invitation/' + name).concat('apps/web/dist/index.html'),
  infra: ['portal/src/worker.mjs', 'edge-gate/worker.mjs', 'client-gate/worker.mjs', 'admin/src/worker.mjs', 'admin/src/staff.mjs', 'admin/src/adminCubes.mjs', 'shared/i18n.mjs', 'shared/control.mjs', 'laws/lib/d1Sqlite.mjs'],
};
export const SOURCE_FILES = [...SOURCES.app, ...SOURCES.infra];

const HOST = '127.0.0.1:7417';
const CSRF = 'c'.repeat(64);
const run = (over: Partial<Run>): Run => ({ id: 'r', casePath: 'cases/a.yaml', title: 'r', status: 'passed', queuedAt: '2026-12-16T10:00:00.000Z', ...over });

export function rules(api: Api) {
  return {
    path: (path: string) => ({ root: api.isRootCase(path), relative: api.isCasePath(path), evaluation: api.isEval(path), invitation: api.isInvitation(path), area: api.isArea(path) }),
    /** The files of a cases/ folder; `sources` are their texts. */
    catalog: (files: Record<string, string>) => inFolder((dir) => {
      mkdirSync(join(dir, 'cases'));
      for (const [path, source] of Object.entries(files)) put(join(dir, path), source);
      return api.catalog(dir).map(({ path, title, tags, error, playwright }) => ({ path, title, tags, error, playwright }));
    }),
    /** Each file holds its own name, so the digests say which files were read and in what order. */
    invitations: (missing: string[]) => inFolder((dir) => {
      for (const root of ['app', 'infra'] as const) for (const name of SOURCES[root]) if (!missing.includes(name)) put(join(dir, root, name), name);
      return api.invitations({ app: join(dir, 'app'), infra: join(dir, 'infra') });
    }),
    site: (config: unknown) => outcome(() => api.parseSite(JSON.stringify(config))),
    release: (reflog: string, described: Record<string, string>, runs: Partial<Run>[]) => inFolder((dir) =>
      withGit(dir, { reflog, ...Object.fromEntries(Object.entries(described).map(([commit, text]) => ['describe-' + commit, text])) }, () => {
        const { commitOf, releaseOf } = api.releases(dir);
        return runs.map((over) => [commitOf(run(over)) ?? null, releaseOf(run(over)) ?? null]);
      })),
    runTags: (status: string, release: string | undefined, area: string | undefined) => api.runTags(run({ status: status as Run['status'] }), release, area).text,
    options: (args: string[]) => outcome(() => {
      const { root, prefix, ref } = api.parseOptions(args, '/r');
      return { root, prefix: args.includes('--prefix') ? prefix.replace(process.cwd(), '<here>').replace(homedir(), '<home>') : null, ref: ref ?? null };
    }),
    install: (tag: string, commit: string, version: unknown, ref: string | undefined) => inFolder(async (dir) => {
      const { pnpm } = api.installIo;
      api.installIo.pnpm = () => {};
      try {
        return await withGit(dir, { tag, 'rev-parse': commit, show: JSON.stringify({ version }) }, () => outcome(() => api.install({ root: dir, prefix: join(dir, 'opt'), ref }).id));
      } finally {
        api.installIo.pnpm = pnpm;
      }
    }),
    placement: (entry: Parameters<Api['placement']>[0]) => api.placement(entry),
    zones: (names: string[]) => [...names].sort(api.compareZones),
    groups: (zone: string, names: string[]) => [...names].sort((a, b) => api.compareGroups(zone, a, b)),
    zoneOrder: (a: string, b: string) => Math.sign(api.compareZones(a, b)),
    groupOrder: (zone: string, a: string, b: string) => Math.sign(api.compareGroups(zone, a, b)),
    plan: (path: string, source: string) => api.playwrightPlan(path, source),
    spec: (path: string, hash: string) => outcome(() => api.playwrightSpec(path, hash)),
    /** `over`: what becomes of the run while it is recorded. */
    recording: (slug: string, title: string, steps: string[] | undefined, yaml: string, over: 'interrupted' | undefined) => inFolder(async (dir) => {
      mkdirSync(join(dir, 'root/cases'), { recursive: true });
      const store = api.openStore(':memory:');
      try {
        const done = await outcome(async () => {
          const { casePath, status } = await api.createRecording(store, join(dir, 'root'), join(dir, 'state'), slug, title, async (live) => {
            if (steps) live.steps = steps.map((status) => ({ name: 'step', status }));
            if (over) store.interrupt();
            return yaml;
          });
          return [casePath, status];
        });
        return { done, runs: store.list().map(({ casePath, title, status }) => [casePath, title, status]), written: existsSync(join(dir, 'root/cases', slug + '.yaml')) && readFileSync(join(dir, 'root/cases', slug + '.yaml'), 'utf8') };
      } finally {
        store.close();
      }
    }),
    /** A form posted to /cases/group, /cases/correction or /cases/triage; `client`: the header of the MCP adapter. */
    form: (action: string, fields: [string, string][], client: string | undefined) => inFolder(async (dir) => {
      const store = api.openStore(':memory:');
      const entry = (path: string, over = {}) => ({ path, title: path, tags: [], hash: 'a'.repeat(64), ...over });
      const state = api.ConsoleState.of({
        store, dir, port: 7417, version: '0', csrf: CSRF, key: randomBytes(32), roots: [dir], models: ['m1'], targets: ['t'],
        cases: () => [entry('cases/a.yaml'), entry('cases/b.yaml'), entry('cases/eval/e.yaml'), entry('cases/eval/f.yaml'), entry('cases/short.yaml', { hash: 'a' }), entry('cases/broken.yaml', { error: 'bad yaml' })],
      });
      const handler = HttpRouter.toWebHandler(api.consoleRoutes.pipe(Layer.provideMerge(Layer.succeed(api.ConsoleState, state))) as unknown as Layer.Layer<never>, { disableLogger: true });
      try {
        for (const casePath of ['cases/a.yaml', 'cases/eval/e.yaml']) store.importRun(run({ id: casePath === 'cases/a.yaml' ? 'ra' : 're', casePath }));
        store.setGroups(['cases/b.yaml'], { zone: 'Z', group: 'G' });
        store.setUseless('cases/b.yaml', true);
        const answer = await handler.handler(new Request(`http://${HOST}/cases/${action}`, {
          method: 'POST',
          headers: { host: HOST, origin: `http://${HOST}`, 'content-type': 'application/x-www-form-urlencoded', ...(client !== undefined && { 'x-midscene-client': client }) },
          body: new URLSearchParams([['csrf', client === 'stdio' ? api.correctionToken(state) : CSRF], ...fields]).toString(),
        }));
        const text = await answer.text();
        return {
          status: answer.status, to: answer.headers.get('location'), page: /<h1[^>]*>([^<]*)</.exec(text)?.[1] ?? null, message: /<p class="callout flash" role="status">([^<]*)</.exec(text)?.[1] ?? null,
          groups: [...store.groups()], useless: [...store.useless()], notes: ['cases/a.yaml', 'cases/eval/e.yaml', 'cases/short.yaml', 'cases/broken.yaml'].flatMap((path) =>
            store.scenario(path).corrections.map(({ author, body }: { author: string; body: string }) => [path, author, body])),
        };
      } finally {
        await handler.dispose();
        store.close();
      }
    }),
  };
}
