import { LOCAL } from './invitations.ts';
import { isLocalCase } from './local-cases.ts';
import { localRulePath } from './rattle-local.ts';
// HTTP side of the Midscene console. Pages and forms answer on 127.0.0.1; reports on 127.0.0.2, since a report is an
// active HTML page from a test run: it gets its own origin, a link signed for a minute and a CSP with no network.
// Every request must name the listening host (no DNS rebinding); a POST also needs the console's Origin and csrf token.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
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
import { isArchived, primeCases } from './categories.ts';
import { offeredModels, REVIEW_MODELS } from './models.ts';
import { playwrightSpec } from './playwright-plan.ts';
import {
  askArchiveKey, askBatch, askCancelled, askCaseRule, askEntries, askExport, askFormCorrection, askLaunchForm, askLot, askMark, askMove, askRerun,
  askReviewForm, askSender, askSettings, askUnblockForm, type CaseFlaw, type LaunchEntry, type SavedFlaw,
} from './rattle.ts';
import {
  askFormBody, askFormHead, askGuard, askPage, askRange, bodyLimit, isReport, isValidLink, linkExpiry, pageKind, refusalStatus, specName,
  takesAdapterToken, type Flaw,
} from './rattle-http.ts';
import { openScreenshot, openVideo, openVideoMp4, prepareVideoMp4, runArtifacts, videos } from './screenshots.ts';
import { isEval, openStore, runsByCase, type Run, type Store } from './store.ts';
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

// Why the HTTP boundary refuses a request, and with which status, is Rattle's to say: rattle/rules/05-http. Here are the words.
const WORDS: Partial<Record<Flaw, string>> = {
  Foreign: 'Refuzat: Host sau Origin străin',
  NotForm: 'Cererea nu e un formular',
  TooLarge: 'Formularul e prea mare',
  Unreadable: 'Formularul nu se poate citi',
  ExpiredForm: 'Formularul a expirat. Trimite-l din nou.',
  ExpiredLink: 'Linkul a expirat. Deschide raportul din nou din consolă.',
  UnknownCase: 'Scenariul nu e în catalog și nu are rulări.',
};
const refusal = (flaw: Flaw, headers?: Record<string, string>) =>
  HttpServerResponse.text(WORDS[flaw] ?? 'Refuzat', { status: refusalStatus(flaw), headers });

// The report's open file, when Rattle takes its path under a root and it is a regular file with nothing below the root a
// symlink. HTML a test left elsewhere in its run dir is page content, not a report.
// O_NOFOLLOW keeps the last part from turning into one after the check; O_NONBLOCK keeps a FIFO from hanging the open.
export function openReport(roots: string[], report: string | undefined): number | undefined {
  if (report === undefined) return undefined;
  const root = roots.find((root) => isReport(report, basename(root), relative(root, report)));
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

const signature = (key: Buffer, id: string, expires: number) => createHmac('sha256', key).update(`${id}\n${expires}`).digest();

export function reportLink(state: ConsoleState['Service'], id: string, now = Date.now()): string {
  const expires = linkExpiry(now);
  const sig = signature(state.key, id, expires).toString('hex');
  return `http://127.0.0.2:${state.port}/report/${encodeURIComponent(id)}?expires=${expires}&sig=${sig}`;
}

const validLink = (key: Buffer, id: string, url: URL) => {
  const expires = Number(url.searchParams.get('expires'));
  const sig = Buffer.from(url.searchParams.get('sig') ?? '', 'hex');
  const expected = signature(key, id, expires);
  return isValidLink(expires, Date.now(), sig.length === expected.length && timingSafeEqual(sig, expected));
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
          const flaw = askGuard(request, host);
          return flaw ? Effect.succeed(refusal(flaw, headers)) : Effect.andThen(append, httpEffect);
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

/** run is the run the page is about: null for one that does not exist, undefined for a page about none. */
const page = Effect.fnUntraced(function* (url: URL, message?: string, status = 200, run?: Run | null) {
  const state = yield* ConsoleState;
  const groups = state.store.groups();
  // Copies: the catalog's entries stay as the catalog gave them.
  const cases = state.cases().map((entry) => {
    const placement = groups.get(entry.path);
    return placement ? { ...entry, placement } : entry;
  });
  primeCases(cases);
  const { store } = state;
  const opened = pageKind(url.pathname);
  const filters = Object.fromEntries(url.searchParams);
  // /cases?case= is one case's whole history, archived runs included: a catalog case, or a path that only has runs left.
  const named = opened === 'Cases' ? url.searchParams.get('case') : null;
  const found = named === null ? undefined : store.scenario(named);
  const { flaw, source, is_archive: archive } = askPage({
    page: opened, isCaseNamed: named !== null, hasRuns: !!found?.runs.length, isInCatalog: cases.some((entry) => entry.path === named),
    run: run === undefined ? 'NotAsked' : run === null ? 'Missing' : store.isArchived(run.id) ? 'Archived' : 'Current', archive: filters.archive,
  });
  if (flaw) {
    status = refusalStatus(flaw);
    // views.ts renders its own page for a missing run.
    message ??= WORDS[flaw];
  }
  const scenario = source === 'Scenario' ? found : undefined;
  const history = source === 'History' ? store.listRuns(filters, cases, groups) : undefined;
  const overview = opened === 'Overview' || opened === 'Cases';
  const runs = scenario?.runs ?? history?.runs ??
    (source === 'Current' ? store.listCurrent() : source === 'Run' && run ? [run, ...store.reruns(run.id)] : []);
  const kind = kindOf({ url, runs });
  const view: View = {
    version: state.version, useless: store.useless(),
    url, runs, cases, models: state.models, targets: state.targets, csrf: state.csrf, history,
    totals: store.totals(kind), archivedTotals: archive ? store.totals(kind, true) : undefined,
    media: history?.media ?? (overview ? store.mediaMap(runs.map(entry => entry.id)) : undefined),
    reviews: history || run || scenario ? store.reviews(runs.map(entry => entry.id)) : undefined,
    scenario, scenarioSummaries: opened === 'Cases' && named === null ? store.scenarioSummaries() : undefined,
    archive, ...(history && !archive ? { ...store.archiveBatch(), activeBatches: store.activeBatches() } : {}),
    ...policies(store), releaseOf, areas: areas(),
    // Archived and off-page runs too: the stage a launch or rerun proposes is the one POST /runs computes.
    qualificationRuns: overview || history || run ? store.qualificationRuns() : undefined,
  };
  if (message !== undefined) view.message = message;
  if (opened === 'Guide') {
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
  return yield* page(urlOf(request), undefined, 200, (yield* ConsoleState).store.get(id) ?? null);
});

const reportRedirect = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return yield* list(request, 'Rularea nu are raport de deschis', refusalStatus('NoReport'));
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
  if (!validLink(state.key, id, urlOf(request))) return refusal('ExpiredLink');
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return HttpServerResponse.text('Raport inexistent', { status: refusalStatus('NoReport') });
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

const serveVideo = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '', file = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  let video: { fd: number; contentType: 'video/webm' | 'video/mp4'; size: number } | undefined;
  if (run && file.endsWith('.mp4')) {
    const ready = yield* Effect.promise(() => prepareVideoMp4(state.roots, run, file));
    if (ready === 'unavailable') return HttpServerResponse.text('Conversia MP4 nu este disponibilă (lipsește ffmpeg)', { status: 503 });
    if (ready === 'failed') return HttpServerResponse.text('Nu am putut converti filmul în MP4', { status: 500 });
    if (ready === 'ok') video = openVideoMp4(state.roots, run, file);
  } else if (run) {
    video = openVideo(state.roots, run, file);
  }
  if (!video) return HttpServerResponse.text('Film inexistent', { status: 404 });
  const { fd, size, contentType } = video;
  const headers: Record<string, string> = { 'accept-ranges': 'bytes' };
  let range: ReturnType<typeof askRange>;
  try {
    range = askRange(request, size);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  if (range.tag === 'Unsatisfiable') {
    closeSync(fd);
    headers['content-range'] = `bytes */${size}`;
    return HttpServerResponse.empty({ status: refusalStatus('BadRange'), headers });
  }
  const part = range.tag === 'Part' ? range.value : undefined;
  const [start, end] = part ? [Number(part.start), Number(part.end)] : [0, size - 1];
  if (part) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  return HttpServerResponse.stream(NodeStream.fromReadable({ evaluate: () => createReadStream('', { fd, start, end }) }), {
    status: part ? 206 : 200, headers, contentType, contentLength: end - start + 1,
  });
});

const showRerun = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const { id = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  if (!run) return HttpServerResponse.text('Rulare inexistentă', { status: refusalStatus('NoRun') });
  if (!askRerun(state.targets.length, run.status)) {
    return HttpServerResponse.text('Reluarea nu este disponibilă', { status: 409 });
  }
  const fragment = renderRerun({
    url: urlOf(yield* HttpServerRequest.HttpServerRequest), runs: [run],
    cases: state.cases(), models: state.models, targets: state.targets, csrf: state.csrf, ...policies(state.store),
    qualificationRuns: state.store.qualificationRuns(),
  }, run);
  return HttpServerResponse.text(fragment, { contentType: 'text/html; charset=utf-8' });
});

type Case = View['cases'][number];

// The checks of every console form after the guard's Host and Origin: urlencoded, size, csrf (or the token passed). A
// refusal comes back as the page at path to send; otherwise the readers of the form's fields.
const readForm = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, path: string, token?: string) {
  const state = yield* ConsoleState;
  const refuse = (flaw: Flaw) => list(request, WORDS[flaw] ?? 'Refuzat', refusalStatus(flaw), path);
  const head = askFormHead(request);
  if (head) return yield* refuse(head);
  const read = yield* request.urlParamsBody.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(bodyLimit('Form'))),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const form = read ?? UrlParams.empty;
  const all = (name: string) => UrlParams.getAll(form, name);
  const one = (name: string) => (all(name).length === 1 ? all(name)[0] : undefined);

  const csrf = Buffer.from(all('csrf')[0] ?? '');
  const expected = Buffer.from(token ?? state.csrf);
  const flaw = askFormBody(read !== undefined, all('csrf').length, csrf.length === expected.length && timingSafeEqual(csrf, expected));
  if (flaw) return yield* refuse(flaw);
  return { all, one, names: form.params.map(([name]) => name) };
});

// Why a form or its cases are refused is Rattle's to say: rattle/rules/04-admit. Here are the words for it.
type Refusal = readonly [message: string, status: number];

const FORM_REFUSALS: Record<NonNullable<ReturnType<typeof askLaunchForm>['flaw']>, Refusal> = {
  // The disabled form in views.ts is not a guard: with no target no run could ever start, Auto included.
  'no-target': ['Nu există nicio țintă de execuție, deci consola nu pornește rulări.', 409],
  fields: ['Cererea are un câmp necunoscut.', 400],
  request: ['Lipsește requestId. Reîncarcă pagina.', 400],
  model: ['Model necunoscut', 400],
  target: ['Țintă necunoscută', 400],
  checks: ['verifyDb acceptă doar true sau false, o singură dată', 400],
  program: ['Modul se alege doar din pagina consolei.', 403],
  mode: ['mode acceptă doar large, small, full sau playwright, o singură dată', 400],
  mixed: ['Un mod nu se amestecă cu engine, playwrightAll sau o reluare.', 400],
  'mode-model': ['Un mod alege singur modelul: model=auto.', 400],
  'mode-target': ['full și playwright rulează doar pe app-test, cu verifyDb=true.', 400],
  engine: ['engine acceptă doar playwright, o singură dată', 400],
  every: ['playwrightAll=1 cere engine=playwright și ține locul cazurilor; nu se amestecă cu casePath sau cu o reluare.', 400],
  playwright: ['Playwright rulează fără model (model=auto) și doar pe app-test.', 400],
};

const UNKNOWN_CASE: Refusal = ['Caz necunoscut sau invalid', 400];
const NONE_READY: Refusal = ['Niciun test Playwright nu e gata pe versiunea curentă a cazului.', 409];
const caseRefusal = (flaw: CaseFlaw, path: string): Refusal => ({
  unknown: UNKNOWN_CASE,
  skipped: NONE_READY,
  local: ['Scenariile locale active rulează cu Playwright, fără model, cu baza izolată.', 409],
  'not-staged': [`${path} nu e un scenariu de calificare din rădăcina cases/.`, 409],
  useless: [`${path} este marcat inutil.`, 409],
  archived: [`${path} este în Arhivă.`, 409],
  visual: [`${path} este vizual: rulează doar cu Midscene.`, 409],
  'no-plan': [`${path} nu are test Playwright.`, 409],
  'too-early': [`${path} trece întâi etapele Midscene mare și mică pe versiunea curentă.`, 409],
  'other-model': ['Modelul ales nu e modelul din setările cazurilor. Reîncarcă pagina.', 400],
  unavailable: [`Modelul pentru ${path} nu este disponibil. Modifică setările cazului.`, 409],
  'needs-large': [`${path} trece întâi etapa mare pe versiunea curentă.`, 409],
} satisfies Record<CaseFlaw, Refusal>)[flaw];

const LOT_REFUSALS: Record<Exclude<ReturnType<typeof askLot>['flaw'], 'case' | undefined>, Refusal> = {
  'none-ready': NONE_READY,
  'no-cases': UNKNOWN_CASE,
  parents: ['Rularea de reluat e ambiguă', 400],
  'no-parent': ['Rularea de reluat nu există', 404],
  'other-case': ['O reluare rulează doar cazul rulării ei', 400],
  engine: ['O rulare Playwright se reia tot cu Playwright.', 400],
  checks: ['Playwright verifică mereu baza de date: verifyDb=true.', 400],
};

// The cases as the launch rules read them, with their saved marks, places and models. One the catalog lacks, or has with
// an error, is unknown.
function launchEntries(state: ConsoleState['Service'], paths: readonly string[], catalog: ReadonlyMap<string, Case>): LaunchEntry[] {
  const { store } = state;
  const [useless, groups, own, global] = [store.useless(), store.groups(), store.caseModels(), store.defaultModel()];
  const placed = (entry: Case) => ({ ...entry, placement: groups.get(entry.path) ?? entry.placement });
  const known = (path: string) => { const entry = catalog.get(path); return entry?.error === undefined ? entry : undefined; };
  primeCases(paths.flatMap((path) => { const entry = known(path); return entry ? [placed(entry)] : []; }));
  return paths.map((path) => {
    const entry = known(path);
    if (!entry) return { path, hash: '', known: false, useless: false, archived: false };
    return {
      path, hash: entry.hash, playwright: entry.playwright, known: true, useless: useless.has(path), archived: isArchived(placed(entry)),
      global, own: own.get(path),
    };
  });
}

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
  const mcp = takesAdapterToken(request, rerunOf !== undefined);
  const form = yield* readForm(request, '/runs', mcp ? automationToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const { flaw, way } = askLaunchForm({
    names, requests: all('requestId'), models: all('model'), targets: all('target'), checks: all('verifyDb'), modes: all('mode'),
    engines: all('engine'), everies: all('playwrightAll'), cases: all('casePath').length, parents: all('parentId').length,
    rerun: rerunOf !== undefined, client: request.headers['x-midscene-client'], offered: state.models, known: state.targets, test: TEST_URL,
  });
  if (flaw) return yield* list(request, ...FORM_REFUSALS[flaw]);
  // Rattle has refused a form without one of them.
  const [requestId, model, target] = [one('requestId')!, one('model')!, one('target')!];
  // This batch's own runs stay out of the stages: a resent form computes what the first send did, never the next stage.
  const past = runsByCase(state.store.qualificationRuns().filter((run) => run.batchId !== requestId));
  const catalog = new Map(state.cases().map((entry) => [entry.path, entry]));
  const paths = way.every ? [...catalog.keys()] : [...new Set(all('casePath'))];
  const models = offeredModels(state.models);
  const answers = askEntries(launchEntries(state, paths, catalog).map((entry) => (
    { way, model, entry: { ...entry, path: localRulePath(entry.path) }, models, runs: past.get(entry.path) ?? [] })));
  // Every ready case leaves out the others; a case that was named has to be ready.
  const cases = paths.map((path, at) => ({ path, answer: answers[at] })).filter(({ answer }) => !way.every || !answer.flaw);

  const parentIds = all('parentId');
  const parentId = rerunOf ?? parentIds[0];
  const parent = parentId === undefined ? undefined : state.store.get(parentId);
  const lot = askLot({
    way, cases: cases.map(({ path, answer }) => ({ path, flaw: answer.flaw })), parents: parentIds, rerun: rerunOf,
    parent: parent && { path: parent.casePath, engine: parent.engine, verifyDb: parent.verifyDb },
  });
  if (lot.flaw === 'case') return yield* list(request, ...caseRefusal(cases[lot.at].answer.flaw!, cases[lot.at].path));
  if (lot.flaw) return yield* list(request, ...LOT_REFUSALS[lot.flaw]);

  const queuedAt = new Date().toISOString();
  const runs = cases.map(({ path, answer }): Run => {
    const entry = catalog.get(path)!;
    return {
      id: runId(requestId, path),
      casePath: path,
      title: entry.title,
      status: 'queued',
      queuedAt,
      ...(answer.engine ? { engine: 'playwright' as const } : { model: answer.model }),
      ...(answer.stage ? { stage: answer.stage } : {}),
      // The case as it is now, not as it was when the parent ran.
      hash: entry.hash,
      batchId: requestId,
      ...(isLocalCase(path) ? { target: LOCAL } : target ? { target } : {}),
      ...(parentId ? { parentId } : {}),
      ...(isEval(path) ? {} : { verifyDb: lot.checks }),
      // The run keeps large, small or full; mode=playwright is a plain engine=playwright run.
      ...(way.mode && way.mode !== 'playwright' ? { mode: way.mode } : {}),
      ...(way.mode === 'full' ? { chain: { smallModel: answer.small, playwright: entry.playwright === true } } : {}),
    };
  });
  // The same requestId with other choices (model, verifyDb, target, parent, cases, engine, stage, mode, chain) is another
  // request under a used key. enqueue freezes the reviewers on each browser run; one that is no longer available stops the
  // whole form here.
  const rules = state.store.caseReviews();
  const { turn, at, page: next } = askBatch({
    planned: runs.map((run) => ({ run, reviewers: rules.get(run.casePath), others: past.get(run.casePath) ?? [] })),
    stored: state.store.batch(requestId), reviewers: state.store.autoReviewModels(), known: REVIEW_MODELS,
  });
  if (turn === 'other-choices') return yield* list(request, 'Formularul a fost trimis deja cu alte alegeri. Reîncarcă pagina.', 409);
  if (turn === 'busy') return yield* list(request, `${runs[at].casePath} are deja o rulare în coadă sau în lucru, iar un lanț full nu se suprapune cu alta.`, 409);
  if (turn === 'own-reviewer' || turn === 'shared-reviewer') {
    const page = turn === 'own-reviewer' ? '/settings?case=' + encodeURIComponent(runs[at].casePath) : '/settings';
    return yield* list(request, 'Un model de verificare nu mai este disponibil. Alege din nou verificatorii.', 409, page);
  }
  if (turn === 'queue') state.store.enqueue(runs);
  const back = next === 'scenario' ? '/cases?case=' + encodeURIComponent(runs[0].casePath)
    : next === 'run' ? `/runs/${runs[0].id}` : tabHref('/runs', next === 'evaluations');
  return HttpServerResponse.redirect(back, { status: 303 });
});

const unblock = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const flaw = askUnblockForm(form.all('target'), form.all('runId'), state.targets);
  if (flaw) return yield* list(request, { target: 'Țintă necunoscută', run: 'Rulare invalidă' }[flaw], 400);
  state.store.unblock(form.one('target')!, form.one('runId'));
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

// POST /runs/archive: csrf, archiveKey. Archives the finished runs the page counted; a set that changed since (a double
// click, a run that finished meanwhile) gets a 409 and nothing archived.
const archive = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  if (!askArchiveKey(form.all('archiveKey'))) return yield* list(request, 'Cheie de arhivare lipsă sau invalidă. Reîncarcă pagina.', 400);
  if (!state.store.archive(form.one('archiveKey')!)) return yield* list(request, 'Rulările terminate s-au schimbat între timp. Reîncarcă pagina și arhivează din nou.', 409);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

// POST /runs/cancel: csrf, batchId. Takes the batch's queued runs out of the queue and stops the one running.
const cancel = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  if (!askCancelled(form.all('batchId'))) return yield* list(request, 'Lot lipsă sau invalid. Reîncarcă pagina.', 400);
  if (!state.store.cancel(form.one('batchId')!)) return yield* list(request, 'Lotul s-a terminat sau e deja anulat.', 409);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

const REVIEW_REFUSALS = {
  fields: 'Cererea de verificare are un câmp necunoscut.', runs: 'Alege între 1 și 50 de rulări pentru verificare.',
  'no-model': 'Alege cel puțin un model pentru verificare.', model: 'Model necunoscut. Alege un model din listă.',
  flag: 'detail și archive acceptă doar valoarea 1, o singură dată', detail: 'Pe această pagină poți verifica doar rularea deschisă.',
};

// POST /runs/review: csrf, runId (repeated, 1-50), model (repeated, 1-3), detail=1 (from one run's page), archive=1.
// Only records the request: no worker starts here, and the client sends no verdict, text or agent.
const review = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, names } = form;
  const ids = [...new Set(all('runId'))];
  const models = [...new Set(all('model'))];
  const { flaw, page: next } = askReviewForm({ names, runs: ids.length, models, details: all('detail'), archives: all('archive'), known: REVIEW_MODELS });
  if (flaw) return yield* list(request, REVIEW_REFUSALS[flaw], 400);
  if (!state.store.requestReviews(ids, models)) {
    return yield* list(request, 'Nicio verificare nouă. Alege teste în browser deja încheiate și modele care nu le-au verificat încă.', 409);
  }
  const back = { run: `/runs/${encodeURIComponent(ids[0])}`, archive: '/runs?archive=1', list: '/runs' }[next];
  return HttpServerResponse.redirect(back, { status: 303 });
});

// Settings change only from the console page: a request that names its program in this header, as the MCP adapter does, is refused.
const isPage = (request: HttpServerRequest.HttpServerRequest) => askSender(request.headers['x-midscene-client']) === 'page';
const ADAPTER_REFUSED = 'Setările se schimbă doar din pagina consolei.';

const SAVED_REFUSALS: Record<SavedFlaw, string> = {
  fields: 'Setările au un câmp necunoscut sau trimis de două ori.', intent: 'Setare necunoscută.', mode: 'Alege ON sau OFF.',
  'not-on': 'Verificatorii se aleg doar cu ON.', 'no-reviewer': 'ON cere cel puțin un verificator.', twice: 'Model trimis de două ori.',
  reviewer: 'Model necunoscut. Alege un model din listă.', 'run-model': 'Modelul global trebuie să poată rula testele în browser.',
  back: 'Pagina de întoarcere nu e din consolă.', 'no-case': 'Alege un test în browser.', local: 'Scenariile locale rulează fără model.',
  evaluation: 'Evaluările rulează doar cu modelul lor, fără verificare.', 'unknown-case': 'Test inexistent sau invalid.',
};
const savedForm = ({ models }: ConsoleState['Service'], all: (name: string) => readonly string[], names: readonly string[]) => ({
  names, intents: all('intent'), runModels: all('runModel'), modes: all('mode'), models: all('model'), known: REVIEW_MODELS, offered: offeredModels(models),
});

// POST /settings: csrf, intent=auto-review, runModel ('' = automatic, absent keeps the saved one), mode=on|off (absent:
// on when a model is sent), model (repeated, the reviewers of on). Run model and reviewers are saved together.
const settings = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!isPage(request)) return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { flaw, reviewers, runModel } = askSettings(savedForm(state, form.all, form.names));
  if (flaw) return yield* list(request, SAVED_REFUSALS[flaw], 400, '/settings');
  const model = { keep: state.store.defaultModel(), clear: undefined, set: form.one('runModel') }[runModel];
  state.store.setDefaults(model, reviewers === 'on' ? form.all('model') : []);
  return HttpServerResponse.redirect('/settings?saved=1', { status: 303 });
});

// POST /settings/case-review: csrf, intent=case-review, casePath (repeated), runModel (absent keeps each case's, ''
// inherits the global one, an id requires it), mode=on|off|inherit|keep (keep: each case's reviewers stay), model
// (repeated, the reviewers of on), back (optional). One write for the whole selection, or none. A case gone from the
// catalog may only have its saved settings reset.
const caseReview = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!isPage(request)) return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const paths = [...new Set(all('casePath'))];
  const page = paths.length === 1 ? '/settings?case=' + encodeURIComponent(paths[0]) : '/settings';
  const valid = new Set(state.cases().filter((entry) => !entry.error).map((entry) => entry.path));
  const saved = new Set([...state.store.caseModels().keys(), ...state.store.caseReviews().keys()]);
  const { flaw, at, reviewers, runModel, page: next } = askCaseRule({
    ...savedForm(state, all, names), backs: all('back'), cases: paths.map((path) => ({ path, valid: valid.has(path), saved: saved.has(path) })),
  });
  if (flaw) {
    const own: Partial<Record<SavedFlaw, string>> = {
      fields: 'Regulă invalidă.', mode: 'Alege ON, OFF, moștenit sau păstrat.', 'run-model': `Modelul ${one('runModel')} nu poate rula ${paths[at]}.`,
    };
    return yield* list(request, own[flaw] ?? SAVED_REFUSALS[flaw], 400, page);
  }
  state.store.setPolicies(paths, {
    runModel: { keep: undefined, clear: null, set: one('runModel') }[runModel],
    reviews: { keep: undefined, inherit: null, off: [], on: all('model') }[reviewers],
  });
  return HttpServerResponse.redirect({ sent: one('back')!, case: page + '&saved=1', settings: '/settings?saved=1' }[next], { status: 303 });
});

// GET /automation: the read API of the local MCP adapter. Without its header the path answers like an unknown one.
const automation = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers['x-midscene-client'] !== 'stdio') return HttpServerResponse.empty({ status: 404 });
  return automationResponse(yield* ConsoleState, urlOf(request));
});

const MOVE_FLAWS = {
  case: 'Caz necunoscut', twice: 'Câmp trimis de două ori', 'bad-reset': 'reset acceptă doar 1',
  zone: 'Categoria are 1-64 caractere, fără caractere de control', group: 'Subcategoria are cel mult 64 de caractere, fără caractere de control',
};

// POST /cases/group: csrf, casePath (repeated), zone, group (optional), reset=1. Moves the cases to the zone and group,
// or back to the catalog's place with reset; it writes only case_groups and never queues a run.
const regroup = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (message: string) => list(request, message, 400, '/cases');
  const form = yield* readForm(request, '/cases');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const typed = (name: string) => form.all(name).map((value) => value.trim());
  const paths = [...new Set(form.all('casePath'))];
  const [zones, groups] = [typed('zone'), typed('group')];
  const { answer, evals } = askMove({ paths, known: state.cases().map((entry) => entry.path), zones, groups, resets: form.all('reset') });
  if (answer !== 'place' && answer !== 'reset') return yield* refuse(MOVE_FLAWS[answer]);
  state.store.setGroups(paths, answer === 'reset' ? null : { zone: zones[0], group: groups[0] ?? '' });
  return HttpServerResponse.redirect(tabHref('/cases', evals), { status: 303 });
});

const CORRECTION_FLAWS = {
  fields: 'Corecția are un câmp lipsă, necunoscut sau trimis de două ori.', case: 'Caz necunoscut', author: 'Autorul are 1-100 caractere.',
  body: 'Corecția are 1-1200 caractere.', stale: 'Cazul s-a schimbat de când l-ai citit. Recitește-l și scrie corecția din nou.',
  broken: 'Cazul nu are YAML valid. Repară fișierul înainte de corecție.',
};

// POST /cases/correction: csrf, casePath, hash, author, body, each exactly once. Appends a note to the case's current
// YAML revision: a hash other than the catalog's is a page read before the file changed (409). The console page sends its
// csrf; the MCP adapter (x-midscene-client: stdio) only its correction token; any other client header is refused.
const correct = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const sender = askSender(request.headers['x-midscene-client']);
  if (sender === 'stranger') return yield* list(request, 'Corecțiile se scriu doar din pagina consolei sau din adaptorul MCP.', 403, '/cases');
  const form = yield* readForm(request, '/cases', sender === 'adapter' ? correctionToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const [path, hash] = [form.one('casePath'), form.one('hash')];
  const [author, body] = [form.one('author')?.trim(), form.one('body')?.trim()];
  const entry = state.cases().find((candidate) => candidate.path === path);
  const back = tabHref('/cases?case=' + encodeURIComponent(path ?? ''), isEval(path ?? ''));
  const flaw = askFormCorrection({ count: form.names.length, path, hash, author, body, entry });
  if (flaw) return yield* list(request, CORRECTION_FLAWS[flaw], flaw === 'stale' ? 409 : 400, entry ? back : '/cases');
  // Rattle has refused a form without one of them.
  state.store.addCorrection(path!, hash!, author!, body!);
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
  const { mark, back: page } = askMark({
    path, known: state.cases().some(entry => entry.path === path), status, runs: form.all('runId').length, run: id,
    runPath: id === undefined ? undefined : state.store.get(id)?.casePath,
  });
  if (!mark) return yield* list(request, 'Caz sau stare invalidă', 400, '/cases');
  // A mark needs a path, and the page of a run its id.
  state.store.setUseless(path!, mark === 'useless');
  const back = page === 'run' ? `/runs/${encodeURIComponent(id!)}` : tabHref(page === 'useless' ? '/cases?useless=1' : '/cases', isEval(path!));
  return HttpServerResponse.redirect(back, { status: 303 });
});

// GET /cases/playwright?case=: the case's deterministic plan as a spec file to download, only while it may run as Playwright.
const exportPlaywright = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const path = urlOf(request).searchParams.get('case') ?? '';
  const catalog = new Map(state.cases().map((entry) => [entry.path, entry]));
  const [entry] = launchEntries(state, [path], catalog);
  const flaw = askExport(entry, runsByCase(state.store.qualificationRuns()).get(path) ?? []);
  if (flaw === 'unknown') return yield* list(request, UNKNOWN_CASE[0], 404, '/cases');
  if (flaw) return yield* list(request, ...caseRefusal(flaw, path), '/cases');
  return HttpServerResponse.text(playwrightSpec(path, entry.hash), {
    contentType: 'text/plain; charset=utf-8',
    headers: { 'content-disposition': `attachment; filename="${specName(path)}"` },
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
