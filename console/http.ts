import { isInvitation, LOCAL } from './invitations.ts';
// HTTP side of the Midscene console. Pages and forms answer on 127.0.0.1; reports on 127.0.0.2, since a report is an
// active HTML page from a test run: it gets its own origin, a link signed for a minute and a CSP with no network.
// Every request must name the listening host (no DNS rebinding); a POST also needs the console's Origin and csrf token.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as NodeStream from '@effect/platform-node/NodeStream';
import * as ByteSize from 'effect/ByteSize';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpEffect from 'effect/http/HttpEffect';
import * as HttpIncomingMessage from 'effect/http/HttpIncomingMessage';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as UrlParams from 'effect/http/UrlParams';
import { automationResponse, automationToken, correctionToken } from './automation-api.ts';
import { ARCHIVE, placement } from './categories.ts';
import { eligibleModels, executionModel, isReviewModel, primeModels } from './models.ts';
import { CASE_PATH, playwrightSpec } from './playwright-plan.ts';
import { askCases, askLaunches } from './rattle.ts';
import { openScreenshot, openVideo, runArtifacts, videos } from './screenshots.ts';
import { isEval, nextStage, openStore, primeStageModels, runsByCase, scenarioState, scenarioStates, stageModel, type Placement, type Run, type Store } from './store.ts';
import { css } from './style.ts';
import { areas, releases } from './run-tags.ts';
import { kindOf, render, renderRerun, script, tabHref, TEST_URL, type View } from './views.ts';

export class ConsoleState extends Context.Service<
  ConsoleState,
  {
    readonly store: Store;
    readonly version?: string;
    /** Absolute state dir (MSQA_DIR). */
    readonly dir: string;
    readonly port: number;
    /** Random per start; every form carries it. */
    readonly csrf: string;
    /** Random per start; signs report links. */
    readonly key: Buffer;
    /** Absolute dirs a report may sit in. */
    readonly roots: string[];
    readonly cases: () => View['cases'];
    readonly models: string[];
    readonly targets: string[];
  }
>()('midscene/console/ConsoleState') {}

// The state dir, private to this user, its coordinator lock and the run store. The lock is SQLite's exclusive lock
// on a file of its own: the OS drops it when the process ends, however it ends, so a restart takes it again.
export function openState(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error(`${dir} is not a directory this user owns`);
  chmodSync(dir, 0o700);
  const lock = new DatabaseSync(join(dir, 'coordinator.lock'));
  try {
    lock.exec('begin exclusive');
  } catch (error) {
    lock.close();
    throw new Error(`another console coordinates ${dir}`, { cause: error });
  }
  try {
    const store = openStore(join(dir, 'history.sqlite'));
    return {
      store,
      close: () => {
        store.close();
        lock.close();
      },
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}

// The report's open file, when it is an .html regular file Midscene wrote to a report dir under a root and nothing below
// the root is a symlink: directly in a root named report (`pnpm test`) or in <root>/<run>/report (console). HTML a test
// left elsewhere in its run dir is page content, not a report.
// O_NOFOLLOW keeps the last part from turning into one after the check; O_NONBLOCK keeps a FIFO from hanging the open.
export function openReport(roots: string[], report: string | undefined): number | undefined {
  if (!report || !isAbsolute(report) || !/\.html?$/i.test(report)) return undefined;
  const root = roots.find((root) => {
    const parts = relative(root, report).split(sep);
    if (parts.includes('..')) return false;
    return basename(root) === 'report' ? parts.length === 1 : parts.length === 3 && parts[1] === 'report';
  });
  if (!root) return undefined;
  try {
    if (realpathSync(report) !== join(realpathSync(root), relative(root, report))) return undefined;
    const fd = openSync(report, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) return fd;
    closeSync(fd);
  } catch {
    // Missing or unreadable: no report.
  }
  return undefined;
}

const LINK_TTL_MS = 60_000;
const signature = (key: Buffer, id: string, expires: number) => createHmac('sha256', key).update(`${id}\n${expires}`).digest();

export function reportLink(state: ConsoleState['Service'], id: string, now = Date.now()): string {
  const expires = now + LINK_TTL_MS;
  const sig = signature(state.key, id, expires).toString('hex');
  return `http://127.0.0.2:${state.port}/report/${encodeURIComponent(id)}?expires=${expires}&sig=${sig}`;
}

const validLink = (key: Buffer, id: string, url: URL) => {
  const expires = Number(url.searchParams.get('expires'));
  const sig = Buffer.from(url.searchParams.get('sig') ?? '', 'hex');
  const expected = signature(key, id, expires);
  return Number.isSafeInteger(expires) && Date.now() <= expires && sig.length === expected.length && timingSafeEqual(sig, expected);
};

// One run per case of the form, under an id derived from the form's requestId and the case: a resent form (double
// click, reload, back) queues nothing new. 32 hex chars also make a safe directory name.
export const runId = (requestId: string, casePath: string) =>
  createHash('sha256').update(`${requestId}\n${casePath}`).digest('hex').slice(0, 32);

const hash = (source: string) => createHash('sha256').update(source).digest('base64');
const CONSOLE_HEADERS = {
  'content-security-policy':
    `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(css)}'; img-src 'self' data:; media-src 'self'; connect-src 'self'; ` +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  // no-referrer makes browsers send Origin: null on HTML form POSTs, which the guard refuses
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

// A Midscene report is one HTML file with inline scripts, WebAssembly and localStorage; it may reach no network.
const REPORT_HEADERS = {
  ...CONSOLE_HEADERS,
  // the URL carries the signed link; no page it opens may see it
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' blob:; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; " +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};

// One check for every request of a server, unknown paths included, before any handler reads state.
const guard = (hostOf: (port: number) => string, headers: Record<string, string>) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const host = hostOf((yield* ConsoleState).port);
      const append = HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeaders(response, headers)),
      );
      return (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const { host: requestHost, origin } = request.headers;
          return requestHost === host && (origin === `http://${host}` || (origin === undefined && request.method !== 'POST'))
            ? Effect.andThen(append, httpEffect)
            : Effect.succeed(HttpServerResponse.text('Refuzat: Host sau Origin străin', { status: 403, headers }));
        });
    }),
    { global: true },
  );

// The guard has checked the Host, so the URL keeps it; the path is appended, never parsed as a URL of its own.
const urlOf = (request: HttpServerRequest.HttpServerRequest) => new URL(`http://${request.headers.host}${request.url}`);

// The saved model and review settings every page and rerun dialog shows; a case missing from caseReviews inherits, [] is off.
const policies = (store: Store) => ({
  defaultModel: store.defaultModel(), caseModels: store.caseModels(),
  autoReviewModels: store.autoReviewModels(), caseReviews: store.caseReviews(),
});

const { releaseOf } = releases();

const page = Effect.fnUntraced(function* (url: URL, message?: string, status = 200, run?: Run) {
  const state = yield* ConsoleState;
  const groups = state.store.groups();
  // Copies: the catalog's entries stay as the catalog gave them.
  const cases = state.cases().map((entry) => {
    const placement = groups.get(entry.path);
    return placement ? { ...entry, placement } : entry;
  });
  const { store } = state;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const filters = Object.fromEntries(url.searchParams);
  const history = path === '/runs' ? store.listRuns(filters, cases, groups) : undefined;
  const archive = run ? store.isArchived(run.id) : !!history && filters.archive === '1';
  // /cases?case= is one case's whole history, archived runs included: a catalog case, or a path that only has runs left.
  const named = path === '/cases' ? url.searchParams.get('case') ?? undefined : undefined;
  const found = named === undefined ? undefined : store.scenario(named);
  const scenario = found && (found.runs.length || cases.some((entry) => entry.path === named)) ? found : undefined;
  if (named !== undefined && !scenario) {
    status = 404;
    message ??= 'Scenariul nu e în catalog și nu are rulări.';
  }
  const overview = ['/', '/dashboard', '/cases'].includes(path);
  const runs = scenario?.runs ?? history?.runs ?? (overview || path === '/guide' ? store.listCurrent() : run ? [run, ...store.reruns(run.id)] : []);
  const kind = kindOf({ url, runs });
  const view: View = {
    version: state.version, useless: store.useless(),
    url, runs, cases, models: state.models, targets: state.targets, csrf: state.csrf, history,
    totals: store.totals(kind), archivedTotals: archive ? store.totals(kind, true) : undefined,
    media: history?.media ?? (overview ? store.mediaMap(runs.map(entry => entry.id)) : undefined),
    reviews: history || run || scenario ? store.reviews(runs.map(entry => entry.id)) : undefined,
    scenario, scenarioSummaries: path === '/cases' && named === undefined ? store.scenarioSummaries() : undefined,
    archive, ...(history && !archive ? { ...store.archiveBatch(), activeBatches: store.activeBatches() } : {}),
    ...policies(store), releaseOf, areas: areas(),
    // Archived and off-page runs too: the stage a launch or rerun proposes is the one POST /runs computes.
    qualificationRuns: overview || history || run ? store.qualificationRuns() : undefined,
  };
  if (message !== undefined) view.message = message;
  if (path === '/guide') {
    const recent = store.listRuns({ video: '1' }, cases, groups);
    for (const candidate of recent.runs) {
      const films = videos(state.roots, candidate);
      if (!films.length) continue;
      view.guideFilm = { run: candidate, films };
      break;
    }
  }
  if (run) {
    Object.assign(view, runArtifacts(state.roots, run), { analyses: store.analyses(run.id) });
    view.videos = videos(state.roots, run);
  }
  return HttpServerResponse.text(render(view), { status, contentType: 'text/html; charset=utf-8' });
});

const list = (request: HttpServerRequest.HttpServerRequest, message: string, status: number, path = '/runs') =>
  page(new URL(path, urlOf(request)), message, status);

const show = Effect.gen(function* () {
  return yield* page(urlOf(yield* HttpServerRequest.HttpServerRequest));
});

const showRun = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  const run = (yield* ConsoleState).store.get(id);
  // views.ts renders its own page for a missing run.
  return yield* page(urlOf(request), undefined, run ? 200 : 404, run);
});

const reportRedirect = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return yield* list(request, 'Rularea nu are raport de deschis', 404);
  closeSync(fd);
  return HttpServerResponse.redirect(reportLink(state, id), { status: 303 });
});

// The open file as the body; the read stream closes the fd when it ends.
const streamFile = (fd: number, contentType: string) =>
  HttpServerResponse.stream(NodeStream.fromReadable({ evaluate: () => createReadStream('', { fd }) }), {
    contentType,
    contentLength: fstatSync(fd).size,
  });

const serveReport = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  if (!validLink(state.key, id, urlOf(request))) return HttpServerResponse.text('Linkul a expirat. Deschide raportul din nou din consolă.', { status: 403 });
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return HttpServerResponse.text('Raport inexistent', { status: 404 });
  return streamFile(fd, 'text/html; charset=utf-8');
});

// GET /runs/:id/screenshots/:file on the console host, behind the same guard as the run page.
const serveScreenshot = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const { id = '', file = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  const shot = run && openScreenshot(state.roots, run, file);
  if (!shot) return HttpServerResponse.text('Captură inexistentă', { status: 404 });
  return streamFile(shot.fd, shot.contentType);
});

// Ignore unsupported units and multipart requests. A bad single byte range gets a 416.
function byteRange(header: string | undefined, size: number) {
  if (!header || !/^bytes=/i.test(header) || header.includes(',')) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : false;
}

const serveVideo = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '', file = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  const video = run && openVideo(state.roots, run, file);
  if (!video) return HttpServerResponse.text('Film inexistent', { status: 404 });
  const { fd, size, contentType } = video;
  const range = byteRange(request.headers.range, size);
  const headers: Record<string, string> = { 'accept-ranges': 'bytes' };
  if (range === false) {
    closeSync(fd);
    headers['content-range'] = `bytes */${size}`;
    return HttpServerResponse.empty({ status: 416, headers });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  return HttpServerResponse.stream(NodeStream.fromReadable({ evaluate: () => createReadStream('', { fd, start, end }) }), {
    status: range ? 206 : 200, headers, contentType, contentLength: end - start + 1,
  });
});

const showRerun = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const { id = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  if (!run) return HttpServerResponse.text('Rulare inexistentă', { status: 404 });
  if (!state.targets.length || run.status === 'queued' || run.status === 'running') {
    return HttpServerResponse.text('Reluarea nu este disponibilă', { status: 409 });
  }
  const fragment = renderRerun({
    url: urlOf(yield* HttpServerRequest.HttpServerRequest), runs: [run],
    cases: state.cases(), models: state.models, targets: state.targets, csrf: state.csrf, ...policies(state.store),
    qualificationRuns: state.store.qualificationRuns(),
  }, run);
  return HttpServerResponse.text(fragment, { contentType: 'text/html; charset=utf-8' });
});

// A form is under a hundred bytes per case; 256 KiB fits a selection of ~1000 cases and keeps a client from making the
// console buffer an unbounded body.
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Case = View['cases'][number];

// The checks of every console form after the guard's Host and Origin: urlencoded, size, csrf (or the token passed). A
// refusal comes back as the page at path to send; otherwise the readers of the form's fields.
const readForm = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, path: string, token?: string) {
  const state = yield* ConsoleState;
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers['content-type'] ?? '')) return yield* list(request, 'Cererea nu e un formular', 415, path);
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return yield* list(request, 'Formularul e prea mare', 413, path);
  const form = yield* request.urlParamsBody.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (!form) return yield* list(request, 'Formularul nu se poate citi', 400, path);
  const all = (name: string) => UrlParams.getAll(form, name);
  const one = (name: string) => (all(name).length === 1 ? all(name)[0] : undefined);

  const csrf = Buffer.from(one('csrf') ?? '');
  const expected = Buffer.from(token ?? state.csrf);
  if (csrf.length !== expected.length || !timingSafeEqual(csrf, expected)) return yield* list(request, 'Formularul a expirat. Trimite-l din nou.', 403, path);
  return { all, one, names: form.params.map(([name]) => name) };
});

const SUBMIT_FIELDS = new Set(['csrf', 'requestId', 'casePath', 'model', 'target', 'parentId', 'verifyDb', 'engine', 'playwrightAll', 'mode']);
const MODES = ['large', 'small', 'full', 'playwright'];

const inactive = (entry: Case, useless: Set<string>, groups: Map<string, Placement>) =>
  useless.has(entry.path) ? `${entry.path} este marcat inutil.`
  : placement({ ...entry, placement: groups.get(entry.path) ?? entry.placement }).zone === ARCHIVE ? `${entry.path} este în Arhivă.`
  : undefined;

// The question scenarioStates asks, so a primed answer comes from memory.
const e2eReady = ({ path, hash, playwright }: Case, history: readonly Run[]) =>
  askCases([{ path, hash, playwright, runs: runsByCase(history).get(path) ?? [] }])[0].e2eReady;

// Why the case may not run or export as Playwright now, or undefined: only a deterministic case, active and outside the
// archive, whose Midscene stages passed on its current version. The caller has checked that the catalog has it valid.
const playwrightRefusal = (entry: Case, history: readonly Run[], useless: Set<string>, groups: Map<string, Placement>) =>
  entry.playwright === false ? `${entry.path} este vizual: rulează doar cu Midscene.`
  : entry.playwright !== true ? `${entry.path} nu are test Playwright.`
  : inactive(entry, useless, groups) ?? (e2eReady(entry, history) ? undefined
  : `${entry.path} trece întâi etapele Midscene mare și mică pe versiunea curentă.`);

// An explicit mode runs only an active root case the catalog stages (playwright true or false).
const modeRefusal = (entry: Case, useless: Set<string>, groups: Map<string, Placement>) =>
  entry.playwright === undefined || !CASE_PATH.test(entry.path) ? `${entry.path} nu e un scenariu de calificare din rădăcina cases/.`
  : inactive(entry, useless, groups);

// POST /runs and POST /runs/:id/rerun: csrf, requestId, casePath (repeated), model, target ('' = Auto), parentId,
// verifyDb (true|false, once; absent: the parent's on a rerun, else true; browser runs only, evaluations get none).
// The server picks each case's model from the saved settings: model=auto takes them as they are, so a selection may mix
// models; an explicit id only confirms them and must be the model of every case. Reviewers come from the settings too.
// A case whose catalog entry says playwright (true or false) runs Midscene in stages: large until it passed on this
// version, small after, each with stageModel. engine=playwright (model=auto, the test target, verifyDb true) runs the
// deterministic plan of the cases named, or with playwrightAll=1 instead of casePath of every case ready for it.
// mode (console page only, once, model=auto, no engine, parent, rerun or playwrightAll) names the stage instead: large and
// full start over at large even after a pass, small needs a large pass on this version, playwright is engine=playwright.
// full (app-test, verifyDb=true) also freezes the chain the scheduler continues: the small model and whether Playwright follows.
// The MCP adapter (x-midscene-client: stdio) launches with its own token, which opens only POST /runs.
const submit = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id: rerunOf } = yield* HttpRouter.params;
  const mcp = rerunOf === undefined && request.headers['x-midscene-client'] === 'stdio';
  const form = yield* readForm(request, '/runs', mcp ? automationToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  // The disabled form in views.ts is not a guard: with no target no run could ever start, Auto included.
  if (!state.targets.length) return yield* list(request, 'Nu există nicio țintă de execuție, deci consola nu pornește rulări.', 409);
  if (names.some((name) => !SUBMIT_FIELDS.has(name))) return yield* list(request, 'Cererea are un câmp necunoscut.', 400);
  const requestId = one('requestId');
  const model = one('model');
  const target = one('target');
  const verifyDb = one('verifyDb');
  const mode = one('mode');
  // The run keeps large, small or full; mode=playwright is a plain engine=playwright run.
  const runMode = mode === 'full' || mode === 'large' || mode === 'small' ? mode : undefined;
  const playwright = one('engine') === 'playwright' || mode === 'playwright';
  const everyPlaywright = all('playwrightAll').length > 0;
  if (!requestId || !REQUEST_ID.test(requestId)) return yield* list(request, 'Lipsește requestId. Reîncarcă pagina.', 400);
  if (!model || (model !== 'auto' && !state.models.includes(model))) return yield* list(request, 'Model necunoscut', 400);
  if (target === undefined || (target !== '' && !state.targets.includes(target))) return yield* list(request, 'Țintă necunoscută', 400);
  if (all('verifyDb').length && verifyDb !== 'true' && verifyDb !== 'false') return yield* list(request, 'verifyDb acceptă doar true sau false, o singură dată', 400);
  if (all('mode').length) {
    if (fromAdapter(request)) return yield* list(request, 'Modul se alege doar din pagina consolei.', 403);
    if (!mode || !MODES.includes(mode)) return yield* list(request, 'mode acceptă doar large, small, full sau playwright, o singură dată', 400);
    if (all('engine').length || all('parentId').length || everyPlaywright || rerunOf !== undefined) {
      return yield* list(request, 'Un mod nu se amestecă cu engine, playwrightAll sau o reluare.', 400);
    }
    if (model !== 'auto') return yield* list(request, 'Un mod alege singur modelul: model=auto.', 400);
    if ((mode === 'full' || mode === 'playwright') && (target !== TEST_URL || verifyDb !== 'true')) {
      return yield* list(request, 'full și playwright rulează doar pe app-test, cu verifyDb=true.', 400);
    }
  }
  if (all('engine').length && one('engine') !== 'playwright') return yield* list(request, 'engine acceptă doar playwright, o singură dată', 400);
  if (everyPlaywright && (one('playwrightAll') !== '1' || !playwright || all('casePath').length || all('parentId').length || rerunOf !== undefined)) {
    return yield* list(request, 'playwrightAll=1 cere engine=playwright și ține locul cazurilor; nu se amestecă cu casePath sau cu o reluare.', 400);
  }
  if (playwright && (model !== 'auto' || target !== TEST_URL)) return yield* list(request, 'Playwright rulează fără model (model=auto) și doar pe app-test.', 400);
  // This batch's own runs stay out of the stages: a resent form computes what the first send did, never the next stage.
  const history = state.store.qualificationRuns().filter((run) => run.batchId !== requestId);
  const useless = state.store.useless();
  const groups = state.store.groups();
  const catalog = new Map(state.cases().map((entry) => [entry.path, entry]));
  // One call for every case this request may ask about; the single questions below then answer from memory.
  const named = new Set(all('casePath'));
  scenarioStates([...catalog.values()].filter((entry) => entry.playwright !== undefined && (everyPlaywright || named.has(entry.path))), history);
  // Every ready case skips one whose Playwright run, a full chain's included, is active on this version: else the busy
  // check below would refuse the whole batch for one case.
  const pending = (entry: Case) => history.some((run) => run.engine === 'playwright' && run.casePath === entry.path &&
    run.hash === entry.hash && (run.status === 'queued' || run.status === 'running'));
  const cases = everyPlaywright
    ? state.cases().filter((entry) => !isInvitation(entry.path) && entry.error === undefined && !playwrightRefusal(entry, history, useless, groups) && !pending(entry))
    : [...new Set(all('casePath'))].map((path) => catalog.get(path));
  if (everyPlaywright && cases.length === 0) return yield* list(request, 'Niciun test Playwright nu e gata pe versiunea curentă a cazului.', 409);
  if (cases.length === 0 || !cases.every((entry): entry is Case => entry !== undefined && entry.error === undefined)) return yield* list(request, 'Caz necunoscut sau invalid', 400);
  const local = cases.filter(entry => isInvitation(entry.path));
  if (local.length && (model !== 'auto' || verifyDb === 'false' || runMode || local.some(entry => inactive(entry, useless, groups)))) {
    return yield* list(request, 'Scenariile locale active rulează cu Playwright, fără model, cu baza izolată.', 409);
  }
  const refusal = (mode ? cases.filter(entry => !isInvitation(entry.path)).map((entry) => modeRefusal(entry, useless, groups)).find(Boolean) : undefined)
    ?? (playwright ? cases.filter(entry => !isInvitation(entry.path)).map((entry) => playwrightRefusal(entry, history, useless, groups)).find(Boolean) : undefined);
  if (refusal) return yield* list(request, refusal, 409);
  const defaultModel = state.store.defaultModel();
  const caseModels = state.store.caseModels();
  const preferred = (entry: Case) => caseModels.get(entry.path) ?? defaultModel;
  // A case without a Midscene stage (playwright absent, or a Playwright run) keeps the model rules it had before stages.
  const stages = cases.map((entry) => playwright || entry.playwright === undefined ? undefined
    : runMode === undefined ? nextStage(scenarioState(entry, history)) : runMode === 'small' ? 'small' : 'large');
  const placed = (entry: Case) => ({ ...entry, placement: groups.get(entry.path) ?? entry.placement });
  primeStageModels(state.models, cases.flatMap((entry) => [{ preferred: preferred(entry), entry: placed(entry) }, { preferred: preferred(entry) }]));
  primeModels(cases.map(({ path }) => ({ path, own: caseModels.get(path) })), state.models, defaultModel);
  const models = cases.map((entry, index) => {
    const stage = stages[index];
    return stage ? stageModel(stage, state.models, preferred(entry), placed(entry))
      : executionModel(entry.path, state.models, defaultModel, caseModels.get(entry.path));
  });
  const chains = runMode === 'full'
    ? cases.map((entry) => ({ smallModel: stageModel('small', state.models, preferred(entry)), playwright: entry.playwright === true }))
    : undefined;
  if (!playwright) {
    if (model !== 'auto' && models.some((resolved) => resolved !== model)) return yield* list(request, 'Modelul ales nu e modelul din setările cazurilor. Reîncarcă pagina.', 400);
    // '' or an id the console no longer offers (cases/eval/ always names Haiku); full also needs its small model now.
    const unavailable = cases.find((entry, index) => !isInvitation(entry.path) && (!state.models.includes(models[index]) || (chains && !state.models.includes(chains[index].smallModel))));
    if (unavailable) return yield* list(request, `Modelul pentru ${unavailable.path} nu este disponibil. Modifică setările cazului.`, 409);
  }

  const parentIds = all('parentId');
  if (parentIds.length > 1 || (rerunOf !== undefined && parentIds.length === 1 && parentIds[0] !== rerunOf)) return yield* list(request, 'Rularea de reluat e ambiguă', 400);
  const parentId = rerunOf ?? parentIds[0];
  let checkDb = verifyDb === undefined ? true : verifyDb === 'true';
  if (parentId !== undefined) {
    const parent = state.store.get(parentId);
    if (!parent) return yield* list(request, 'Rularea de reluat nu există', 404);
    if (cases.some((entry) => entry.path !== parent.casePath)) return yield* list(request, 'O reluare rulează doar cazul rulării ei', 400);
    if (parent.engine === 'playwright' && !playwright && !isInvitation(parent.casePath)) return yield* list(request, 'O rulare Playwright se reia tot cu Playwright.', 400);
    if (verifyDb === undefined) checkDb = parent.verifyDb !== false;
  }
  if (playwright && !checkDb) return yield* list(request, 'Playwright verifică mereu baza de date: verifyDb=true.', 400);

  const queuedAt = new Date().toISOString();
  const runs = cases.map(
    (entry, index): Run => ({
      id: runId(requestId, entry.path),
      casePath: entry.path,
      title: entry.title,
      status: 'queued',
      queuedAt,
      ...(playwright || isInvitation(entry.path) ? { engine: 'playwright' as const } : { model: models[index] }),
      ...(stages[index] ? { stage: stages[index] } : {}),
      // The case as it is now, not as it was when the parent ran.
      hash: entry.hash,
      batchId: requestId,
      ...(isInvitation(entry.path) ? { target: LOCAL } : target ? { target } : {}),
      ...(parentId ? { parentId } : {}),
      ...(isEval(entry.path) ? {} : { verifyDb: checkDb }),
      ...(runMode ? { mode: runMode } : {}),
      ...(chains ? { chain: chains[index] } : {}),
    }),
  );
  // Whether the small stage may start is the launch rule's answer; enqueue asks it again under its lock.
  if (runMode === 'small') {
    const past = runsByCase(history);
    const early = askLaunches(runs.map((run) => ({ run, runs: past.get(run.casePath) ?? [] }))).findIndex(({ refusal, step }) => refusal === 'needs' && step === 'large');
    if (early >= 0) return yield* list(request, `${runs[early].casePath} trece întâi etapa mare pe versiunea curentă.`, 409);
  }
  // The same requestId with other choices (model, verifyDb, target, parent, cases, engine, stage, mode, chain) is another
  // request under a used key: refuse it before queueing any of it. A run left on Auto gets its target when claimed, so Auto
  // matches any stored target. A browser run stored before verifyDb existed checked the database: it counts as true. A staged
  // or Playwright run also keys on the case version its stage was computed for. The runs a full chain added later to the
  // batch (continuedFrom) are not the form's.
  const sent = state.store.batch(requestId).filter((run) => run.continuedFrom === undefined);
  const reused = sent.length > 0 && (sent.length !== runs.length || runs.some((run) => {
    const stored = sent.find((other) => other.id === run.id);
    return !stored || stored.model !== run.model || stored.parentId !== run.parentId || (run.target !== undefined && stored.target !== run.target) ||
      (!isEval(run.casePath) && (stored.verifyDb ?? true) !== run.verifyDb) || stored.engine !== run.engine || stored.stage !== run.stage ||
      ((run.engine ?? run.stage) !== undefined && stored.hash !== run.hash) || stored.mode !== run.mode ||
      stored.chain?.smallModel !== run.chain?.smallModel || stored.chain?.playwright !== run.chain?.playwright;
  }));
  if (reused) return yield* list(request, 'Formularul a fost trimis deja cu alte alegeri. Reîncarcă pagina.', 409);
  if (!sent.length) {
    // A full chain, its continued runs included, runs alone on its case: nothing else starts while one of them is active.
    const busy = runs.find((run) => history.some((other) => other.casePath === run.casePath &&
      (other.status === 'queued' || other.status === 'running') && (run.mode === 'full' || other.mode === 'full')));
    if (busy) return yield* list(request, `${busy.casePath} are deja o rulare în coadă sau în lucru, iar un lanț full nu se suprapune cu alta.`, 409);
    // enqueue freezes these reviewers on each browser run; one that is no longer available stops the whole form here.
    const rules = state.store.caseReviews();
    const global = state.store.autoReviewModels();
    const stale = runs.find((run) => !isInvitation(run.casePath) && !isEval(run.casePath) && !(rules.get(run.casePath) ?? global).every(isReviewModel));
    if (stale) {
      const at = rules.has(stale.casePath) ? '/settings?case=' + encodeURIComponent(stale.casePath) : '/settings';
      return yield* list(request, 'Un model de verificare nu mai este disponibil. Alege din nou verificatorii.', 409, at);
    }
    state.store.enqueue(runs);
  }
  // A full chain goes on past its first run: one case opens its scenario page, several the run list.
  const back = runMode === 'full' ? (runs.length === 1 ? '/cases?case=' + encodeURIComponent(runs[0].casePath) : '/runs')
    : runs.length === 1 ? `/runs/${runs[0].id}` : tabHref('/runs', runs.every(run => isEval(run.casePath)));
  return HttpServerResponse.redirect(back, { status: 303 });
});

const unblock = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const target = form.one('target');
  if (!target || (target !== LOCAL && !state.targets.includes(target))) return yield* list(request, 'Țintă necunoscută', 400);
  const id = form.one('runId');
  if (form.all('runId').length && !id) return yield* list(request, 'Rulare invalidă', 400);
  state.store.unblock(target, id);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

// POST /runs/archive: csrf, archiveKey. Archives the finished runs the page counted; a set that changed since (a double
// click, a run that finished meanwhile) gets a 409 and nothing archived.
const archive = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const key = form.one('archiveKey');
  if (!key || !/^[0-9a-f]{64}$/.test(key)) return yield* list(request, 'Cheie de arhivare lipsă sau invalidă. Reîncarcă pagina.', 400);
  if (!state.store.archive(key)) return yield* list(request, 'Rulările terminate s-au schimbat între timp. Reîncarcă pagina și arhivează din nou.', 409);
  return HttpServerResponse.redirect('/runs?archive=1', { status: 303 });
});

// POST /runs/cancel: csrf, batchId. Takes the batch's queued runs out of the queue and stops the one running.
const cancel = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const batch = form.one('batchId');
  if (!batch) return yield* list(request, 'Lot lipsă sau invalid. Reîncarcă pagina.', 400);
  if (!state.store.cancel(batch)) return yield* list(request, 'Lotul s-a terminat sau e deja anulat.', 409);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

const REVIEW_FIELDS = new Set(['csrf', 'runId', 'model', 'detail', 'archive']);

// POST /runs/review: csrf, runId (repeated, 1-50), model (repeated, 1-3), detail=1 (from one run's page), archive=1.
// Only records the request: no worker starts here, and the client sends no verdict, text or agent.
const review = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (message: string) => list(request, message, 400);
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  if (names.some((name) => !REVIEW_FIELDS.has(name))) return yield* refuse('Cererea de verificare are un câmp necunoscut.');
  const ids = [...new Set(all('runId'))];
  const models = [...new Set(all('model'))];
  if (ids.length === 0 || ids.length > 50) return yield* refuse('Alege între 1 și 50 de rulări pentru verificare.');
  if (models.length === 0) return yield* refuse('Alege cel puțin un model pentru verificare.');
  if (!models.every(isReviewModel)) return yield* refuse('Model necunoscut. Alege un model din listă.');
  if (['detail', 'archive'].some((name) => all(name).length > 0 && one(name) !== '1')) return yield* refuse('detail și archive acceptă doar valoarea 1, o singură dată');
  const detail = one('detail') === '1';
  if (detail && ids.length !== 1) return yield* refuse('Pe această pagină poți verifica doar rularea deschisă.');
  if (!state.store.requestReviews(ids, models)) {
    return yield* list(request, 'Nicio verificare nouă. Alege teste în browser deja încheiate și modele care nu le-au verificat încă.', 409);
  }
  const back = detail ? `/runs/${encodeURIComponent(ids[0])}` : one('archive') ? '/runs?archive=1' : '/runs';
  return HttpServerResponse.redirect(back, { status: 303 });
});

// Settings change only from the console page: a request from the MCP adapter, which names itself in this header, is refused.
const fromAdapter = (request: HttpServerRequest.HttpServerRequest) => request.headers['x-midscene-client'] !== undefined;
const ADAPTER_REFUSED = 'Setările se schimbă doar din pagina consolei.';

// Mode on sends 1..N distinct available reviewers; any other mode sends none.
const reviewersError = (mode: string, models: readonly string[]) =>
  mode !== 'on' ? (models.length ? 'Verificatorii se aleg doar cu ON.' : undefined)
  : models.length === 0 ? 'ON cere cel puțin un verificator.'
  : new Set(models).size !== models.length ? 'Model trimis de două ori.'
  : !models.every(isReviewModel) ? 'Model necunoscut. Alege un model din listă.'
  : undefined;

const SETTINGS_FIELDS = new Set(['csrf', 'intent', 'runModel', 'mode', 'model']);

// POST /settings: csrf, intent=auto-review, runModel ('' = automatic, absent keeps the saved one), mode=on|off (absent:
// on when a model is sent), model (repeated, the reviewers of on). Run model and reviewers are saved together.
const settings = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (fromAdapter(request)) return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const refuse = (message: string) => list(request, message, 400, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  if (names.some((name) => !SETTINGS_FIELDS.has(name)) || ['intent', 'runModel', 'mode'].some((name) => all(name).length > 1)) {
    return yield* refuse('Setările au un câmp necunoscut sau trimis de două ori.');
  }
  if (one('intent') !== 'auto-review') return yield* refuse('Setare necunoscută.');
  const models = all('model');
  const mode = one('mode') ?? (models.length ? 'on' : 'off');
  if (mode !== 'on' && mode !== 'off') return yield* refuse('Alege ON sau OFF.');
  const wrong = reviewersError(mode, models);
  if (wrong) return yield* refuse(wrong);
  // The global model reaches every browser case without its own: it must run the native ones (any path outside
  // cases/e2e/ and cases/eval/ gets their list); cases/e2e/ may refuse it.
  const runModel = one('runModel');
  if (runModel && !eligibleModels('cases/', state.models).includes(runModel)) return yield* refuse('Modelul global trebuie să poată rula testele în browser.');
  state.store.setDefaults(runModel === undefined ? state.store.defaultModel() : runModel || undefined, mode === 'on' ? models : []);
  return HttpServerResponse.redirect('/settings?saved=1', { status: 303 });
});

const CASE_FIELDS = new Set(['csrf', 'intent', 'casePath', 'runModel', 'mode', 'model', 'back']);
const CASE_MODES = ['on', 'off', 'inherit', 'keep'];
// A page of the cases list; never another path or origin.
const BACK = /^\/cases(?:\?[!-~]*)?$/;

// POST /settings/case-review: csrf, intent=case-review, casePath (repeated), runModel (absent keeps each case's, ''
// inherits the global one, an id requires it), mode=on|off|inherit|keep (keep: each case's reviewers stay), model
// (repeated, the reviewers of on), back (optional). One write for the whole selection, or none. A case gone from the
// catalog may only have its saved settings reset.
const caseReview = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (fromAdapter(request)) return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const paths = [...new Set(all('casePath'))];
  const at = paths.length === 1 ? '/settings?case=' + encodeURIComponent(paths[0]) : '/settings';
  const refuse = (message: string) => list(request, message, 400, at);
  if (names.some((name) => !CASE_FIELDS.has(name)) || ['intent', 'runModel', 'mode', 'back'].some((name) => all(name).length > 1) ||
      one('intent') !== 'case-review') return yield* refuse('Regulă invalidă.');
  const mode = one('mode') ?? '';
  if (!CASE_MODES.includes(mode)) return yield* refuse('Alege ON, OFF, moștenit sau păstrat.');
  const models = all('model');
  const wrong = reviewersError(mode, models);
  if (wrong) return yield* refuse(wrong);
  const back = one('back');
  if (back !== undefined && !BACK.test(back)) return yield* refuse('Pagina de întoarcere nu e din consolă.');
  if (paths.length === 0) return yield* refuse('Alege un test în browser.');
  const runModel = one('runModel');
  const valid = new Set(state.cases().filter((entry) => !entry.error).map((entry) => entry.path));
  const saved = new Set([...state.store.caseModels().keys(), ...state.store.caseReviews().keys()]);
  const reset = !runModel && (mode === 'inherit' || mode === 'keep');
  for (const path of paths) {
    if (isInvitation(path)) return yield* refuse('Scenariile locale rulează fără model.');
    if (isEval(path)) return yield* refuse('Evaluările rulează doar cu modelul lor, fără verificare.');
    if (!valid.has(path) && !(reset && saved.has(path))) return yield* refuse('Test inexistent sau invalid.');
    if (runModel && !eligibleModels(path, state.models).includes(runModel)) return yield* refuse(`Modelul ${runModel} nu poate rula ${path}.`);
  }
  state.store.setPolicies(paths, {
    runModel: runModel === undefined ? undefined : runModel || null,
    reviews: mode === 'on' ? models : mode === 'off' ? [] : mode === 'inherit' ? null : undefined,
  });
  const done = paths.length === 1 && valid.has(paths[0]) ? at + '&saved=1' : '/settings?saved=1';
  return HttpServerResponse.redirect(back ?? done, { status: 303 });
});

// GET /automation: the read API of the local MCP adapter. Without its header the path answers like an unknown one.
const automation = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers['x-midscene-client'] !== 'stdio') return HttpServerResponse.empty({ status: 404 });
  return automationResponse(yield* ConsoleState, urlOf(request));
});

// 1-64 characters after trim, none of them a control character.
const LABEL = /^\P{Cc}{1,64}$/u;

// POST /cases/group: csrf, casePath (repeated), zone, group (optional), reset=1. Moves the cases to the zone and group,
// or back to the catalog's place with reset; it writes only case_groups and never queues a run.
const regroup = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (message: string) => list(request, message, 400, '/cases');
  const form = yield* readForm(request, '/cases');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one } = form;

  const known = new Set(state.cases().map((entry) => entry.path));
  const paths = [...new Set(all('casePath'))];
  if (paths.length === 0 || !paths.every((path) => known.has(path))) return yield* refuse('Caz necunoscut');
  if (['zone', 'group', 'reset'].some((name) => all(name).length > 1)) return yield* refuse('Câmp trimis de două ori');
  const reset = one('reset');
  if (reset !== undefined && reset !== '1') return yield* refuse('reset acceptă doar 1');
  if (reset) {
    state.store.setGroups(paths, null);
  } else {
    const zone = one('zone')?.trim() ?? '';
    const group = one('group')?.trim() ?? '';
    if (!LABEL.test(zone)) return yield* refuse('Categoria are 1-64 caractere, fără caractere de control');
    if (group !== '' && !LABEL.test(group)) return yield* refuse('Subcategoria are cel mult 64 de caractere, fără caractere de control');
    state.store.setGroups(paths, { zone, group });
  }
  return HttpServerResponse.redirect(tabHref('/cases', paths.every(isEval)), { status: 303 });
});

const CORRECTION_FIELDS = ['csrf', 'casePath', 'hash', 'author', 'body'];

// POST /cases/correction: csrf, casePath, hash, author, body, each exactly once. Appends a note to the case's current
// YAML revision: a hash other than the catalog's is a page read before the file changed (409). The console page sends its
// csrf; the MCP adapter (x-midscene-client: stdio) only its correction token; any other client header is refused.
const correct = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const client = request.headers['x-midscene-client'];
  if (client !== undefined && client !== 'stdio') return yield* list(request, 'Corecțiile se scriu doar din pagina consolei sau din adaptorul MCP.', 403, '/cases');
  const form = yield* readForm(request, '/cases', client === 'stdio' ? correctionToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const [path = '', hash = '', author = '', body = ''] = CORRECTION_FIELDS.slice(1).map((name) => form.one(name));
  const entry = state.cases().find((candidate) => candidate.path === path);
  const back = tabHref('/cases?case=' + encodeURIComponent(path), isEval(path));
  const refuse = (message: string, status = 400) => list(request, message, status, entry ? back : '/cases');
  if (form.names.length !== CORRECTION_FIELDS.length || CORRECTION_FIELDS.some((name) => form.one(name) === undefined)) {
    return yield* refuse('Corecția are un câmp lipsă, necunoscut sau trimis de două ori.');
  }
  if (!entry) return yield* refuse('Caz necunoscut');
  if (!author.trim() || author.trim().length > 100) return yield* refuse('Autorul are 1-100 caractere.');
  if (!body.trim() || body.trim().length > 1200) return yield* refuse('Corecția are 1-1200 caractere.');
  if (hash !== entry.hash || !/^[0-9a-f]{64}$/.test(hash)) return yield* refuse('Cazul s-a schimbat de când l-ai citit. Recitește-l și scrie corecția din nou.', 409);
  if (entry.error) return yield* refuse('Cazul nu are YAML valid. Repară fișierul înainte de corecție.');
  state.store.addCorrection(path, hash, author.trim(), body.trim());
  return HttpServerResponse.redirect(back, { status: 303 });
});

const triage = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/cases');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const path = form.one('casePath');
  const status = form.one('status');
  const id = form.one('runId');
  if (!path || !state.cases().some(entry => entry.path === path) ||
      (status !== 'useless' && status !== 'active') ||
      (form.all('runId').length && (!id || state.store.get(id)?.casePath !== path))) {
    return yield* list(request, 'Caz sau stare invalidă', 400, '/cases');
  }
  state.store.setUseless(path, status === 'useless');
  const back = id ? `/runs/${encodeURIComponent(id)}` : tabHref(status === 'active' ? '/cases?useless=1' : '/cases', isEval(path));
  return HttpServerResponse.redirect(back, { status: 303 });
});

// GET /cases/playwright?case=: the case's deterministic plan as a spec file to download, only while it may run as Playwright.
const exportPlaywright = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const path = urlOf(request).searchParams.get('case') ?? '';
  const entry = state.cases().find((candidate) => candidate.path === path && candidate.error === undefined);
  if (!entry) return yield* list(request, 'Caz necunoscut sau invalid', 404, '/cases');
  const refusal = playwrightRefusal(entry, state.store.qualificationRuns(), state.store.useless(), state.store.groups());
  if (refusal) return yield* list(request, refusal, 409, '/cases');
  const file = basename(path).replace(/\.ya?ml$/, '').replace(/[^\w.-]/g, '_') + '.spec.ts';
  return HttpServerResponse.text(playwrightSpec(path, entry.hash), {
    contentType: 'text/plain; charset=utf-8',
    headers: { 'content-disposition': `attachment; filename="${file}"` },
  });
});

export const consoleRoutes = HttpRouter.addAll([
  HttpRouter.route('GET', '/', show),
  HttpRouter.route('GET', '/dashboard', show),
  HttpRouter.route('GET', '/guide', show),
  HttpRouter.route('GET', '/runs/:id/videos/:file', serveVideo),
  HttpRouter.route('GET', '/runs/:id/rerun', showRerun),
  HttpRouter.route('GET', '/runs', show),
  HttpRouter.route('GET', '/cases', show),
  HttpRouter.route('GET', '/cases/playwright', exportPlaywright),
  HttpRouter.route('GET', '/settings', show),
  HttpRouter.route('POST', '/settings', settings),
  HttpRouter.route('POST', '/settings/case-review', caseReview),
  HttpRouter.route('GET', '/automation', automation),
  HttpRouter.route('POST', '/cases/group', regroup),
  HttpRouter.route('POST', '/cases/correction', correct),
  HttpRouter.route('POST', '/cases/triage', triage),
  HttpRouter.route('GET', '/runs/:id', showRun),
  HttpRouter.route('GET', '/runs/:id/report', reportRedirect),
  HttpRouter.route('GET', '/runs/:id/screenshots/:file', serveScreenshot),
  HttpRouter.route('POST', '/runs', submit),
  HttpRouter.route('POST', '/runs/unblock', unblock),
  HttpRouter.route('POST', '/runs/archive', archive),
  HttpRouter.route('POST', '/runs/cancel', cancel),
  HttpRouter.route('POST', '/runs/review', review),
  HttpRouter.route('POST', '/runs/:id/rerun', submit),
]).pipe(Layer.provide(guard((port) => `127.0.0.1:${port}`, CONSOLE_HEADERS)));

export const reportRoutes = HttpRouter.add('GET', '/report/:id', serveReport).pipe(
  Layer.provide(guard((port) => `127.0.0.2:${port}`, REPORT_HEADERS)),
);
