import { isInvitation, LOCAL } from './invitations.ts';
// The console's pages, rendered on the server: the run history, one run, the cases. render() is pure: the server
// passes the data and the request URL and gets the whole document back. Every value goes through `html`, which
// escapes it, and the page script only moves nodes the server rendered: no markup is ever built from data.
import { site } from './site.ts';
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { BrowserVerb, DbNode, Title, Verb } from '../rattle/rules/10-record/record_wire/ts/codec.ts';
import { askDbSummary, askErrorSummary, askFirstFailed, askHealth } from './rattle-result.ts';
import { askAutoOff, askCaseModel, askRerun, askReviewable, askReviewList, askSetupFailed, askStepTitle, askTitleCut, type StepInput } from './rattle-views.ts';
import { canonicalNode, shortPaths } from './result.ts';
import { isEval, isSlow, latestReviews, pageKind, primeReviews, primeSlow, primeZones, requiredAnswers, reviewState, snapshotHistory, zoneMatches, type Review, type Run, type Status, type RunMedia, type Store, type ActiveBatch } from './store.ts';
import { REVIEW_MODELS, modelLabel, hasImages, executionModel, eligibleModels, primeModels, TRIAGE } from './models.ts';
import { Html, html, type Part } from './html.ts';
import { icon as lucide } from './icons.ts';
import { ARCHIVE, BROWSER_GROUPS, CHAT, compareGroups, compareZones, isArchived, placement, type CategoryCase } from './categories.ts';
import type { Action, Step } from './steps.ts';
import type { FlowEvidence, Frame } from './screenshots.ts';
import { css } from './style.ts';
import { guide, logo, mark } from './guide.ts';
import type { Scenario, ScenarioSummary } from './scenarios.ts';
import { card, runStage, scenarioPage, stageBand, stagedModel } from './scenario-page.ts';
import { modeTag, runModes } from './run-modes.ts';
import { runTags } from './run-tags.ts';

export interface View {
  url: URL;
  version?: string;
  useless?: Set<string>;
  runs: Run[];
  media?: Map<string, RunMedia>;
  totals?: ReturnType<Store['totals']>;
  archivedTotals?: ReturnType<Store['totals']>;
  history?: ReturnType<Store['listRuns']>;
  steps?: Step[];
  videos?: { file: string; size: number }[];
  guideFilm?: { run: Run; films: NonNullable<View['videos']> };
  // placement: the zone and subgroup saved from /cases, which win over the ones derived from the tags.
  // playwright: true a deterministic case, false a visual one, absent an older case outside the qualification.
  cases: (CategoryCase & { title: string; hash: string; error?: string; playwright?: boolean })[];
  // The whole newest-first history the qualification reads; without it, runs.
  qualificationRuns?: Run[];
  scenario?: Scenario;
  scenarioSummaries?: Map<string, ScenarioSummary>;
  models: string[];
  targets: string[];
  csrf: string;
  message?: string;
  // The saved captures of the run on /runs/:id, oldest first; capturedAt is epoch ms. Left out on other pages.
  screenshots?: { file: string; capturedAt?: number }[];
  // Every capture in time order, a return to an earlier image included; stepIndices point into steps.
  frames?: Frame[];
  // Why an e2e preparation stopped: the failed dependency scenario, its operation and the app chat model.
  flowEvidence?: FlowEvidence;
  // True on /runs?archive=1 and on an archived run's page. archiveKey names the batch POST /runs/archive moves;
  // archiveCount is that batch's size: every finished run, both kinds, whatever the filters.
  archive?: boolean;
  archiveKey?: string;
  archiveCount?: number;
  // The batches with queued or running runs, on the current /runs only: what POST /runs/cancel can stop.
  activeBatches?: ActiveBatch[];
  // The run's analyses on /runs/:id, newest first as the caller orders them; videoSec is a second in its one film.
  analyses?: ReadonlyArray<{ body: string; author: string; createdAt: string; videoSec?: number }>;
  // The AI reviews by run id, newest first; only finished browser runs show them.
  reviews?: Map<string, Review[]>;
  defaultModel?: string;
  caseModels?: Map<string, string>;
  // Absent case reviews inherit the global list; an empty case list explicitly disables review.
  autoReviewModels?: string[];
  caseReviews?: Map<string, readonly string[]>;
  // The tags of a run: its app release as git describe prints it, and the pack/cube/action of its case.
  releaseOf?: (run: Run) => string | undefined;
  areas?: Record<string, string>;
}

const glyph = (name: string) => new Html(lucide(name));

// Runs are "rulări" (feminine), steps are "pași" (masculine): the labels agree with each.
const STATUS: Record<Status, { one: string; many: string; icon: string }> = {
  passed: { one: 'Reușită', many: 'Reușite', icon: 'circle-check' },
  failed: { one: 'Picată', many: 'Picate', icon: 'circle-x' },
  error: { one: 'Eroare', many: 'Erori', icon: 'triangle-alert' },
  interrupted: { one: 'Întreruptă', many: 'Întrerupte', icon: 'circle-stop' },
  running: { one: 'Rulează', many: 'Rulează', icon: 'loader-circle' },
  queued: { one: 'În coadă', many: 'În coadă', icon: 'clock' },
};
const STATUSES = Object.keys(STATUS) as Status[];
const STEP = new Map([
  ['passed', 'Reușit'], ['failed', 'Picat'], ['error', 'Eroare'], ['interrupted', 'Întrerupt'],
  ['running', 'Rulează'], ['queued', 'În așteptare'], ['skipped', 'Sărit'],
]);
const isStatus = (status: string): status is Status => Object.hasOwn(STATUS, status);
const isFailed = (step: { status: string }) => step.status === 'failed' || step.status === 'error';
const firstFailed = (steps: readonly { status: string }[] = []) => askFirstFailed(steps.map(step => step.status));
const isActive = (run: Run) => run.status === 'queued' || run.status === 'running';
// Target filter value for runs left on Auto (target ''), which no target name starts with.
const AUTO = '@auto';

const badge = (status: string, label = isStatus(status) ? STATUS[status].one : status) =>
  html`<span class="badge s-${isStatus(status) ? status : 'other'}">${glyph(isStatus(status) ? STATUS[status].icon : 'minus')}${label}</span>`;

const dateTime = new Intl.DateTimeFormat('ro-RO', { dateStyle: 'medium', timeStyle: 'medium' });
const time = (iso: string | undefined) => {
  if (!iso) return html`<span class="muted">–</span>`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : html`<time datetime="${iso}">${dateTime.format(date)}</time>`;
};
const clock = new Intl.DateTimeFormat('ro-RO', { timeStyle: 'medium' });

const formatMs = (ms: number | undefined) => {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
};
const runDuration = (run: Run) =>
  run.durationMs !== undefined || run.endedAt ? formatMs(run.durationMs ?? Date.parse(run.endedAt!) - Date.parse(run.startedAt ?? run.queuedAt))
  : run.status === 'running' ? 'în curs'
  : '–';

const slowBadge = (run: Run, now: number) => isSlow(run, now) && html` <span class="badge slow" title="Peste 1 minut">${glyph('timer')}Prea lent</span>`;

// Romanian counts: 1 rulare, 2-19 rulări, 20 de rulări.
const count = (n: number, one: string, many: string) =>
  n === 1 ? `1 ${one}` : `${n} ${n % 100 >= 20 || (n >= 100 && n % 100 === 0) ? 'de ' : ''}${many}`;

const newest = (a: Run, b: Run) => b.queuedAt.localeCompare(a.queuedAt);
const unique = (values: (string | undefined)[]) => [...new Set(values.filter((value): value is string => !!value))].sort();
const pairs = (values: string[]): [string, string][] => values.map((value) => [value, value]);
const options = (list: [value: string, text: string][], current: string | undefined) =>
  list.map(([value, text]) => html`<option value="${value}"${value === current && html` selected`}>${text}</option>`);
const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}">`;
const formKeys = (view: View) => [hidden('csrf', view.csrf), hidden('requestId', randomUUID())];
const runHref = (id: string) => `/runs/${encodeURIComponent(id)}`;
const scenarioHref = (path: string) => tabHref('/cases?' + new URLSearchParams({ case: path }), isEval(path));
const decode = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

// Changes when any shown data changes; the page script swaps a [data-live] region only then.
const digest = (data: unknown) => createHash('sha1').update(JSON.stringify(data)).digest('hex').slice(0, 12);
const stamp = (view: View) => digest([view.runs, view.cases, view.models, view.targets, [...view.media ?? []], [...view.useless ?? []], [...view.caseReviews ?? []], [...view.caseModels ?? []], view.defaultModel, view.autoReviewModels, [...view.scenarioSummaries ?? []], view.qualificationRuns?.map(run => run.id + run.status)]);

const reportLink = (run: Run, label: Part, extra = '') =>
  html`<a class="button ${extra}" href="${runHref(run.id)}/report" target="_blank" rel="noopener noreferrer">${label}<span aria-hidden="true">↗</span><span class="sr-only"> (tab nou)</span></a>`;

// Without targets the console only shows the history: runs start from ./run-pilot.sh, and no launch control renders.
const launches = (view: View) => view.targets.length > 0;
const lead = (view: View, text: string) => (launches(view) ? text : 'Rulările din terminal apar automat aici.');

const launchStop = (view: View) => (!view.models.length ? 'Niciun model disponibil, deci consola nu poate porni rulări.' : undefined);

// The one shared app-test instance: no Auto, and a model the console no longer offers is chosen again by hand.
export const TEST_URL = site.testUrl;
const shared = (view: View) => view.targets.length === 1 && view.targets[0] === TEST_URL;

// A playwright-aware case launches its next stage's model; the others keep their saved or global model.
const caseModel = (view: View, path: string) => {
  const entry = view.cases.find(c => c.path === path);
  const source = askCaseModel(path, entry?.playwright);
  if (source === 'Auto') return 'auto';
  return source === 'Stage' && entry ? stagedModel(view, entry) : executionModel(path, view.models, view.defaultModel, view.caseModels?.get(path));
};
// Asks for all of a page's cases and reviews in one call; the rows below then answer from memory.
const primeCases = (view: View, paths: readonly string[]) =>
  primeModels([...new Set(paths)].map(path => ({ path, own: view.caseModels?.get(path) })), view.models, view.defaultModel);
const tagsOf = (view: View, run: Run) => runTags(run, view.releaseOf?.(run), view.areas?.[run.casePath]);
const modelValue = (model: string) => html`<span class="model-value">${glyph('cpu')}${model ? modelLabel(model) : 'Model indisponibil'}</span>`;
const engineValue = (run: Run, model: string) =>
  run.engine === 'playwright' ? html`<span class="model-value">${glyph('code')}Playwright · fără model</span>` : modelValue(model);
const stageTag = (run: Run) => runStage(run) && html`<span class="tag">${runStage(run)}</span>`;
const targetField = (view: View, target: string) =>
  shared(view)
    ? html`${hidden('target', TEST_URL)}<div class="field"><span>Țintă</span><span class="strong">app-test</span><span>Testele rulează pe rând și pot modifica datele existente.</span></div>`
    : html`<label class="field"><span>Țintă</span><select name="target">${options([['', 'Auto'], ...pairs(view.targets)], target)}</select></label>`;

// Browser runs only; the server takes the parent's choice when a rerun sends none.
const dbField = (on: boolean) => html`<label class="field"><span>Verificări DB</span><select name="verifyDb">${options([['true', 'Cu verificări DB'], ['false', 'Fără verificări DB']], String(on))}</select></label>`;
// The launch choice, not a claim that a check ran; a run from before verifyDb checked the database.
const dbMode = (run: Run) => !isEval(run.casePath) && (run.verifyDb === false ? 'Fără verificări DB' : 'Cu verificări DB');

const notice = (view: View) =>
  launches(view) && !view.models.length ? html`<p class="callout warn" role="note">Niciun model disponibil, deci lansarea din consolă e oprită. Istoricul rămâne vizibil.</p>` : '';

// Terminal runs record the app origin as target: the table shows its host, the full URL on hover.
const targetCell = (target: string | undefined) => {
  const host = target && URL.canParse(target) ? new URL(target).hostname : '';
  return host ? html`<span title="${target}">${target === TEST_URL ? 'app-test' : host}</span>` : target || 'Auto';
};

const queueNotice = (view: View, runs: Run[]) => {
  const blocked = runs.filter(run => run.blocked && run.target && (run.target === LOCAL || view.targets.includes(run.target)));
  return html`<div id="queue-live" data-live="${digest([blocked, view.csrf])}">
    ${blocked.map(run => html`<form class="callout warn queue" method="post" action="/runs/unblock">
      ${hidden('csrf', view.csrf)}${hidden('target', run.target!)}${hidden('runId', run.id)}
      <span>Ținta ${targetCell(run.target)} e blocată de <a href="${runHref(run.id)}">${run.status === 'interrupted' ? 'o rulare întreruptă' : 'o rulare cu probleme'}</a>.</span>
      <button type="submit">Deblochează coada</button>
    </form>`)}
  </div>`;
};

const missing = (title: string, text: string, back: Html) =>
  html`<div class="empty"><h1>${title}</h1><p>${text}</p>${back}</div>`;

const rerunDialog = (view: View, run: Run) => {
  const id = `rerun-${run.id.replace(/[^\w-]/g, '_')}`;
  const kase = view.cases.find((entry) => entry.path === run.casePath);
  const model = caseModel(view, run.casePath);
  const target = run.target && view.targets.includes(run.target) ? run.target : '';
  const stop = (run.engine === 'playwright' ? 'Reluarea E2E pornește din pagina scenariului.' : undefined) ?? launchStop(view) ?? (!kase ? `Cazul ${run.casePath} nu mai există.` : kase.error ? `YAML-ul cazului nu e valid: ${shortPaths(kase.error)}` : !view.models.includes(model) ? 'Modelul salvat nu este disponibil. Modifică setările cazului.' : undefined);
  return html`<dialog id="${id}" aria-labelledby="${id}-title">
<form method="post" action="${runHref(run.id)}/rerun">
  <h2 id="${id}-title">Reia rularea</h2>
  <p><span class="strong">${run.title}</span><code class="path">${run.casePath}</code></p>
  ${formKeys(view)}${hidden('casePath', run.casePath)}${hidden('parentId', run.id)}
  ${kase && run.hash && kase.hash !== run.hash && html`<p class="callout warn">YAML-ul cazului s-a schimbat după rularea aceasta. Reluarea folosește versiunea curentă.</p>`}
  ${run.target && target !== run.target && html`<p class="callout warn">Ținta anterioară, ${run.target}, nu mai e disponibilă. Reluarea pornește pe ${shared(view) ? 'app-test' : 'Auto'}.</p>`}
  ${stop && html`<p class="callout bad">${stop}</p>`}
  ${hidden('model', model)}${modelValue(model)}
  <p class="muted">Reluarea folosește setările curente ale cazului. <a href="/cases">Editează în Cazuri</a></p>
  ${targetField(view, target)}
  ${!isEval(run.casePath) && dbField(run.verifyDb ?? true)}
  <div class="dialog-actions">
    <button type="submit" formmethod="dialog" formnovalidate>Anulează</button>
    <button type="submit" class="primary"${stop && html` disabled`}>Pornește reluarea</button>
  </div>
</form>
</dialog>`;
};
const triageForm = (view: View, restore: boolean, run?: Run) => html`<form id="triage" method="post" action="/cases/triage">
  ${hidden('csrf', view.csrf)}${hidden('status', restore ? 'active' : 'useless')}${run && hidden('runId', run.id)}
</form>`;
const triageButton = (path: string, restore: boolean) =>
  html`<button type="submit" class="small" form="triage" name="casePath" value="${path}">${restore ? 'Restaurează' : 'Inutil'}</button>`;

const rerunActions = (view: View, run: Run, detail = false) => {
  if (!launches(view)) return '';
  const model = caseModel(view, run.casePath);
  const offer = askRerun({
    status: run.status, isPlaywright: run.engine === 'playwright', model, models: view.models,
    hasValidCase: view.cases.some(c => c.path === run.casePath && !c.error), target: run.target, targets: view.targets, testTarget: TEST_URL,
  });
  if (offer.tag === 'Nothing') return '';
  const dialog = html`<button type="button" class="small" title="Deschide opțiunile reluării" aria-label="Reia cu opțiuni" aria-haspopup="dialog" ${detail
    ? html`data-open="rerun-${run.id.replace(/[^\w-]/g, '_')}"`
    : html`data-rerun="${runHref(run.id)}/rerun"`}>Reia…</button>`;
  if (offer.tag === 'Dialog') return dialog;
  const target = { Test: TEST_URL, Same: run.target ?? '', Auto: '' }[offer.value];
  return html`<form method="post" action="${runHref(run.id)}/rerun" class="direct">
    ${formKeys(view)}${hidden('casePath', run.casePath)}${hidden('parentId', run.id)}
    ${hidden('model', model)}${hidden('target', target)}
    <button class="small ${detail ? 'primary' : 'quick'}" type="submit">Reia acum</button>
  </form>${dialog}`;
};

const failure = (run: Run) => {
  const at = firstFailed(run.steps);
  const step = at === undefined ? undefined : run.steps?.[at];
  const error = shortPaths((step ? step.error : run.error) ?? '');
  if (step) return html`<span class="clip" title="${error || step.name}"><span class="strong">${nodeTitle(step)}</span>${error && html` · ${error}`}</span>`;
  return error ? html`<span class="clip" title="${error}">${error}</span>` : html`<span class="muted">–</span>`;
};

export const renderRerun = (view: View, run: Run) => rerunDialog(view, run).text;

const hasMedia = (media?: RunMedia) => !!(media?.hasVideo || media?.screenshotCount);
const shotHref = (run: Run, file: string) => `${runHref(run.id)}/screenshots/${encodeURIComponent(file)}`;
const mediaPills = (base: string, media?: RunMedia) => media && hasMedia(media) && html`<span class="pills">
    ${media.hasVideo && html`<a class="pill film" href="${base}#video">${glyph('video')}Video</a>`}
    ${media.screenshotCount > 0 && html`<a class="pill photo" href="${base}#capturi">${glyph('camera')}${media.screenshotCount} foto</a>`}
  </span>`;

// The AI review of a finished browser run sits beside the verdict and never changes run.status.
const REVIEW: Record<ReturnType<typeof reviewState>, string> = {
  none: 'Neverificată', pending: 'În verificare', validated: '✓ Validată de AI', attention: 'De verificat',
};
const REVIEW_NOTE = 'Validată de AI înseamnă că modelele confirmă verdictul, chiar și când rularea e picată. Verificarea nu schimbă verdictul.';
const REVIEW_RESULT: Record<Review['status'], string> = {
  queued: 'În coadă', running: 'Rulează', confirmed: 'Confirmă verdictul', disputed: 'Contestă verdictul', unclear: 'Neclar', error: 'Eroare',
};
const reviewable = (run: Run) => askReviewable(run.casePath, run.status);
const reviewBadge = (reviews: Review[], required?: readonly string[]) => {
  const state = reviewState(reviews, required);
  const models = new Set(reviews.map((review) => review.model)).size;
  const missing = required?.length && requiredAnswers(required, reviews) < required.length;
  return html`<span class="badge review-badge r-${state}" title="${REVIEW_NOTE}">${glyph(state === 'validated' ? 'shield-check' : 'shield-question')}${missing ? `Neverificată ${requiredAnswers(required, reviews)}/${required.length}` : REVIEW[state]}${!missing && models > 0 && ` · ${count(models, 'model', 'modele')}`}</span>`;
};
// Under the list badge: each model's latest answer in one word, linked to its notes. Confirmă backs the verdict, never a pass;
// a required model with no row yet reads Lipsește.
const REVIEW_SHORT: Record<Review['status'] | 'missing', string> = {
  queued: 'În coadă', running: 'În lucru', confirmed: 'Confirmă', disputed: 'Contestă', unclear: 'Neclar', error: 'Eroare', missing: 'Lipsește',
};
const reviewModels = (run: Run, reviews: Review[], required: readonly string[] = []) => {
  const latest = latestReviews(reviews);
  const { missing, isShown } = askReviewList([...latest.keys()], required);
  const rows = [...[...latest.values()].map(r => [r.model, r.status] as const), ...missing.map(m => [m, 'missing'] as const)];
  return isShown && html`<span class="review-models">${rows.map(([model, status]) =>
    html`<span class="m-${status}"><a href="${runHref(run.id)}#review-live">${modelLabel(model)}</a> · ${REVIEW_SHORT[status]}</span>`)}</span>`;
};
// The list's one form, which the rows' boxes join with form=, or a run page's own; never inside another form.
const reviewForm = (view: View, run?: Run) => html`<details class="review-request"><summary>Cere verificare AI</summary>
<form method="post" action="/runs/review"${!run && html` id="review-batch"`}>
  ${hidden('csrf', view.csrf)}${run && [hidden('runId', run.id), hidden('detail', '1')]}${view.archive && hidden('archive', '1')}
  <fieldset><legend>Modele</legend>
    ${reviewChoices([], true)}
  </fieldset>
  <p class="muted">${!run && 'Bifează rulările din listă. '}${REVIEW_NOTE}</p>
  <button type="submit" class="primary">Cere verificare</button>
</form>
</details>`;
const reviewEntry = ({ model, status, requestedAt, finishedAt, body, traceId }: Review) => html`<div class="review-entry">
  <p><span class="strong">${modelLabel(model)}</span> · ${REVIEW_RESULT[status] ?? status} · ${time(finishedAt ?? requestedAt)}</p>
  ${body && html`<p class="review-body">${body}</p>`}
  ${traceId && html`<details><summary>ID trace</summary><code>${traceId}</code></details>`}
</div>`;
// The latest review of each model in sight, the older ones folded. Its own live region inside run-live, like the analysis;
// with no review it is one badge, so the film keeps its place on the first screen.
const modelNames = (models: readonly string[]) => models.map(modelLabel).join(' + ');
const reviewPanel = (reviews: Review[], run: Run) => {
  const latest = latestReviews(reviews);
  const older = reviews.filter(r => latest.get(r.model) !== r);
  const pair = isFailed(run) && (run.requiredReviewModels?.length ?? 0) > 0 ? run.requiredReviewModels : undefined;
  return html`<section id="review-live" class="review" data-live="${digest([reviews, pair])}" aria-label="Verificare AI">
    ${pair && html`<p><strong>${requiredAnswers(pair, reviews)}/${pair.length} răspunsuri obligatorii</strong> · ${modelNames(pair)}</p>`}
    <p>${reviewBadge(reviews, pair)}${reviews.length > 0 && html` <span class="muted">${REVIEW_NOTE}</span>`}</p>
    ${[...latest.values()].map(reviewEntry)}
    ${older.length > 0 && html`<details><summary>${count(older.length, 'verificare anterioară', 'verificări anterioare')}</summary>${older.map(reviewEntry)}</details>`}
  </section>`;
};
const reviewChoices = (on: readonly string[], live = false) => REVIEW_MODELS.map((model) =>
  html`<label><input type="checkbox" name="model" value="${model}"${live && html` data-review`}${on.includes(model) && html` checked`}> ${modelLabel(model)} <small class="muted">${hasImages(model) ? 'plus capturile, dacă există' : 'doar pașii și erorile'}</small></label>`);
// An archived case is only listed under its own zone filter, so its link carries that zone.
const ruleHref = (view: View, path: string) => '/cases?q=' + encodeURIComponent(path)
  + (isArchived(view.cases.find(c => c.path === path) ?? { path, tags: [] }) ? '&zone=' + encodeURIComponent(ARCHIVE) : '');
const ruleLink = (view: View, entry: Case) => {
  if (entry.error || isEval(entry.path)) return '';
  const models = view.caseReviews?.get(entry.path) ?? view.autoReviewModels ?? [];
  return html`<a href="${ruleHref(view, entry.path)}">La următorul eșec · ${models.length ? modelNames(models) : 'OFF'}</a>`;
};
// Outside cases-live: one form for any selection, kept intact while polling refreshes the rows.
const caseSettings = (view: View) => html`<dialog id="case-settings" aria-labelledby="case-settings-title">
  <form method="post" action="/settings/case-review" data-review-settings>
    <h2 id="case-settings-title">Setările cazului</h2><p data-edit-title></p>
    ${hidden('csrf', view.csrf)}${hidden('intent', 'case-review')}${hidden('back', view.url.pathname + view.url.search)}
    <span data-edit-paths hidden></span>
    <label class="field"><span>${glyph('cpu')}Model de execuție</span><select name="runModel" data-run-model>
      <option value="@keep">Păstrează modelul fiecărui caz</option><option value="">Moștenește setarea globală</option>
      ${options(view.models.filter(m => m !== TRIAGE).map(m => [m, modelLabel(m)]), undefined)}
    </select></label>
    <label class="field"><span>${glyph('shield-check')}Verificare la eșec</span><select name="mode">
      ${options([['keep', 'Păstrează verificarea fiecărui caz'], ['inherit', 'Moștenește setarea globală'], ['on', 'ON · verifică automat'], ['off', 'OFF · fără verificare automată']], 'keep')}
    </select></label>
    <fieldset data-reviewers><legend>Verificatori</legend>${reviewChoices(REVIEW_MODELS.slice(0, 2))}</fieldset>
    <output data-review-count aria-live="polite"></output>
    <p class="muted">Recomandăm două opinii. ON cere cel puțin un model distinct. Se aplică rulărilor viitoare.</p>
    <div class="dialog-actions"><button type="submit" formmethod="dialog" formnovalidate>Anulează</button><button type="submit" class="primary" data-save>Salvează</button></div>
  </form>
</dialog>`;
// No [data-live] region here: the 5 s refresh never swaps the form, so unsaved boxes stay as ticked.
const settingsPage = (view: View) => {
  const on = view.autoReviewModels ?? [];
  const models = eligibleModels('cases/', view.models);
  const modelOptions: [string, string][] = [['', 'Automat'], ...models.map((m): [string, string] => [m, modelLabel(m)])];
  if (view.defaultModel && !models.includes(view.defaultModel)) modelOptions.push([view.defaultModel, modelLabel(view.defaultModel) + ' · indisponibil']);
  const exceptions = new Set([...view.caseReviews?.keys() ?? [], ...view.caseModels?.keys() ?? []]);
  return html`<div class="head"><div><h1>Setări</h1><p class="muted">Verificarea AI pe care consola o cere singură.</p></div></div>
${view.url.searchParams.get('saved') === '1' && html`<p class="callout flash" role="status">Setările s-au salvat.</p>`}
<section class="panel review-request" aria-labelledby="auto-review">
  <div class="panel-head"><h2 id="auto-review">Verificare AI automată</h2><span class="badge review-badge${on.length > 0 && ' r-validated'}">${on.length ? `Activ cu ${count(on.length, 'model', 'modele')}` : 'Oprit'}</span></div>
  <form method="post" action="/settings" data-review-settings>
    ${hidden('csrf', view.csrf)}${hidden('intent', 'auto-review')}
    <label class="field"><span>${glyph('cpu')}Model global de execuție</span><select name="runModel">
      ${options(modelOptions, view.defaultModel ?? '')}
    </select></label>
    <label class="field"><span>Verificare la eșec</span><select name="mode">${options([['off', 'OFF'], ['on', 'ON']], on.length ? 'on' : 'off')}</select></label>
    <fieldset data-reviewers><legend>Verificatori</legend>
      ${reviewChoices(on.length ? on : REVIEW_MODELS.slice(0, 2))}
    </fieldset>
    <output data-review-count aria-live="polite"></output>
    <div class="callout info"><ul>
      <li>Setările din Cazuri au prioritate. Recomandăm două opinii; ON cere cel puțin un verificator.</li>
      <li>Fiecare model bifat primește un apel pentru fiecare test în browser pe care consola îl termină cu FAIL sau ERROR, rulările MCP incluse.</li>
      <li>Nu se aplică rulărilor terminate înainte și nici evaluărilor.</li>
      <li>Verdictul AI se păstrează separat și nu schimbă starea rulării.</li>
      <li>Modelele vizuale primesc capturile, cu datele de test din ele. Video-ul nu se trimite.</li>
    </ul></div>
    <button type="submit" class="primary" data-save>Salvează</button>
  </form>
</section>
<section class="panel exceptions"><h2>Excepții pe caz · ${exceptions.size}</h2>
  <p class="muted">Editează individual sau în grup din <a href="/cases">Cazuri</a>.</p>
  ${[...exceptions].map(path => html`<p><a href="${ruleHref(view, path)}">${view.cases.find(c => c.path === path)?.title ?? path}</a> · ${view.caseModels?.has(path) ? modelLabel(view.caseModels.get(path)!) : 'Model moștenit'} · ${view.caseReviews?.has(path) ? modelNames(view.caseReviews.get(path)!) || 'OFF' : 'Verificare moștenită'}</p>`)}
</section>
<nav class="summary" aria-label="Rulări după verificarea AI">
  ${(['attention', 'pending', 'validated'] as const).map((state) => html`<a class="chip" href="/runs?review=${state}">${REVIEW[state]}</a>`)}
</nav>`;
};

const newRun = (view: View) => launches(view) && html`<a class="button primary" href="${tabHref('/cases', kindOf(view) === 'eval')}">+ Rulare nouă</a>`;
// pick: the browser tab's box column. A row's review badge is its own live region, so a new review leaves the boxes alone.
const runRow = (view: View, run: Run, pick: boolean, now: number) => {
  const reviews = view.reviews?.get(run.id) ?? [];
  const required = isFailed(run) ? run.requiredReviewModels : undefined;
  return html`<tr data-href="${runHref(run.id)}">
  ${pick && html`<td class="check">${reviewable(run) && html`<label class="pick"><input type="checkbox" form="review-batch" name="runId" value="${run.id}" data-review><span class="sr-only">Verificare AI pentru ${run.title}</span></label>`}</td>`}
  <td data-label="Stare">${badge(run.status)}${slowBadge(run, now)}${run.blocked && html` <span class="tag">blocată</span>`}${reviewable(run) && html`<span class="review-live" id="review-${run.id.replace(/[^\w-]/g, '_')}" data-live="${digest([reviews, run.requiredReviewModels])}">${reviewBadge(reviews, required)}${reviewModels(run, reviews, required)}</span>`}</td>
  <td data-label="Caz"><a class="strong" href="${runHref(run.id)}">${run.title}</a><code class="path">${run.casePath}</code>${tagsOf(view, run)}
  ${(run.error || firstFailed(run.steps) !== undefined) && html`<div class="inline-error">${failure(run)}</div>`}</td>
  <td data-label="Media">${mediaPills(runHref(run.id), view.media?.get(run.id))}</td>
  <td data-label="Model / Țintă">${run.recording ? html`<span class="model-value">${glyph('video')}Creare live</span>` : engineValue(run, run.model ?? '')}${modeTag(run)}${stageTag(run)}${run.actualModel && run.actualModel !== run.model && html`<span class="used">folosit: ${modelLabel(run.actualModel)}</span>`}<div class="used">${targetCell(run.target)}</div>${dbMode(run) && html`<div class="used">${dbMode(run)}</div>`}</td>
  <td data-label="Pornită / Durată">${time(run.startedAt ?? run.queuedAt)}<div class="used">${runDuration(run)}</div></td>
  <td class="actions"><div class="row-tools">${run.report && reportLink(run, 'Raport', 'small')}${rerunActions(view, run)}</div></td>
</tr>`;
};

export function kindOf({ url, runs }: Pick<View, 'url' | 'runs'>) {
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/cases' || path === '/runs') return pageKind(Object.fromEntries(url.searchParams));
  const id = /^\/runs\/([^/]+)$/.exec(path)?.[1];
  const run = id && runs.find(entry => entry.id === decode(id));
  return run && isEval(run.casePath) ? 'eval' : 'browser';
}

export const tabHref = (href: string, evals: boolean) =>
  evals ? href + (href.includes('?') ? '&' : '?') + 'kind=eval' : href;

// A zone's /cases link. Without kind, zone=Evaluri and zone=Chat open the evaluations tab, so a browser case moved there says so.
const zoneHref = (zone: string, group: string, kind: 'browser' | 'eval', restore: boolean) => {
  const query = new URLSearchParams({ zone });
  if (group) query.set('group', group);
  if (kind === 'eval' || zone === 'Evaluri' || zone === CHAT) query.set('kind', kind);
  if (restore) query.set('useless', '1');
  return '/cases?' + query;
};

const filterHref = (view: View, changes: Record<string, string>) => {
  const next = new URLSearchParams(view.url.searchParams);
  next.delete('page');
  // An evaluations page opened by ?zone=Evaluri or ?case= stays on its tab when those filters go.
  if (kindOf(view) === 'eval') next.set('kind', 'eval');
  for (const [key, value] of Object.entries(changes)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return view.url.pathname + (next.size ? '?' + next : '');
};

// The two tabs of /cases and /runs. A tab keeps the neutral filters and drops the category, the case and the page.
const kindTabs = (view: View, counts: Record<'browser' | 'eval', number>) => {
  const tab = (kind: 'browser' | 'eval', label: string) => html`<a class="chip" href="${filterHref(view,
    { kind: kind === 'eval' ? kind : '', zone: '', group: '', case: '', hideEvals: '', review: '' })}"${kindOf(view) === kind && html` aria-current="page"`}>${label} <b>${counts[kind]}</b></a>`;
  return html`<nav id="kinds-live" class="summary" data-live="${digest(counts)}" aria-label="Tip de test">
  ${tab('browser', 'Teste în browser')}${tab('eval', 'Evaluri')}
</nav>`;
};

const categoryFields = (view: View) => {
  const zone = view.url.searchParams.get('zone');
  const group = view.url.searchParams.get('group');
  if (!zone && !group) return '';
  return html`${zone && hidden('zone', zone)}${group && hidden('group', group)}
    <a class="chip" href="${filterHref(view, { zone: '', group: '' })}">${[zone, group].filter(Boolean).join(' / ')} ×</a>`;
};

const toggles = (view: View, video: number, photo: number) => {
  const params = view.url.searchParams;
  const toggle = (key: string, label: string, n?: number) => {
    const active = params.get(key) === '1';
    const changes: Record<string, string> = { [key]: active ? '' : '1', media: '' };
    if (params.get('status') === 'media') changes.status = '';
    return html`${active && hidden(key, '1')}<a class="chip" href="${filterHref(view, changes)}"${active && html` aria-current="true"`}>${label}${n !== undefined && html` <b data-count="${key}">${n}</b>`}</a>`;
  };
  return html`<span class="controls" id="filters-live" data-live="${digest([video, photo])}">
    ${toggle('video', 'Cu video', video)}
    ${toggle('photo', 'Cu foto', photo)}
  </span>`;
};

// Its own live region: a refresh swaps the number and the key together, and none runs while the dialog is open.
const archiveRuns = (view: View) => {
  const n = view.archiveCount ?? 0;
  return html`<div id="archive-live" data-live="${digest([view.archiveKey, n, view.csrf])}">
  ${view.archiveKey && n > 0 && html`<button type="button" data-open="archive-runs">Arhivează rulările</button>
  <dialog id="archive-runs" aria-labelledby="archive-runs-title">
  <form method="post" action="/runs/archive">
    <h2 id="archive-runs-title">Arhivezi ${count(n, 'rulare terminată', 'rulări terminate')}?</h2>
    <p>Intră toate rulările terminate, teste în browser și evaluări, indiferent de filtrele alese.</p>
    <p class="muted">Video-urile, capturile și rapoartele rămân. Rulările în coadă, active sau blocate rămân în listă.</p>
    ${hidden('csrf', view.csrf)}${hidden('archiveKey', view.archiveKey)}
    <div class="dialog-actions">
      <button type="submit" formmethod="dialog" formnovalidate>Anulează</button>
      <button type="submit" class="primary">Arhivează ${count(n, 'rulare', 'rulări')}</button>
    </div>
  </form>
  </dialog>`}
</div>`;
};

const cancelRuns = (view: View) => {
  const batches = view.activeBatches ?? [];
  return html`<div id="cancel-live" data-live="${digest([batches, view.csrf])}">
  ${batches.length > 0 && html`<button type="button" data-open="cancel-runs">Anulează rulările</button>
  <dialog id="cancel-runs" aria-labelledby="cancel-runs-title">
  <form method="post" action="/runs/cancel">
    <h2 id="cancel-runs-title">Ce rulări anulezi?</h2>
    <p class="muted">Cele din coadă nu mai pornesc, iar cea activă se oprește. Rămân în listă ca „Întreruptă”.</p>
    ${hidden('csrf', view.csrf)}
    ${batches.map(({ id, title, queuedAt, queued, running }) => html`<p>${queued + running === 1 ? title : 'Lot'}, pornit ${time(queuedAt)}: ${queued} în coadă, ${running} în lucru</p>
    <button type="submit" class="primary" name="batchId" value="${id}">Anulează ${count(queued + running, 'rulare', 'rulări')}</button>`)}
    <div class="dialog-actions"><button type="submit" formmethod="dialog" formnovalidate autofocus>Înapoi</button></div>
  </form>
  </dialog>`}
</div>`;
};

const runsPage = (view: View, history: NonNullable<View['history']>) => {
  const params = view.url.searchParams;
  const pick = (key: string) => params.get(key) ?? '';
  const href = (key: string, value: string) => filterHref(view, { [key]: value });
  const evals = kindOf(view) === 'eval';
  const base = tabHref(view.archive ? '/runs?archive=1' : '/runs', evals);
  const { runs, all, counts, active, slow, total, page, pages } = history;
  primeCases(view, runs.map(run => run.casePath));
  const now = Date.now();
  primeSlow(runs, now);
  primeReviews(runs.map(run => ({ reviews: view.reviews?.get(run.id) ?? [], required: isFailed(run) ? run.requiredReviewModels : undefined })));
  const status = pick('status');
  const kinds = { browser: 0, eval: 0 };
  for (const [path, place] of history.categories) kinds[isEval(path) ? 'eval' : 'browser'] += place.count;
  const chip = (value: string, label: string, n: number) =>
    html`<a class="chip s-${value}" href="${href('status', value)}"${status === value && html` aria-current="true"`}><b>${n}</b> ${label}</a>`;
  const pager = html`<nav class="pager" aria-label="Paginare">
    <span>${count(total, 'rulare', 'rulări')}</span>
    ${page > 1 && html`<a class="button small" href="${href('page', String(page - 1))}">← Înapoi</a>`}
    <span>Pagina ${page} din ${pages}</span>
    ${page < pages && html`<a class="button small" href="${href('page', String(page + 1))}">Înainte →</a>`}
  </nav>`;
  return html`<div class="head">
  ${view.archive
    ? html`<div><h1>Arhivă</h1><p class="muted">Rulări terminate, scoase din lista curentă. Media și rapoartele rămân.</p></div>
  <a class="button" href="${tabHref('/runs', evals)}">← Rulări curente</a>`
    : html`<div><h1>Rulări</h1><p class="muted">${lead(view, 'Cele mai noi apar primele.')}</p></div>
  <div class="head-actions">${cancelRuns(view)}${archiveRuns(view)}${newRun(view)}</div>`}
</div>
${queueNotice(view, history.blocked)}
${notice(view)}
${kindTabs(view, kinds)}
<div id="slow-live" data-live="${digest([slow, status])}">${slow > 0 && status !== 'slow' && html`<p class="callout bad" role="status"><strong>Avem o problemă: ${count(slow, 'rulare a ținut', 'rulări au ținut')} peste 1 minut.</strong> <a href="${href('status', 'slow')}">Vezi-le</a></p>`}</div>
<nav id="tabs-live" data-live="${digest([counts, slow])}" class="summary" aria-label="Stări">
  ${chip('', 'Toate', all)}${chip('active', 'Active', active)}${chip('running', STATUS.running.many, counts.running)}
  ${STATUSES.filter((s) => s !== 'running' && (s !== 'queued' || s === status)).map((s) => chip(s, STATUS[s].many, counts[s]))}
  ${(slow > 0 || status === 'slow') && chip('slow', 'Peste 1 minut', slow)}
</nav>
<form class="filters" method="get" action="/runs" data-autosubmit aria-label="Filtre">
  ${view.archive && hidden('archive', '1')}
  ${status && hidden('status', status)}
  ${pick('kind') && hidden('kind', pick('kind'))}
  ${categoryFields(view)}
  ${pick('case') && html`${hidden('case', pick('case'))}<a class="chip" href="${href('case', '')}">${pick('case')} ×</a>`}
  <label class="field grow"><span>Caută</span><input type="search" name="q" value="${pick('q')}" placeholder="Caz, cale, ID sau eroare"></label>
  <label class="field"><span>Model</span><select name="model"><option value="">Toate modelele</option>${options(pairs(unique([...(launches(view) ? view.models : []), ...history.models, pick('model')])), pick('model'))}</select></label>
  <label class="field"><span>Țintă</span><select name="target"><option value="">Toate țintele</option>${options([[AUTO, 'Auto'], ...pairs(unique([...view.targets, ...history.targets, pick('target') === AUTO ? '' : pick('target')]))], pick('target'))}</select></label>
  ${!evals && html`<label class="field"><span>Verificare AI</span><select name="review"><option value="">Oricare</option>${options(Object.entries(REVIEW), pick('review'))}</select></label>`}
  <div class="filter-actions"><button type="submit">Filtrează</button><a href="${base}">Resetează</a></div>
  <div class="summary">${toggles(view, history.video, history.photo)}</div>
</form>
${!evals && reviewForm(view)}
<section id="runs-live" data-live="${digest([runs, runs.map((run) => isSlow(run, now)), [...history.media], page, total, view.models, view.targets, view.cases, runs.map(run => [caseModel(view, run.casePath), tagsOf(view, run).text])])}" aria-label="Istoric">
  ${runs.length ? html`${pager}<div class="table"><table>
    <thead><tr>${!evals && html`<th class="check"><span class="sr-only">Verificare AI</span></th>`}<th>Stare</th><th>Caz</th><th>Media</th><th>Model / Țintă</th><th>Pornită / Durată</th><th>Acțiuni</th></tr></thead>
    <tbody>${runs.map((run) => runRow(view, run, !evals, now))}</tbody>
  </table></div>${pager}`
  : [...params.keys()].some(key => key !== 'archive') ? html`<div class="empty"><h2>Nicio rulare pentru filtrele alese</h2><a href="${base}">Arată toate rulările</a></div>`
  : view.archive ? html`<div class="empty"><h2>Nicio rulare arhivată</h2></div>`
  : html`<div class="empty"><h2>Nicio rulare încă</h2>${launches(view) && html`<a href="/cases">Mergi la Cazuri</a>`}</div>`}
</section>
<p id="rerun-error" role="alert"></p>`;
};

const videoPanel = (run: Run, films: NonNullable<View['videos']>, poster?: string) => {
  if (!films.length) return html``;
  const src = (file: string) => `${runHref(run.id)}/videos/${encodeURIComponent(file)}`;
  const first = src(films[0].file);
  const firstMp4 = first.replace(/\.webm$/, '.mp4');
  // videos() puts the main session first.
  const label = (i: number) => `Video ${i + 1} · ${i === 0 ? 'Sesiune principală' : `Sesiune secundară${films.length > 2 ? ` ${i}` : ''}`}`;
  return html`<article class="panel" id="video">
    <div class="panel-head"><h2>${glyph('video')}Video</h2><span class="controls"><a data-video-download-mp4 download href="${firstMp4}" title="Format MP4 (H.264), compatibil WhatsApp">Descarcă .mp4</a><a data-video-download download href="${first}">Descarcă .webm</a></span></div>
    <video controls preload="metadata" playsinline src="${first}"${poster && html` poster="${shotHref(run, poster)}" data-poster="${shotHref(run, poster)}"`}></video>
    ${films.length > 1 && html`<select aria-label="Alege filmul" data-video-select>${films.map(({ file, size }, i) => html`<option value="${src(file)}">${label(i)} · ${(size / 1048576).toFixed(1)} MB</option>`)}</select>`}
  </article>`;
};

// What a step was asked to do, read only from its already sanitized input and its name; the verdict stays in
// step.status. Workflow steps carry pretty JSON such as {"index": 0, "raw": {"search": "Zorbix"}}.
// rattle/rules/10-record says which parts a title is made of; here are the words around them, and the field each verb reads.
const ACTIONS: Record<Verb, [key: string, say: (text: string) => string]> = {
  Open: ['open', (text) => `Deschide ${text}`], Goto: ['goto', (text) => `Deschide ${text}`], Search: ['search', (text) => `Caută „${text}”`],
  SeeChat: ['see-chat', (text) => `Verifică în chat: ${text}`], See: ['see', (text) => `Verifică ecranul: ${text}`],
  Say: ['say', (text) => `Scrie în chat: „${text}”`], Thread: ['thread', (text) => `Scrie în chat: „${text}”`],
  Click: ['click', (text) => `Apasă „${text}”`], Tap: ['tap', (text) => `Apasă „${text}”`],
  Type: ['type', (text) => `Completează „${text}”`], Fill: ['fill', (text) => `Completează „${text}”`], Assert: ['assert', (text) => `Verifică: ${text}`],
};
const words = (value: unknown): string =>
  typeof value === 'string' ? value.trim()
  : typeof value === 'number' || typeof value === 'boolean' ? String(value)
  : Array.isArray(value) ? value.map(words).filter(Boolean).join(', ')
  : value && typeof value === 'object' ? Object.entries(value).map(([key, field]) => {
    const text = words(field);
    return text && (key === 'cube' ? text : `${key}: ${text}`);
  }).filter(Boolean).join(' · ')
  : '';
// app.browser by action: the target's name, never the value typed or expected (fill, value).
const BROWSER: Record<BrowserVerb, (input: Record<string, unknown>) => string> = {
  Open: ({ cube }) => `Deschide ${words(cube)}`, Text: ({ text }) => `Verifică textul „${words(text)}”`,
  Click: ({ name }) => `Apasă „${words(name)}”`, Fill: ({ name }) => `Completează „${words(name)}”`,
  Press: ({ name, key }) => `Apasă ${words(key)} în „${words(name)}”`, Value: ({ name }) => `Verifică valoarea din „${words(name)}”`,
  Visible: ({ name }) => `Verifică că apare „${words(name)}”`, Hidden: ({ name }) => `Verifică că lipsește „${words(name)}”`,
  NoText: ({ text }) => `Verifică că nu se vede „${words(text)}”`, OpenRow: ({ cell }) => `Deschide rândul „${words(cell)}”`, Scroll: ({ name }) => `Derulează la „${words(name)}”`,
};
const DB_CHECK: Record<DbNode, string> = { Exists: 'Verifică în DB că există', Absent: 'Verifică în DB că lipsește', Empty: 'Verifică în DB câmpul gol' };
// A stored name may start with the case or the phase: "beforeAll app.pairLogin". The rules read a pack's Node by its app.* name.
const nodeOf = (step: { name: string }) => canonicalNode(step.name.split(' ').at(-1) ?? '');
const askTitle = (step: { name: string }, input: StepInput) => askStepTitle(nodeOf(step), step.name.toLowerCase(), input);
const recordOf = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const keysOf = (record: Record<string, unknown>) =>
  Object.entries(record).map(([name, value]) => ({ name, hasWords: !!words(value), isText: typeof value === 'string' && !!value.trim() }));
/** What a step is called without its input. */
const nodeTitle = (step: { name: string }) => {
  const { title } = askTitle(step, 'Nothing');
  return title.tag === 'Node' ? DB_CHECK[title.value] : step.name;
};
function sentence(title: Title, step: Action, input: string, own: Record<string, unknown>, raw: Record<string, unknown>): string {
  switch (title.tag) {
    case 'Name': return step.name;
    case 'Node': return DB_CHECK[title.value];
    case 'Row': return `${DB_CHECK[title.value]}: ${[own.cube, own.field, own.match].map(words).filter(Boolean).join(' · ')}`;
    case 'Check': return `Verifică în DB: ${words(raw.check)}`;
    case 'Browser': return BROWSER[title.value](own);
    case 'Words': return ACTIONS[title.value][1](input);
    case 'Text': return words(Object.values(title.value.in_raw ? raw : own)[Number(title.value.at)]);
    case 'Act': {
      const [key, say] = ACTIONS[title.value.verb];
      return say(words((title.value.in_raw ? raw : own)[key]));
    }
  }
}
// title fits the one-line bar; text is the whole sentence when the title had to be cut, else ''; db marks a database check.
function describe(step: Action) {
  const input = step.input?.trim() ?? '';
  let data: unknown;
  try { data = JSON.parse(input); } catch { /* plain text, or JSON cut short by the redaction */ }
  const own = recordOf(data);
  const raw = recordOf(own?.raw);
  const said = askTitle(step, own ? { raw: raw && keysOf(raw), own: keysOf(own), action: typeof own.action === 'string' ? own.action : undefined } : input ? 'Words' : 'Nothing');
  const full = sentence(said.title, step, input, own ?? {}, raw ?? {}).replace(/\s+/g, ' ');
  const chars = [...full];
  const cut = askTitleCut(chars.length);
  return cut === undefined ? { title: full, text: '', db: said.is_db } : { title: chars.slice(0, cut).join('').trimEnd() + '…', text: full, db: said.is_db };
}
type Said = ReturnType<typeof describe>;
const DB_SKIPPED = 'Verificare DB nerulată: rularea a pornit fără verificări DB.';
// What the run did with the database, from its own steps: never a check it did not make. skipped: for each step, whether it is
// a check the run was started without.
const dbSummary = (run: Run, steps: Step[], said: Said[]) => {
  const { mode, steps: n, states } = askDbSummary(run, steps.map((step, i) => ({ name: nodeOf(step), status: step.status, isCheck: said[i].db })));
  const text = {
    Off: 'Oprite', OffSkipped: `Oprite · ${count(n, 'pas DB sărit', 'pași DB săriți')}`,
    On: `Pornite · ${count(n, 'pas DB', 'pași DB')}`, OnSoFar: 'Pornite', OnWithoutSteps: 'Pornite · niciun pas DB în rulare',
  }[mode];
  return { text, hasNoStep: mode === 'OnWithoutSteps', skipped: states.map(state => state === 'Skipped') };
};
const SETUP_FAILED = 'Pregătirea a eșuat înainte de pașii scenariului.';
const setupFailed = (step?: Step) => askSetupFailed(step);
// Where an e2e preparation stopped; a scenario other than the run's own case (catalog/t864-… or T864) is a dependency.
const flowNote = (run: Run, { scenario, operation }: FlowEvidence = {}) => {
  const own = run.casePath.replace(/^cases\/e2e\/|\.ya?ml$/g, '').toLowerCase();
  const elsewhere = scenario && ![own, /^catalog\/(t\d+)-/.exec(own)?.[1]].includes(scenario.toLowerCase());
  return elsewhere ? `A eșuat pregătirea în ${scenario}${operation ? `, pasul ${operation}` : ''}.`
    : operation ? `A eșuat la pasul ${operation}.` : '';
};

type Shots = NonNullable<View['screenshots']>;
function framesFor(step: Step, shots: Shots) {
  const files = new Set([...(step.files ?? []), ...(step.tasks ?? []).flatMap(task => task.files ?? [])]);
  return shots.flatMap(({ file, capturedAt }, index) => {
    const timed = step.startedAt !== undefined && capturedAt !== undefined &&
      capturedAt >= step.startedAt && capturedAt <= (step.endedAt ?? step.startedAt + (step.durationMs ?? 0));
    return (files.size ? files.has(file) : timed) ? [index] : [];
  });
}

// One item per frame. A return to a previous screen reuses its file.
const gallery = (run: Run, shots: Shots, uses: number[][], labels: (Said | undefined)[]) => {
  if (!shots.length) return html`<h2>Galerie foto</h2><p class="muted shots-none">Nu s-au salvat capturi pentru această rulare.</p>`;
  const firstFrame = new Map<string, number>();
  const items = shots.map((shot, index) => {
    const date = new Date(shot.capturedAt ?? Number.NaN);
    const at = Number.isNaN(date.getTime()) ? undefined : date;
    const steps = uses[index].map((step) => step + 1);
    const previous = firstFrame.get(shot.file);
    if (previous === undefined) firstFrame.set(shot.file, index + 1);
    const caption = steps.length ? `#${index + 1} · ${steps.length > 1 ? 'pașii' : 'pasul'} ${steps.join(', ')}` : '';
    return {
      src: shotHref(run, shot.file), at, label: labels[index],
      steps: previous ? `${caption || '#' + (index + 1)} · revenire la #${previous}` : caption,
      alt: `Captura ${index + 1} din ${shots.length}${at ? `, ora ${clock.format(at)}` : ''}`,
    };
  });
  const first = items[0];
  const title = first.label?.title || first.alt;
  const many = items.length > 1;
  // The same row under the big image and in the viewer: arrows, live counter, step title. Below it, wrapped: the steps
  // that used the capture (the strip is hidden with one capture) and the full action when the title had to be cut.
  const bar = (heading: Html) => html`<div class="shot-bar">
    ${many && html`<button type="button" data-shot-step="-1" aria-label="Captura anterioară">←</button>`}
    <output data-frame aria-live="polite">1 / ${items.length}</output>${heading}
    ${many && html`<button type="button" data-shot-step="1" aria-label="Captura următoare">→</button>`}
  </div>
  <p class="shot-text" data-shot-text>${[first.steps, first.label?.text].filter(Boolean).join(' · ')}</p>`;
  // Without JS every image is a plain link to the file. The strip stays in the page with one image too: the script
  // reads the captures from it.
  return html`<h2 id="shots-title">Galerie foto (${items.length})</h2>
  ${firstFrame.size < items.length && html`<p class="muted">${items.length} cadre din ${firstFrame.size} imagini distincte. Galeria arată și revenirile la un ecran anterior.</p>`}
  <section class="carousel" aria-roledescription="carousel" aria-labelledby="shots-title" tabindex="-1" data-carousel>
    <a class="stage" href="${first.src}" data-shot-open data-swipe><img data-shot-img src="${first.src}" loading="lazy" alt="${first.alt}"></a>
    ${bar(html`<strong data-shot-title>${title}</strong>`)}
    <ol class="shots"${!many && html` hidden`}>${items.map(({ src, at, alt, label, steps }, index) => html`<li>
      <a href="${src}" data-shot="${index}" data-title="${label?.title ?? ''}"${label?.text && html` data-text="${label.text}"`}${steps && html` data-steps="${steps}"`}${index === 0 && html` aria-current="true"`}><img src="${src}" loading="lazy" alt="${alt}">
        <span class="shot-cap">${steps || `#${index + 1}`}${at && html` · <time datetime="${at.toISOString()}">${clock.format(at)}</time>`}</span></a></li>`)}</ol>
  </section>
  <dialog id="shot-viewer" class="viewer" aria-labelledby="shot-viewer-title">
  <form method="dialog">
    <div class="viewer-head">
      <a data-shot-original href="${first.src}" target="_blank" rel="noopener noreferrer">Deschide original ↗</a>
      <a data-shot-download href="${first.src}" download>Descarcă</a>
      <button type="submit" autofocus>Închide</button>
    </div>
    <img data-shot-img data-swipe src="${first.src}" loading="lazy" alt="${first.alt}">
    ${bar(html`<h2 id="shot-viewer-title" data-shot-title>${title}</h2>`)}
  </form>
  </dialog>`;
};

// What a Playwright step says it did, in the open: there is no AI reasoning to fold it with.
const stepResult = (output: string) => {
  let data: unknown;
  try { data = JSON.parse(output); } catch { /* plain text, or JSON cut short by the redaction */ }
  const { summary, ...rest } = recordOf(data) ?? { summary: output };
  return typeof summary === 'string' && !Object.keys(rest).length ? html`<p class="step-output">${summary}</p>`
    : html`<details open><summary>Rezultat</summary><pre>${output}</pre></details>`;
};
const stepData = (action: Action, isPlaywright: boolean) => html`
  ${action.input && html`<pre class="step-input">${action.input}</pre>`}
  ${action.parameters && html`<details><summary>Parametri</summary><pre>${action.parameters}</pre></details>`}
  ${isPlaywright && action.output && !action.thought ? stepResult(action.output) : (action.thought || action.output) && html`<details><summary>Rezultat și explicații AI</summary>
    ${action.thought && html`<p>${action.thought}</p>`}${action.output && html`<pre>${action.output}</pre>`}
  </details>`}
  ${action.error && html`<pre class="step-error">${shortPaths(action.error)}</pre>`}`;
// A capture already shown at an earlier step becomes a link that opens the carousel on it, not another thumbnail.
const stepBody = (step: Step, index: number, run: Run, shots: Shots, uses: number[][], { title, text }: Said, isDbSkipped: boolean) => {
  const frames = uses.flatMap((list, i) => (list.includes(index) ? [i] : []));
  return html`<div class="step-body">
  ${setupFailed(step) && html`<p class="strong">${SETUP_FAILED}</p>`}
  ${isDbSkipped && html`<p class="muted">${DB_SKIPPED}</p>`}
  ${stepData(step, run.engine === 'playwright')}
  ${step.tasks?.length ? html`<details class="tasks"${isFailed(step) && html` open`}>
    <summary>Acțiuni Midscene (${step.tasks.length})</summary>
    ${step.tasks.map(task => html`<section><strong>${task.name}</strong> ${badge(task.status, STEP.get(task.status) ?? task.status)}
      ${formatMs(task.durationMs)}${stepData(task, run.engine === 'playwright')}</section>`)}
  </details>` : ''}
  ${frames.length > 0 && html`<div class="step-shots">${frames.map(i => html`<a${uses[i][0] < index && html` class="same-shot"`} href="${shotHref(run, shots[i].file)}" data-enlarge="${i}" data-title="${title}"${text && html` data-text="${text}"`}>
    ${uses[i][0] < index ? `Aceeași captură #${i + 1}` : html`<img loading="lazy" src="${shotHref(run, shots[i].file)}" alt="Captura ${i+1} · ${title}">`}</a>`)}</div>`}
</div>`;
};

/** How much of a line stays when the rule says to cut it. */
const LINE = 180;
// The first line, and the next one worth a place beside it; the whole text is folded when they are not all of it.
const errorSummary = (stepError?: string, runError?: string) => {
  const step = shortPaths(stepError ?? '');
  const run = shortPaths(runError ?? '');
  const { whole, isFirstCut, next, hasMore } = askErrorSummary(step, run);
  const text = { Nothing: '', Step: step.trim(), Run: run.trim(), Both: `${step.trim()}\n\n${run.trim()}` }[whole];
  if (!text) return '';
  const lines = text.split('\n');
  const shown = (line: string, isCut: boolean) => (isCut ? line.slice(0, LINE) + '…' : line);
  const brief = [shown(lines[0], isFirstCut), ...(next ? [shown(lines[next.at].trim(), next.isCut)] : [])];
  return html`${brief.map((line) => html`<p>${line}</p>`)}
    ${hasMore && html`<details><summary>Eroare completă</summary><pre>${text}</pre></details>`}`;
};

// m:ss, the way a video player shows the time.
const filmTime = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
// The newest analysis in full, the older ones folded. A seek link needs one film: with several, the second has no film.
// A live region inside run-live: a new analysis swaps only this box, a changed run swaps both.
const analysisPanel = (analyses: NonNullable<View['analyses']>, oneFilm: boolean) => {
  const entry = ({ body, author, createdAt, videoSec }: NonNullable<View['analyses']>[number]) => html`<div class="analysis-entry">
    <p class="analysis-body">${body}</p>
    <p class="analysis-meta">${author} · ${time(createdAt)}${oneFilm && videoSec !== undefined && Number.isFinite(videoSec) && videoSec >= 0
      && html` · <a href="#video" data-seek="${videoSec}">Vezi în film la ${filmTime(videoSec)}</a>`}</p>
  </div>`;
  const [latest, ...older] = analyses;
  return html`<section id="analysis-live" class="analysis" data-live="${digest([analyses, oneFilm])}" aria-label="Analiză">
    ${latest ? html`<h2>Analiză</h2>${entry(latest)}
    ${older.length > 0 && html`<details><summary>${count(older.length, 'analiză anterioară', 'analize anterioare')}</summary>${older.map(entry)}</details>`}`
    : html`<p class="muted">Analiză la cerere</p>`}
  </section>`;
};

const runPage = (view: View, encodedId: string): [string, Html] => {
  const id = decode(encodedId);
  const run = view.runs.find((entry) => entry.id === id);
  if (!run) return ['Rulare negăsită', missing('Rularea nu există', 'Nu găsesc rularea în istoric. Verifică adresa.', html`<a href="/runs">Înapoi la rulări</a>`)];
  const kase = view.cases.find((entry) => entry.path === run.casePath);
  const steps: Step[] = view.steps ?? run.steps ?? [];
  const said = steps.map(describe);
  const failedAt = firstFailed(steps) ?? -1;
  const failed = steps[failedAt];
  const shots = view.screenshots ?? [];
  // With a timeline the gallery has one item per frame, so a return to an earlier image shows again at its own time.
  const timeline = view.frames?.length ? view.frames : undefined;
  const items = timeline ?? shots;
  const uses = timeline ? timeline.map(frame => frame.stepIndices.filter(i => i < steps.length).sort((a, b) => a - b))
    : shots.map((): number[] => []);
  if (!timeline) steps.forEach((step, i) => framesFor(step, shots).forEach(index => uses[index].push(i)));
  const labels = uses.map((list) => (list.length ? said[list[0]] : undefined));
  // The failed step's last item: on a timeline the later occurrence of an image, never its first one.
  const failedFrame = uses.reduce((last, list, i) => (list.includes(failedAt) ? i : last), -1);
  const frame = failedFrame >= 0 ? failedFrame : items.length - 1;
  const failedTitle = failed && said[failedAt].title;
  // flowOpen and flowSmoke capture the screen only after the engine cleaned up, so the image may be later than the error.
  const cleaned = failedFrame >= 0 && /app\.flow(?:Open|Smoke)/.test(failed.name);
  const flowFailed = flowNote(run, view.flowEvidence);
  const films = view.videos ?? [];
  const reruns = view.runs.filter((entry) => entry.parentId === run.id).sort(newest);
  const item = (label: string, value: Part) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const { text: dbChecks, hasNoStep: hasNoDbStep, skipped: dbSkipped } = dbSummary(run, steps, said);
  const max = steps.reduce((n, step) => Math.max(n, step.durationMs ?? 0), 1);
  const now = Date.now();
  return [run.title, html`
<section id="run-live" data-live="${digest([run, isSlow(run, now), shots, view.frames, view.flowEvidence, steps, films, view.cases, view.targets, view.models, view.useless?.has(run.casePath), view.archive, view.defaultModel, view.caseModels?.get(run.casePath), caseModel(view, run.casePath), tagsOf(view, run).text])}" aria-label="Rulare">
  <div class="head">
    <div><div class="crumb"><a href="${tabHref(view.archive ? '/runs?archive=1' : '/runs', isEval(run.casePath))}">${view.archive ? 'Arhivă' : 'Rulări'}</a> / <a href="${scenarioHref(run.casePath)}">Scenariu</a> / <h1>${run.title}</h1></div>
      <p class="eyebrow">${badge(run.status)}${slowBadge(run, now)}${run.blocked && html`<span class="tag">blocată</span>`}${run.recording && html`<span class="tag">Creare live</span>`}${stageTag(run)}${view.archive && html`<span class="tag">Arhivată</span>`} ${runDuration(run)} · ${engineValue(run, run.actualModel ?? run.model ?? '')} · ${targetCell(run.target)} · ${isEval(run.casePath) ? 'Evaluare' : 'Test în browser'}${dbMode(run) && ` · ${dbMode(run)}`}</p>
      ${tagsOf(view, run)}
    </div>
    <div class="head-actions row-tools">${run.report && reportLink(run, html`<span>Raport <span class="long">Midscene</span></span>`, 'small')}${rerunActions(view, run, true)}${kase && triageButton(run.casePath, !!view.useless?.has(run.casePath))}</div>
  </div>
  <div class="run-notes">${analysisPanel(view.analyses ?? [], films.length === 1)}
  ${reviewable(run) && html`${reviewPanel(view.reviews?.get(run.id) ?? [], run)}${reviewForm(view, run)}`}
  ${kase && !isEval(kase.path) && html`<span id="rule-live" data-live="${digest([view.caseReviews?.get(kase.path), view.autoReviewModels])}">${ruleLink(view, kase)}</span>`}</div>
  <nav class="jump">${mediaPills('', { hasVideo: films.length > 0, screenshotCount: shots.length })}<a href="#pasi">${glyph('list-checks')}${count(steps.length, 'pas', 'pași')} · ${count(shots.length, 'captură', 'capturi')}</a><a href="#detalii">${glyph('info')}Detalii</a></nav>
  ${(failed || run.error || ['failed','error'].includes(run.status)) && html`<div class="callout bad run-error">
    <div>
      ${failed ? html`<h2>Primul pas picat: <a href="#step-${failedAt+1}">${failedTitle}</a>${failedTitle !== failed.name && html`<code class="path">${failed.name}</code>`}</h2>` : html`<h2>Rularea a eșuat</h2>`}
      ${setupFailed(failed) && html`<p class="strong">${SETUP_FAILED}</p>`}
      ${flowFailed && html`<p class="strong">${flowFailed}</p>`}
      ${errorSummary(failed?.error, run.error)}
      ${cleaned && html`<p class="muted">Captura e făcută după curățare, deci poate fi mai târzie decât eroarea.</p>`}
    </div>
    <div class="controls">${failed && html`<a href="#step-${failedAt+1}">Vezi pasul</a>`}
    ${frame >= 0 && html`<button type="button" data-enlarge="${frame}">${failedFrame < 0 ? 'Vezi ultima captură' : cleaned ? 'Vezi captura de după curățare' : 'Vezi captura erorii'}</button>`}</div>
  </div>`}
  ${kase && triageForm(view, !!view.useless?.has(run.casePath), run)}
  ${launches(view) && !isActive(run) && run.engine !== 'playwright' && rerunDialog(view, run)}
</section>
<section id="media" data-live="${digest([shots, view.frames, films, uses, labels])}">
  ${videoPanel(run, films, shots[0]?.file)}
  <article class="panel" id="capturi">${isEval(run.casePath) && !shots.length
    ? html`<h2>Evaluare pe server, fără interacțiune în browser</h2>
      <dl class="meta">${item('Caz', run.casePath)}${item('ID rulare', run.id)}${run.midsceneId && item('ID Midscene', run.midsceneId)}
      ${item('Verdict', html`${badge(run.status)}${(run.error || firstFailed(run.steps) !== undefined) && html` ${failure(run)}`}`)}</dl>`
    : gallery(run, items, uses, labels)}</article>
</section>
<div class="split lower" id="details-live" data-live="${digest([run, kase, reruns, steps, shots, view.frames, view.flowEvidence])}">
<section id="pasi" class="panel"><h2>${glyph('list-checks')}Pași</h2>
  ${steps.length ? html`<ol class="steps">${steps.map((step, index) => {
    const { title } = said[index];
    return html`<li id="step-${index+1}"${index === failedAt && html` class="first-failed"`}>
    <span class="step-n">${index+1}</span>
    <span class="strong">${title}${title !== step.name && html`<code class="path">${step.name}</code>`}<progress max="${max}" value="${step.durationMs ?? 0}" aria-label="Durată"></progress></span>
    <span class="step-side">${badge(step.status, dbSkipped[index] ? 'Sărit · fără DB' : STEP.get(step.status) ?? step.status)}<span class="num">${formatMs(step.durationMs)}</span></span>
    ${stepBody(step, index, run, items, uses, said[index], dbSkipped[index])}
  </li>`;
  })}</ol>`
  : html`<p class="empty">${isActive(run) ? 'Pașii apar după ce rularea pornește.' : 'Rularea nu a înregistrat pași.'}</p>`}
</section>
<aside id="detalii" class="panel"><h2>Detalii</h2>
  ${run.warnings?.length ? html`<div class="callout warn"><h2>${count(run.warnings.length, 'avertisment', 'avertismente')}</h2><ul>${run.warnings.map((warning) => html`<li>${shortPaths(warning)}</li>`)}</ul></div>` : ''}
  <dl class="meta">
    ${item('ID', run.id)}
    ${item('Caz', run.casePath)}
    ${runStage(run) && item('Etapă', runStage(run))}
    ${view.flowEvidence?.model && item('Chat aplicație, model selectat', view.flowEvidence.model)}
    ${item('Model Midscene cerut', run.model ?? '–')}
    ${run.actualModel && item('Model Midscene folosit', run.actualModel)}
    ${run.decision && item('Gemini Decision 2', `${run.decision.score.toFixed(3)} · ${run.decision.mode === 'viewport' ? 'pași și captură' : 'doar pași'} · ${run.decision.id}`)}
    ${run.decision?.opusTrace && item('Reverificat de Opus 5.5', `${run.decision.opusAccepted ? 'acceptat' : 'respins'} · ${run.decision.opusTrace}`)}
    ${item('Țintă', run.target || 'Auto')}
    ${dbMode(run) && html`<div><dt>Verificări DB</dt><dd>${dbChecks}</dd>${hasNoDbStep
      && html`<dd class="muted">Adică niciun pas DB separat în rulare. Flow-urile pot face verificări DB în pașii lor.</dd>`}</div>`}
    ${timeline && [item('Poze distincte', shots.length), item('Cadre în cronologie', timeline.length)]}
    ${item('Durată', runDuration(run))}
    ${item('Pusă în coadă', time(run.queuedAt))}
    ${item('Pornită', time(run.startedAt))}
    ${item('Terminată', time(run.endedAt))}
    ${run.retries !== undefined && item('Reîncercări', run.retries)}
    ${run.hash && item('Versiune YAML', html`<code>${run.hash.slice(0, 10)}</code> ${!kase ? html`<span class="tag">caz șters</span>` : kase.hash !== run.hash ? html`<span class="tag warn">modificat de atunci</span>` : html`<span class="muted">neschimbat</span>`}`)}
    ${run.commit && item('Commit', html`<code title="${run.commit}">${run.commit.slice(0, 10)}</code>`)}
    ${run.parentId && item('Reluare a', html`<a href="${runHref(run.parentId)}">${run.parentId}</a>`)}
    ${reruns.length > 0 && item('Reluată în', reruns.map((entry) => html`<a href="${runHref(entry.id)}">${entry.id}</a>`))}
    ${run.batchId && item('Lot', run.batchId)}
    ${run.midsceneId && item('ID Midscene', run.midsceneId)}
    ${run.report && item('Fișier raport', html`<a href="${runHref(run.id)}/report" target="_blank" rel="noopener noreferrer"><code>${basename(run.report)}</code></a>`)}
  </dl>
</aside>
</div>`];
};

type Case = View['cases'][number];

function byCase(view: View) {
  const index = new Map<string, Run[]>();
  for (const run of [...view.runs].sort(newest)) {
    const rows = index.get(run.casePath) ?? [];
    rows.push(run);
    index.set(run.casePath, rows);
  }
  return index;
}

// A playwright-aware case reads passed only once its qualification is complete; each run keeps its own verdict.
const healthFacts = (view: View, entry: Case, last?: Run) => ({ last: last?.status, isQualified: card(view, entry).qualified });
const health = (view: View, entries: Case[], history: Map<string, Run[]>) =>
  askHealth(entries.map((entry) => healthFacts(view, entry, history.get(entry.path)?.[0]))).counts;

// SVG presentation attributes keep the proportional bars compatible with a hash-only style policy.
const bar = (counts: Record<string, number>) => {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  let x = 0;
  return html`<svg class="meter" viewBox="0 0 ${total || 1} 1" preserveAspectRatio="none" aria-hidden="true">
    ${Object.entries(counts).map(([name, n]) => {
      const start = x;
      x += n;
      return html`<rect class="s-${name}" x="${start}" width="${n}" height="1"/>`;
    })}
  </svg>`;
};

const dashboard = (view: View) => {
  const history = byCase(view);
  const all = [...view.runs].sort(newest);
  // Browser tests only, like the default tab every link below opens; the evaluations get one KPI of their own.
  const runs = all.filter(run => !isEval(run.casePath));
  const evals = all.filter(run => isEval(run.casePath));
  const activeCases = view.cases.filter(entry => !view.useless?.has(entry.path) && !isEval(entry.path) && !isArchived(entry));
  const zones = new Map<string, Case[]>();
  for (const entry of activeCases) {
    const { zone } = placement(entry);
    const group = zones.get(zone) ?? [];
    group.push(entry);
    zones.set(zone, group);
  }
  const passed = runs.filter((run) => run.status === 'passed').length;
  const failed = runs.filter((run) => run.status === 'failed');
  const errors = runs.filter((run) => run.status === 'error').length;
  const verdicts = runs.filter(run => !view.useless?.has(run.casePath) && ['passed', 'failed'].includes(run.status));
  const wins = verdicts.filter(run => run.status === 'passed').length;
  const rate = verdicts.length ? Math.round(100 * wins / verdicts.length) + '%' : '–';
  const films = runs.filter((run) => view.media?.get(run.id)?.hasVideo);
  const shots = runs.filter((run) => view.media?.get(run.id)?.screenshotCount);
  const recent = (items: Run[], kind: 'video' | 'photo') => {
    const film = kind === 'video';
    return html`<section class="panel"><div class="panel-head"><h2>${film ? 'Ultimele filmări' : 'Ultimele fotografii'}</h2><a href="/runs?${kind}=1">Toate</a></div>
      ${items.slice(0, 6).map(run => {
        const item = view.media!.get(run.id)!;
        return html`<a class="recent-row" href="${runHref(run.id)}#${film ? 'video' : 'capturi'}">
          ${!film && item.firstScreenshot ? html`<img width="96" height="60" loading="lazy" src="${shotHref(run, item.firstScreenshot)}" alt="">` : html`<span class="poster">${film ? '▶' : '📷'}</span>`}
          <div><strong>${run.title}</strong><div><small>${time(run.queuedAt)}${!film && ` · ${item.screenshotCount} foto`}</small></div></div>
        </a>`;
      })}${!items.length && html`<p class="muted">${film ? 'Nicio filmare.' : 'Nicio fotografie.'}</p>`}
    </section>`;
  };
  const kpi = (href: string, title: string, value: Part, note: Part) =>
    html`<a class="panel kpi" href="${href}"><span>${title}</span><strong>${value}</strong><div>${note}</div></a>`;
  return html`<div class="head"><h1>Dashboard</h1><div class="head-actions"><a class="button" href="/guide">${glyph('book-open')} Ghid video</a>${newRun(view)}</div></div>
  ${queueNotice(view, all)}
  ${notice(view)}
  <section id="dashboard-live" data-live="${stamp(view)}">
    <div class="kpis">
      ${kpi('/runs?status=passed', 'Pass rate', rate, html`${bar({passed: wins, failed: verdicts.length - wins})} ${wins} din ${verdicts.length} cu verdict`)}
      ${kpi('/runs', 'Rulări', runs.length, `${passed} reușite · ${failed.length} picate · ${errors} erori`)}
      ${kpi('/runs?kind=eval', 'Evaluri', evals.length, `${evals.filter(run => run.status === 'passed').length} reușite · ${evals.filter(run => run.status === 'failed').length} picate`)}
      ${kpi('/cases', 'Cazuri', activeCases.length, `${health(view, activeCases, history).passed} au trecut ultima dată`)}
      ${kpi('/runs?video=1', '🎬 Cu video', films.length, 'Rulări cu fișier WebM')}
      ${kpi('/runs?photo=1', '📷 Cu foto', shots.length, 'Rulări cu fotografii')}
    </div>
    <section class="panel health"><div class="panel-head"><h2>Sănătate pe categorii</h2><a href="/cases?kind=eval">Evaluri</a></div>
      ${[...zones].sort(([a], [b]) => compareZones(a, b)).map(([zone, cases]) => {
        const c = health(view, cases, history);
        return html`<a class="health-row" href="${zoneHref(zone, '', 'browser', false)}">
          <strong>${zone}</strong>${bar(c)}
          <span><b class="good">${c.passed} ✓</b> · <b class="bad-text">${c.failed} ✕</b> · ${c.error} erori · ${c.active} active · ${c.other} fără verdict</span>
        </a>`;
      })}${!zones.size && html`<p class="muted">Niciun caz în cases/</p>`}
    </section>
    <div class="split recent">
      <section class="panel"><div class="panel-head"><h2>Ultimele rulări picate</h2><a href="/runs?status=failed">Toate</a></div>
        ${failed.slice(0, 6).map((run) => {
          const at = firstFailed(run.steps);
          return html`<a class="recent-row" href="${runHref(run.id)}${at === undefined ? '' : '#step-' + (at + 1)}">
            <span class="bad-text">✕</span><div><strong>${run.title}</strong><div class="inline-error">${failure(run)}</div><small>${time(run.queuedAt)}</small></div>
          </a>`;
        })}${!failed.length && html`<p class="muted">Nicio rulare picată.</p>`}
      </section>
      ${recent(films, 'video')}
      ${recent(shots, 'photo')}
    </div>
  </section>`;
};

const casesPage = (view: View) => {
  primeCases(view, view.cases.map(entry => entry.path));
  const params = view.url.searchParams;
  const q = params.get('q') ?? '';
  const restore = params.get('useless') === '1';
  const evals = kindOf(view) === 'eval';
  const reset = new URLSearchParams();
  if (restore) reset.set('useless', '1');
  if (evals) reset.set('kind', 'eval');
  const base = '/cases' + (reset.size ? '?' + reset : '');
  const groupFilter = params.get('group') ?? '';
  const zoneFilter = params.get('zone') ?? '';
  const pool = view.cases.filter(entry => !!view.useless?.has(entry.path) === restore);
  // The archived cases stay out of the lists and their counts, except in their own filter and among the useless ones.
  const current = restore ? pool : pool.filter(entry => !isArchived(entry));
  const stored = restore ? [] : pool.filter(entry => isEval(entry.path) === evals && isArchived(entry));
  // The tab comes first: search, zones, select-all and launch only ever see one kind.
  const catalog = zoneFilter === ARCHIVE && !restore ? stored : current.filter(entry => isEval(entry.path) === evals);
  const evalCount = current.filter(entry => isEval(entry.path)).length;
  const kinds = { browser: current.length - evalCount, eval: evalCount };
  const status = params.get('status') ?? '';
  const histories = byCase(view);
  const searchText = (entry: Case) => {
    const { zone, group } = placement(entry);
    return [entry.title, entry.path, zone, group].join(' ').toLocaleLowerCase('ro');
  };
  const video = params.get('video') === '1';
  const photo = params.get('photo') === '1';
  const legacyMedia = status === 'media' || params.get('media') === '1';
  let films = 0, shots = 0;
  primeZones(evals, zoneFilter, catalog.map(entry => placement(entry).zone));
  const { verdicts } = askHealth(catalog.map(entry => healthFacts(view, entry, histories.get(entry.path)?.[0])));
  const verdictOf = new Map(catalog.map((entry, index) => [entry, verdicts[index]]));
  const shown = catalog.filter((entry) => {
    const last = histories.get(entry.path)?.[0];
    const media = last && view.media?.get(last.id);
    const { zone, group } = placement(entry);
    if (!zoneMatches(evals, zoneFilter, zone) || (groupFilter && group !== groupFilter)
      || (status && status !== 'media' && status !== verdictOf.get(entry))
      || (legacyMedia && !hasMedia(media)) || (video && !media?.hasVideo) || (photo && !media?.screenshotCount)) return false;
    if (media?.hasVideo) films++;
    if (media?.screenshotCount) shots++;
    return true;
  });
  const launch = launches(view);
  // Why LLM automat may not launch a staged case: its next stage would rerun Mic on a case past it, or a run is active.
  const autoOff = (entry: Case) => {
    const { busy, e2eReady } = card(view, entry);
    const off = askAutoOff(entry.playwright, busy, e2eReady);
    return off ? { Busy: 'Cazul are o rulare în coadă sau în curs', Passed: 'Etapele LLM sunt trecute. Alege explicit un mod de rulare' }[off] : '';
  };
  const quick = (entries: Case[], group = false) => {
    if (!launch) return '';
    const valid = entries.filter((entry) => !entry.error);
    const why = valid.map(autoOff).find(Boolean);
    return html`<button type="button" class="small quick" form="quick-run" ${group ? html`data-group-run` : html`data-case-run`}${why && html` title="${why}"`}${(!valid.length || !!why || valid.some(entry => !isInvitation(entry.path) && !view.models.includes(caseModel(view, entry.path)))) && html` disabled`}>
      ${glyph('play')}${group ? html`Rulează <span data-size>${valid.length}</span>` : 'Rulează'}</button>`;
  };
  let nextIndex = 0;
  const caseRow = (entry: Case) => {
    const index = nextIndex++;
    const history = histories.get(entry.path) ?? [];
    const last = history[0];
    const summary = view.scenarioSummaries?.get(entry.path);
    const model = caseModel(view, entry.path);
    const saved = view.caseReviews?.get(entry.path);
    const reviewers = saved ?? view.autoReviewModels ?? [];
    const mode = saved === undefined ? 'inherit' : saved.length ? 'on' : 'off';
    const { zone, group } = placement(entry);
    const off = autoOff(entry);
    const local = isInvitation(entry.path);
    return html`<tr data-search="${searchText(entry)}" data-zone="${zone}" data-group="${group}" data-status="${verdictOf.get(entry)}" data-path="${entry.path}" data-title="${entry.title}" data-run-model="${view.caseModels?.get(entry.path) ?? ''}" data-eligible="${JSON.stringify(eligibleModels(entry.path, view.models))}" data-review-mode="${mode}" data-review-models="${JSON.stringify(reviewers)}">
  ${launch && html`<td class="check"><input type="checkbox" form="batch" name="casePath" value="${entry.path}" id="case-${index}" aria-label="Selectează ${entry.title}"${entry.error && html` disabled`} data-model="${model}" data-available="${String(!off && (local || view.models.includes(model)))}"${off && html` data-auto-off="${off}"`} data-modes="${card(view, entry).modes.join(' ')}"></td>`}
  <td data-label="Caz"><a class="strong" href="${scenarioHref(entry.path)}">${entry.title}</a>
    <code class="path" title="${entry.path}">${entry.path.replace(/^cases\//, '')}</code>
    ${entry.playwright !== undefined && stageBand(view, entry)}
    <p class="scenario-summary">${summary?.reviewers.length ? html`Opinii primite: ${modelNames(summary.reviewers)}` : 'Nicio opinie finalizată'}</p>
    ${summary?.latest && html`<div class="scenario-summary"><p class="clip scenario-correction" title="${summary.latest.body}">Ultima corecție: ${summary.latest.body}</p><p>Autor declarat: ${summary.latest.author} · ${time(summary.latest.createdAt)}</p></div>`}
    ${entry.error && html`<p class="inline-error"><span aria-hidden="true">! </span>YAML invalid: ${shortPaths(entry.error)}</p>`}
  </td>
  <td data-label="Execuție / Verificare"><div class="case-policy">${local ? html`<strong>Playwright local</strong><small>Profil nou · fără AI</small>` : modelValue(model)}
    ${local ? '' : isEval(entry.path) ? html`<small class="muted">Evaluare · Haiku fix</small>` : html`
      <div class="review-toggle"><button type="button" role="switch" aria-checked="${String(reviewers.length > 0)}" aria-label="Verificare la eșec pentru ${entry.title}" data-case-edit data-review-toggle${entry.error && html` disabled`}>${glyph(reviewers.length ? 'shield-check' : 'shield-off')}${reviewers.length ? 'ON' : 'OFF'}</button><small>${mode === 'inherit' ? 'Moștenit' : 'Individual'}</small></div>
      <small class="reviewers">${reviewers.length ? modelNames(reviewers) : 'Fără verificatori'}</small>
      <button type="button" class="small policy-edit" data-case-edit${entry.error && html` disabled`}>${glyph('settings-2')}Editează</button>`}
  </div></td>
  <td data-label="Ultima rulare">${last ? html`<a class="last" href="${runHref(last.id)}">${badge(last.status)} ${time(last.startedAt ?? last.queuedAt)}</a>` : summary && summary.total > 0 ? html`<a href="${scenarioHref(entry.path)}">Doar în arhivă · ${summary.total}</a>` : html`<span class="muted">Niciodată</span>`}
    ${last && mediaPills(runHref(last.id), view.media?.get(last.id))}</td>
  <td class="actions"><div class="row-tools"><a href="${scenarioHref(entry.path)}">Istoric ${summary?.total ?? 0}</a>
    ${entry.playwright !== undefined
      // A staged case launches in the chosen mode whatever its last run; E2E and the export stay on its page.
      ? [quick([entry]), card(view, entry).e2eReady && html`<a class="button small" href="${scenarioHref(entry.path)}">${glyph('code')}Deschide E2E</a>`]
      : last && !isActive(last) && last.engine !== 'playwright' ? rerunActions(view, last) : quick([entry])}
    <button type="button" class="small" data-open="move-cases" data-move="${entry.path}">Mută</button>
    ${triageButton(entry.path, restore)}</div></td>
</tr>`;
  };
  const table = (entries: Case[]) => html`<div class="table"><table>
    <thead><tr>${launch && html`<th class="check"><span class="sr-only">Selectează</span></th>`}<th>Caz</th><th>Execuție / Verificare</th><th>Ultima rulare</th><th>Acțiuni</th></tr></thead>
    <tbody>${entries.map(caseRow)}</tbody>
  </table></div>`;
  const needle = q.trim().toLocaleLowerCase('ro');
  const visible = needle ? shown.filter(entry => searchText(entry).includes(needle)).length : shown.length;
  const total = restore ? count(catalog.length, 'caz marcat ca inutil', 'cazuri marcate ca inutile') : count(catalog.length, 'caz', 'cazuri');
  const subtitle = restore ? total : `${total} YAML. ${lead(view, 'Bifează unul sau mai multe și pornește-le împreună.')}`;
  // One flat table in the filter's order, its select-all and group launch over the visible rows.
  const selectAll = launch && html`<label class="select-all"><input type="checkbox" data-select> Selectează toate cazurile afișate</label>`;
  const list = html`<section id="cases-live" data-live="${stamp(view)}" aria-label="Lista cazurilor" data-scope>
  ${shown.length ? html`<div class="flat-tools">${selectAll}${quick(shown, true)}</div>${table(shown)}`
  : html`<div class="empty"><h2>${catalog.length ? 'Niciun caz pentru căutarea aceasta' : restore ? 'Niciun caz marcat inutil' : 'Niciun caz activ'}</h2>${catalog.length > 0 && html`<a href="${base}">Arată toate cazurile</a>`}</div>`}
  </section>`;
  // The fixed browser groups too, empty or not.
  const places = [...view.cases.flatMap(entry => entry.placement
    ? [entry.placement, placement({ ...entry, placement: undefined })]
    : [placement(entry)]),
    ...Object.entries(BROWSER_GROUPS).flatMap(([zone, groups]) => groups.map(group => ({ zone, group })))];
  const destinations = unique(places.map(p => p.zone)).sort(compareZones).map(zone => html`<div>
    ${['', ...unique(places.filter(p => p.zone === zone).map(p => p.group)).sort((a, b) => compareGroups(zone, a, b))].map(group =>
      html`<button type="button" class="chip" data-destination="${zone}" data-subgroup="${group}">${zone}${group && ` / ${group}`}</button>`)}
  </div>`);
  const suggest = (values: string[]) => unique(values).map((value) => html`<option value="${value}">`);
  // Its own form after the run form: the script copies the ticked cases into [data-move-paths] when it opens.
  const moveDialog = html`<dialog id="move-cases" aria-labelledby="move-cases-title" data-live="${digest(places)}">
<form method="post" action="/cases/group">
  <h2 id="move-cases-title">Mută selecția</h2>
  <div class="destinations">${destinations}</div>
  <p class="muted">Alege o destinație sau scrie numele unei categorii noi.</p>
  ${hidden('csrf', view.csrf)}<span data-move-paths hidden></span>
  <label class="field"><span>Categorie</span><input type="text" name="zone" required maxlength="64" list="move-zones" autocomplete="off"></label>
  <label class="field"><span>Subcategorie (opțională)</span><input type="text" name="group" maxlength="64" list="move-groups" autocomplete="off"></label>
  <datalist id="move-zones">${suggest(places.map((place) => place.zone))}</datalist>
  <datalist id="move-groups">${suggest(places.map((place) => place.group))}</datalist>
  <div class="dialog-actions">
    <button type="submit" class="primary">Mută</button>
    <button type="submit" name="reset" value="1" formnovalidate>Resetează gruparea</button>
    <button type="submit" formmethod="dialog" formnovalidate>Anulează</button>
  </div>
</form>
</dialog>`;
  // playwrightAll=1: the server queues every case whose E2E is open and no Playwright run of it is queued or running on this
  // version; the count here only tells how many it sees now.
  const localOnly = shown.length > 0 && shown.every(entry => isInvitation(entry.path));
  const localCases = localOnly && launch && !restore && zoneFilter !== ARCHIVE ? shown : [];
  const localFiltered = !!(status || video || photo || legacyMedia);
  const localScope = [zoneFilter, groupFilter].filter(Boolean).join(' / ');
  const localLabel = localFiltered
    ? (localScope ? `${localScope} (filtrat)` : 'filtrul')
    : (localScope || 'toate');
  const localRuns = new URLSearchParams({
    target: LOCAL,
    ...(zoneFilter && { zone: zoneFilter }),
    ...(groupFilter && { group: groupFilter }),
  });
  const e2eOn = !localOnly && launch && !evals && !restore && view.targets.includes(TEST_URL);
  const ready = e2eOn ? current.filter(entry => !isInvitation(entry.path) && card(view, entry).modes.includes('playwright')).length : 0;
  const e2eAll = e2eOn && html`<form method="post" action="/runs" class="direct" id="e2e-all-live" data-live="${digest([ready, view.csrf])}">
    ${formKeys(view)}${hidden('engine', 'playwright')}${hidden('model', 'auto')}${hidden('target', TEST_URL)}${hidden('verifyDb', 'true')}${hidden('playwrightAll', '1')}
    <button type="submit"${!ready && html` disabled`}>${glyph('play')}Rulează E2E · ${ready} pregătite</button>
  </form>`;
  // Only active scenarios that can launch: the archive, the useless list and the evaluations keep the next stage.
  const modes = !localOnly && launch && !evals && !restore && zoneFilter !== ARCHIVE && !launchStop(view) && catalog.some(entry => entry.playwright !== undefined);
  return html`<div class="head">
  <div><h1>${[restore ? 'Inutile' : 'Scenarii', zoneFilter, groupFilter].filter(Boolean).join(' / ')}</h1>
    <p class="muted" id="cases-count" data-live="${digest([subtitle, visible])}" data-total="${catalog.length}"
      data-label="${total}" data-subtitle="${subtitle}">${visible < catalog.length ? `${visible} din ${total}` : subtitle}</p>
    <p id="archive-cases" data-live="${digest([stored.length, zoneFilter])}">${stored.length > 0 && zoneFilter !== ARCHIVE
      && html`<a href="${zoneHref(ARCHIVE, '', kindOf(view), false)}">Arhivă scenarii · ${stored.length}</a>`}</p>
  </div>
  ${e2eAll && html`<div class="head-actions">${e2eAll}</div>`}
  ${localCases.length > 0 && html`<div class="head-actions"><form method="post" action="/runs" class="direct" id="local-all">
    ${formKeys(view)}${hidden('model', 'auto')}${hidden('target', '')}${hidden('verifyDb', 'true')}
    ${localCases.map(entry => hidden('casePath', entry.path))}
    <button type="submit"${localCases.some(entry => entry.error) && html` disabled`}>${glyph('play')}Rulează ${localLabel} · ${localCases.length}</button>
  </form></div>`}
</div>
${localOnly ? html`<p class="callout">Fiecare scenariu folosește un profil Chromium nou și date fictive. <a href="/runs?${localRuns.toString()}">Vezi capturile și filmările</a></p>` : notice(view)}
${kindTabs(view, kinds)}
<form class="filters" method="get" action="/cases" role="search">
  ${restore && hidden('useless', '1')}
  ${params.get('kind') && hidden('kind', params.get('kind')!)}
  ${categoryFields(view)}
  <label class="field grow"><span>Caută</span><input type="search" data-search-cases name="q" value="${q}" placeholder="Titlu, fișier sau categorie"></label>
  <a href="${base}">Resetează</a>
  <div class="summary">${[['','Toate'], ['passed','Reușite'], ['failed','Picate'], ['never','Nerulate']].map(([value,label]) =>
    html`<button type="submit" class="chip" name="status" value="${value}" aria-pressed="${String(status === value)}">${label}</button>`)}
    ${toggles(view, films, shots)}
  </div>
</form>
${modes && runModes()}
<p class="empty" data-no-cases hidden>Niciun caz pentru căutarea aceasta</p>
${list}
<p id="rerun-error" role="alert"></p>
${launch && html`<form method="post" action="/runs" id="batch">
  ${formKeys(view)}
  <div class="launch-bar">
    <fieldset class="launch-fields"${!localOnly && !!launchStop(view) && html` disabled`}>
      <legend class="sr-only">Lansare</legend>
      ${hidden('model', 'auto')}
      ${localOnly ? hidden('target', '') : targetField(view, '')}
      ${localOnly ? hidden('verifyDb', 'true') : !evals && dbField(true)}
      <output class="selected" data-selected>0 cazuri selectate</output>
      <button type="submit" class="primary">Rulează selecția</button>
    </fieldset>
    ${!localOnly && !evals && html`<button type="button" data-case-edit data-bulk disabled>${glyph('settings-2')}Editează selecția</button>`}
    <button type="button" data-open="move-cases" disabled>Mută selecția…</button>
    <button type="button" data-clear disabled>Deselectează</button>
  </div>
</form>
<form id="quick-run" method="post" action="/runs">${formKeys(view)}<span data-quick-fields hidden></span></form>
`}${moveDialog}${!evals && caseSettings(view)}
${triageForm(view, restore)}`;
};

// Selection, group actions and filtering use the same visible, runnable rows.
export const script = `
const updateReviewSettings = form => {
  const on = form.elements.mode.value === 'on';
  const n = new Set([...form.querySelectorAll('[name=model]:checked')].map(box => box.value)).size;
  form.querySelector('[data-reviewers]').disabled = !on;
  form.querySelector('[data-reviewers]').hidden = !on;
  form.querySelector('[data-save]').disabled = on && n === 0;
  form.querySelector('[data-review-count]').textContent = on ? n + ' verificatori selectați' + (n ? '' : '. Alege cel puțin unul.') : '';
};
for (const form of document.querySelectorAll('[data-review-settings]')) {
  form.addEventListener('change', () => updateReviewSettings(form));
  updateReviewSettings(form);
}
const BOX = 'input[type=checkbox][name=casePath]';
const ticked = () => [...document.querySelectorAll(BOX + ':checked')].map((box) => box.value);
const boxesIn = (scope) => [...scope.querySelectorAll(BOX + ':enabled')].filter(box => !box.closest('tr').hidden);
const effective = boxes => boxes.length === 1 ? boxes[0].dataset.model : 'auto';
// '' without the radios: the archive, the useless list and the evaluations launch the next stage.
const launchMode = () => document.querySelector('[data-run-mode]:checked')?.value ?? '';
// A box runs in a mode only when its row says so; the default keeps the saved model's availability.
const fits = (box, mode) => !box.disabled && (mode ? (box.dataset.modes ?? '').split(' ').includes(mode) : box.dataset.available === 'true');
const refreshQuick = () => {
  const mode = launchMode();
  for (const button of document.querySelectorAll('[data-group-run], [data-case-run]')) {
    const boxes = boxesIn(button.closest('tr, [data-scope]'));
    // Never a part of a group: one row the mode does not fit stops the whole launch.
    button.disabled = !boxes.length || !boxes.every(box => fits(box, mode));
    button.title = button.disabled ? (mode ? 'Modul ales nu se aplică tuturor cazurilor'
      : boxes.find(box => box.dataset.autoOff)?.dataset.autoOff ?? 'Caz invalid sau model indisponibil')
      : mode ? 'Rulează în modul ales' : 'Folosește setările salvate ale fiecărui caz';
    const size = button.querySelector('[data-size]');
    if (size) size.textContent = boxes.length;
  }
  // A rerun keeps its parent's choices, so it waits while an explicit mode is chosen.
  for (const button of document.querySelectorAll('#cases-live .row-tools :is(.direct button, [data-rerun])')) button.disabled = !!mode;
};
const sync = () => {
  for (const all of document.querySelectorAll('[data-select]')) {
    const boxes = boxesIn(all.closest('[data-scope]'));
    const on = boxes.filter((box) => box.checked).length;
    all.checked = on > 0 && on === boxes.length;
    all.indeterminate = on > 0 && on < boxes.length;
    all.disabled = !boxes.length;
  }
  const selected = [...document.querySelectorAll(BOX + ':checked')];
  const n = selected.length;
  for (const out of document.querySelectorAll('[data-selected]')) out.textContent = n === 1 ? '1 caz selectat' : n + ' selectate';
  for (const button of document.querySelectorAll('[data-clear], [data-bulk], [data-open="move-cases"]:not([data-move])')) button.disabled = n === 0;
  const mode = launchMode();
  // A ticked row the search hides, or one the mode does not fit, stops the selection instead of leaving quietly.
  const hidden = selected.filter(box => box.closest('tr').hidden).length;
  const misfit = selected.filter(box => !fits(box, mode)).length;
  const batch = document.getElementById('batch');
  if (batch) {
    batch.elements.model.value = effective(selected);
    for (const button of document.querySelectorAll('#batch button[type=submit], [data-batch-submit]')) button.disabled = !n || hidden > 0 || misfit > 0;
  }
  const hint = document.querySelector('[data-mode-hint]');
  const text = hint && [document.querySelector('[data-run-mode]:checked')?.dataset.hint,
    hidden && hidden + ' selectate sunt ascunse de căutare.', misfit && misfit + ' selectate nu pot rula în modul ales.'].filter(Boolean).join(' ');
  if (hint && hint.textContent !== text) hint.textContent = text;
  refreshQuick();
};
// Keep a UUID for duplicate submissions, renew it for the next deliberate launch.
// Local HTTP on a LAN may not expose crypto.randomUUID.
const freshId = () => crypto.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const byte = crypto.getRandomValues(new Uint8Array(1))[0];
  return (c === 'x' ? byte & 15 : (byte & 3) | 8).toString(16);
});
document.addEventListener('formdata', ({ target, formData }) => {
  const key = target.elements.requestId;
  if (key) key.value = freshId();
  if (formData.get('runModel') === '@keep') formData.delete('runModel');
  const mode = launchMode();
  if (!mode || (target.id !== 'batch' && target.id !== 'quick-run')) return;
  formData.set('mode', mode);
  formData.set('model', 'auto');
  if (mode === 'full' || mode === 'playwright') {
    formData.set('target', document.querySelector('.run-modes').dataset.testUrl);
    formData.set('verifyDb', 'true');
  }
});
// Back/forward cache restores a used form. A new click after Back starts a new batch.
document.defaultView?.addEventListener('pageshow', event => {
  if (event.persisted) {
    for (const key of document.querySelectorAll('input[name=requestId]')) key.value = freshId();
    sync();
  }
});
const filterCases = () => {
  const search = document.querySelector('[data-search-cases]');
  if (!search) return;
  const needle = search.value.trim().toLocaleLowerCase('ro');
  let visible = 0;
  for (const row of document.querySelectorAll('tr[data-search]')) {
    row.hidden = !row.dataset.search.includes(needle);
    if (!row.hidden) visible++;
  }
  const header = document.getElementById('cases-count');
  header.textContent = visible < Number(header.dataset.total) ? visible + ' din ' + header.dataset.label : header.dataset.subtitle;
  for (const counter of document.querySelectorAll('[data-count]')) {
    const pill = counter.dataset.count === 'video' ? '.film' : '.photo';
    counter.textContent = document.querySelectorAll('tr[data-search]:not([hidden]) ' + pill).length;
  }
  for (const table of document.querySelectorAll('#cases-live .table')) table.hidden = !table.querySelector('tr[data-search]:not([hidden])');
  // A search that hides every listed row.
  document.querySelector('[data-no-cases]').hidden = !needle || !document.querySelector('tr[data-search]') || visible > 0;
};
const field = (name, value) => Object.assign(document.createElement('input'), { type: 'hidden', name, value });
const editCases = button => {
  const dialog = document.getElementById('case-settings');
  const form = dialog.querySelector('form');
  const row = button.closest('tr');
  const paths = row ? [row.dataset.path] : ticked();
  if (!paths.length) return;
  form.reset();
  form.querySelector('[data-edit-paths]').replaceChildren(...paths.map(path => field('casePath', path)));
  form.querySelector('[data-edit-title]').textContent = row ? row.dataset.title : paths.length + ' cazuri selectate';
  form.querySelector('h2').textContent = row ? 'Setările cazului' : 'Editează selecția';
  const rows = [...document.querySelectorAll('tr[data-path]')].filter(row => paths.includes(row.dataset.path));
  const allowed = rows.map(row => JSON.parse(row.dataset.eligible));
  const model = form.elements.runModel;
  for (const option of model.options) option.disabled = !!option.value && option.value !== '@keep' && !allowed.every(list => list.includes(option.value));
  model.value = row && [...model.options].some(option => option.value === row.dataset.runModel && !option.disabled) ? row.dataset.runModel : '@keep';
  form.elements.mode.value = row ? row.dataset.reviewMode : 'keep';
  const saved = row ? JSON.parse(row.dataset.reviewModels) : [];
  if (saved.length) for (const box of form.querySelectorAll('[name=model]')) box.checked = saved.includes(box.value);
  if (button.hasAttribute('data-review-toggle')) form.elements.mode.value = button.getAttribute('aria-checked') === 'true' ? 'off' : 'on';
  updateReviewSettings(form);
  dialog.showModal();
};
const quickRun = (button) => {
  const form = document.getElementById('quick-run');
  const boxes = boxesIn(button.closest('tr, [data-scope]'));
  if (!boxes.length || button.disabled) return;
  const target = document.querySelector('.launch-fields [name=target]').value;
  // The browser tab's DB choice in the launch bar; evaluations have none.
  const db = document.querySelector('.launch-fields [name=verifyDb]');
  form.querySelector('[data-quick-fields]').replaceChildren(field('model', effective(boxes)), field('target', target),
    ...(db ? [field('verifyDb', db.value)] : []), ...boxes.map(box => field('casePath', box.value)));
  form.requestSubmit();
};
const openRerun = async (button) => {
  const error = document.getElementById('rerun-error');
  button.disabled = true;
  error.textContent = '';
  try {
    const response = await fetch(button.dataset.rerun, { mode: 'same-origin', redirect: 'error' });
    if (!response.ok) throw Error();
    const dialog = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('dialog');
    if (!dialog) throw Error();
    document.body.append(document.adoptNode(dialog));
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();
  } catch {
    error.textContent = 'Dialogul de reluare nu s-a încărcat. Încearcă din nou.';
  } finally { button.disabled = false; }
};
let shot = 0;
// One index drives the carousel and the viewer, so the carousel already shows the viewer's shot when it closes.
const showShot = (index, title, text) => {
  const links = [...document.querySelectorAll('a[data-shot]')];
  if (!links.length) return;
  shot = (index + links.length) % links.length;
  const link = links[shot];
  const { href } = link;
  const { alt } = link.querySelector('img');
  for (const img of document.querySelectorAll('[data-shot-img]')) Object.assign(img, { src: href, alt });
  for (const a of document.querySelectorAll('[data-shot-open], [data-shot-original], [data-shot-download]')) a.href = href;
  for (const node of document.querySelectorAll('[data-shot-title]')) node.textContent = title || link.dataset.title || alt;
  // The steps that used the capture, then the full action: a step link brings its own, else the capture's first step's.
  for (const node of document.querySelectorAll('[data-shot-text]')) node.textContent = [link.dataset.steps, title ? text : link.dataset.text].filter(Boolean).join(' · ');
  for (const node of document.querySelectorAll('[data-frame]')) node.textContent = (shot + 1) + ' / ' + links.length;
  for (const a of links) if (a === link) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
  // Only the strip scrolls, sideways: scrollIntoView would move the page too.
  const strip = link.closest('.shots');
  const item = link.parentElement;
  strip.scrollLeft = item.offsetLeft - (strip.clientWidth - item.offsetWidth) / 2;
  return document.getElementById('shot-viewer');
};
// A swipe is one finger, mostly sideways, on the big image or the viewer's, with the page not pinch-zoomed.
let touch;
let swipedAt = 0;
document.addEventListener('touchstart', (event) => {
  const [first] = event.touches;
  const zoomed = (document.defaultView?.visualViewport?.scale ?? 1) > 1;
  touch = event.touches.length === 1 && !zoomed && event.target.closest('[data-swipe]') ? { x: first.clientX, y: first.clientY } : undefined;
}, { passive: true });
document.addEventListener('touchcancel', () => { touch = undefined; }, { passive: true });
document.addEventListener('touchend', (event) => {
  const start = touch;
  touch = undefined;
  if (!start || event.touches.length) return;
  const dx = event.changedTouches[0].clientX - start.x;
  const dy = event.changedTouches[0].clientY - start.y;
  if (Math.abs(dx) < 40 || Math.abs(dx) < 2 * Math.abs(dy)) return;
  swipedAt = Date.now();
  showShot(shot + (dx < 0 ? 1 : -1));
}, { passive: true });
document.addEventListener('click', (event) => {
  const target = event.target;
  const filter = target.closest('.filters a.chip');
  if (filter) {
    const query = filter.closest('form').elements.q.value;
    const params = new URLSearchParams(filter.search);
    if (query) params.set('q', query);
    else params.delete('q');
    filter.search = params.toString();
  }
  if (event.detail > 1 && target.closest('.direct button, [data-case-run], [data-group-run], .launch-fields button, [data-batch-submit]')) {
    event.preventDefault();
    return;
  }
  const thumb = target.closest('a[data-shot]');
  if (thumb) {
    event.preventDefault();
    showShot(Number(thumb.dataset.shot));
  }
  const enlarge = target.closest('[data-enlarge], [data-shot-open]');
  if (enlarge) {
    event.preventDefault();
    // Some browsers end a swipe on the big image with a click; it must not open the viewer.
    const swiped = 'shotOpen' in enlarge.dataset && Date.now() - swipedAt < 500;
    if (!swiped) showShot(Number(enlarge.dataset.enlarge ?? shot), enlarge.dataset.title, enlarge.dataset.text)?.showModal();
  }
  const step = target.closest('[data-shot-step]');
  if (step) showShot(shot + Number(step.dataset.shotStep));
  // The #video anchor scrolls to the film; the film starts at the second, once its metadata is known.
  const seek = target.closest('[data-seek]');
  const film = seek && document.querySelector('#video video');
  if (film) {
    const at = Number(seek.dataset.seek);
    if (film.readyState >= 1) film.currentTime = at;
    else film.addEventListener('loadedmetadata', () => { film.currentTime = at; }, { once: true });
    film.play()?.catch(() => {});
  }
  const opener = target.closest('[data-open]');
  const editor = target.closest('[data-case-edit]');
  if (editor) editCases(editor);
  if (opener) {
    const dialog = document.getElementById(opener.dataset.open);
    if (dialog?.id === 'move-cases') {
      const paths = opener.dataset.move ? [opener.dataset.move] : ticked();
      HTMLFormElement.prototype.reset.call(dialog.querySelector('form'));
      dialog.querySelector('h2').textContent = opener.dataset.move ? 'Mută cazul' : 'Mută selecția';
      dialog.querySelector('[data-move-paths]').replaceChildren(...paths.map(value => field('casePath', value)));
    }
    dialog?.showModal();
  }
  const destination = target.closest('[data-destination]');
  if (destination) {
    const form = destination.form;
    form.elements.zone.value = destination.dataset.destination;
    form.elements.group.value = destination.dataset.subgroup;
    form.requestSubmit();
  }
  const quick = target.closest('[data-group-run], [data-case-run]');
  if (quick) quickRun(quick);
  const retry = target.closest('[data-rerun]');
  if (retry) openRerun(retry);
  if (target.closest('[data-clear]')) {
    for (const box of document.querySelectorAll(BOX)) box.checked = false;
    sync();
  }
  const row = target.closest('tr[data-href]');
  if (row && !target.closest('a, button, dialog, input, select, textarea, label') && !getSelection()?.toString()) location.assign(row.dataset.href);
});
document.addEventListener('keydown', (event) => {
  // Alt+← is the browser's Back; the arrows belong to the gallery only while it or its viewer has the focus.
  const step = event.altKey || event.ctrlKey || event.metaKey ? 0 : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (step && (document.getElementById('shot-viewer')?.open || event.target.closest('[data-carousel]'))) {
    event.preventDefault();
    showShot(shot + step);
  }
});
document.addEventListener('input', ({ target }) => {
  if (target.matches('[data-search-cases]')) { filterCases(); sync(); }
});
document.addEventListener('change', ({ target }) => {
  if (target.matches('[data-select]')) {
    for (const box of boxesIn(target.closest('[data-scope]'))) box.checked = target.checked;
  } else if (target.matches('select') && target.form?.matches('[data-autosubmit]')) {
    target.form.requestSubmit();
  }
  if (target.matches('[data-select], ' + BOX + ', .launch-fields select, [data-run-mode]')) sync();
  if (target.matches('[data-video-select]')) {
    const video = document.querySelector('#video video');
    video.src = target.value;
    // The poster shows the first film.
    if (target.selectedIndex === 0 && video.dataset.poster) video.poster = video.dataset.poster;
    else video.removeAttribute('poster');
    document.querySelector('[data-video-download]').href = target.value;
    const mp4 = document.querySelector('[data-video-download-mp4]');
    if (mp4) mp4.href = target.value.replace(/\\.webm$/, '.mp4');
  }
});
const busy = () => document.hidden || document.querySelector('dialog[open]')
  || document.activeElement?.matches('[data-live] :is(input, select, textarea)');
const connection = (ok) => {
  for (const node of document.querySelectorAll('[data-connection]')) {
    node.textContent = ok ? '● Live · 5 s' : 'Actualizare întreruptă';
    node.classList.toggle('bad-text', !ok);
  }
};
let fetching = false;
setInterval(async () => {
  if (busy() || fetching) return;
  fetching = true;
  try {
    const response = await fetch(location.href, { headers: { accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error();
    const fresh = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!fresh.getElementById('main')) throw Error();
    connection(true);
    if (busy()) return;
    const kept = new Set(ticked());
    // Review boxes sit in refreshed regions: the list rows and a run page's form.
    const reviewKey = (box) => box.name + '=' + box.value;
    const picked = new Set([...document.querySelectorAll('[data-review]:checked')].map(reviewKey));
    let casesChanged = false;
    for (const region of document.querySelectorAll('[data-live]')) {
      const next = fresh.getElementById(region.id);
      if (!next || next.dataset.live === region.dataset.live) continue;
      if (region.id === 'media' && Array.from(region.querySelectorAll('video')).some(video => !video.paused)) continue;
      if (region.id === 'cases-live') casesChanged = true;
      if (region.classList.contains('sidebar')) {
        const branches = new Map([...region.querySelectorAll('details')].map(node => [node.dataset.category, node.open]));
        for (const node of next.querySelectorAll('details')) node.open = branches.get(node.dataset.category) ?? node.open;
      }
      const focused = region.contains(document.activeElement);
      region.replaceWith(document.adoptNode(next));
      // The fresh gallery opens on the first capture: put back the one on screen and the focus the arrows need.
      if (region.id === 'media') {
        showShot(Math.min(shot, document.querySelectorAll('a[data-shot]').length - 1));
        if (focused) document.querySelector('[data-carousel]')?.focus({ preventScroll: true });
      }
    }
    for (const box of document.querySelectorAll('[data-review]')) box.checked = picked.has(reviewKey(box));
    if (casesChanged) {
      for (const box of document.querySelectorAll(BOX)) box.checked = kept.has(box.value);
      filterCases();
      sync();
    }
  } catch { connection(false); }
  finally { fetching = false; }
}, 5000);
filterCases();
sync();
`;

const icons = {
  guide: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  cases: 'M4 3h16v18H4z M7 8l1 1 2-2 M13 8h4 M7 15l1 1 2-2 M13 15h4',
  runs: 'M4 5v5h5 M4 10a8.5 8.5 0 1 1 1 7 M12 7v5l4 2',
  failed: 'M5 5l14 14M19 5L5 19',
  useless: 'M4 5h16v15H4z M2 2h20v3H2z M9 10h6',
  video: 'M3 5h12v14H3z M15 10l6-4v12l-6-4',
  photo: 'M3 3h18v18H3z M3 17l5-5 4 4 4-5 5 6 M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  active: 'M2 12h5l3-8 4 16 3-8h5',
  archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
  review: 'M12 3l9 16H3z M12 9v5 M12 16.5v.5',
  settings: 'M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4',
};
const icon = (name: keyof typeof icons) => html`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const categoryTree = (view: View, section: string) => {
  const restore = section === 'cases' && view.url.searchParams.get('useless') === '1';
  const kind = kindOf(view);
  const pool = view.cases.filter(entry => !!view.useless?.has(entry.path) === restore);
  const zones = new Map<string, { total: number; groups: Map<string, number> }>();
  const add = (zone: string, group: string, n: number) => {
    const node = zones.get(zone) ?? { total: 0, groups: new Map<string, number>() };
    node.total += n;
    if (group) node.groups.set(group, (node.groups.get(group) ?? 0) + n);
    zones.set(zone, node);
  };
  // The browser tree lists every fixed group, empty ones with 0.
  if (kind === 'browser') for (const [zone, groups] of Object.entries(BROWSER_GROUPS)) for (const group of groups) add(zone, group, 0);
  // Only the current tab's zones, by path: an evaluation moved by hand into Chat stays in the evaluations tree.
  for (const entry of pool) if (isEval(entry.path) === (kind === 'eval')) {
    const { zone, group } = placement(entry);
    add(zone, group, 1);
  }
  // The browser tree points to the evaluations, which have a tab of their own, under Chat.
  const evals = kind === 'browser' ? pool.filter(entry => isEval(entry.path) && (restore || !isArchived(entry))).length : 0;
  const runId = /^\/runs\/([^/]+)\/?$/.exec(view.url.pathname)?.[1];
  const casePath = view.scenario?.casePath ?? view.url.searchParams.get('case')
    ?? (runId ? view.runs.find(run => run.id === decode(runId))?.casePath : undefined);
  const entry = view.cases.find(entry => entry.path === casePath);
  const place = entry && placement(entry);
  const filter = view.url.searchParams.get('zone') ?? '';
  // The old ?zone=Evaluri link on the evaluations tab marks Chat, unless a case moved by hand makes Evaluri a real zone there.
  const active = place?.zone ?? (filter === 'Evaluri' && kind === 'eval' && !zones.has(filter) ? CHAT : filter);
  const selected = place?.group ?? view.url.searchParams.get('group') ?? '';
  const link = (zone: string, n: number, group = '') =>
    html`<a href="${zoneHref(zone, group, kind, restore)}"${active === zone && selected === group && html` aria-current="page"`}><span>${group || zone}</span><b>${n}</b></a>`;
  // Folded unless current, Arhivă included: its cases never load into the default list.
  const items: [zone: string, Html][] = [...zones].map(([zone, node]) => [zone, html`<details data-category="${zone}"${active === zone && html` open`}>
        <summary>${link(zone, node.total)}</summary>
        <div class="children">${[...node.groups].sort(([a], [b]) => compareGroups(zone, a, b)).map(([group, n]) => link(zone, n, group))}
          ${!node.groups.size && html`<small class="muted">Nicio subcategorie</small>`}
        </div>
      </details>`]);
  if (evals) items.push([CHAT, html`<a href="${tabHref('/cases' + (restore ? '?useless=1' : ''), true)}"><span>Chat · evaluări</span><b>${evals}</b></a>`]);
  return html`<div class="tree"><h2>Categorii <span>· scenarii</span></h2>
    ${items.sort(([a], [b]) => compareZones(a, b)).map(([, item]) => item)}
  </div>`;
};

const sidebar = (view: View, current: string, id: string, tree: Html) => {
  const evals = kindOf(view) === 'eval';
  const cases = view.cases.filter(entry => isEval(entry.path) === evals);
  const runs = view.totals ? [] : view.runs.filter(run => isEval(run.casePath) === evals);
  const { total, running, failed, video, photo } = (view.archive ? view.archivedTotals : view.totals) ?? {
    total: runs.length, running: runs.filter(r => r.status === 'running').length,
    failed: runs.filter(r => r.status === 'failed').length,
    video: runs.filter(r => view.media?.get(r.id)?.hasVideo).length,
    photo: runs.filter(r => view.media?.get(r.id)?.screenshotCount).length,
  };
  const useless = cases.filter(entry => view.useless?.has(entry.path)).length;
  const scenarios = cases.filter(entry => !view.useless?.has(entry.path) && !isArchived(entry)).length;
  if (current === 'cases' && view.url.searchParams.get('useless') === '1') current = 'useless';
  if (current === 'runs' && view.archive) current = 'archive';
  if (view.url.searchParams.get('zone')) current = 'category';
  const nav = (name: keyof typeof icons, href: string, label: string, value?: number) =>
    html`<a href="${tabHref(href, evals && name !== 'dashboard' && name !== 'settings' && name !== 'guide')}"${name === current && html` aria-current="page"`}>${icon(name)}${label}${value !== undefined && html`<b class="${name === 'runs' && running ? 'pulse' : ''}">${value}</b>`}</a>`;
  const prefix = view.archive ? '/runs?archive=1&' : '/runs?';
  return html`<div class="sidebar" id="${id}" data-live="${digest([evals, total, running, failed, video, photo, tree.text, scenarios, useless, view.targets, view.version, view.archive, view.totals?.total])}">
    <a class="brand" href="/">${logo}<strong>TestPigeon<small>${shared(view) ? 'app-test' : view.targets.length ? view.targets.map((target, i) => html`${i > 0 && ' · '}${targetCell(target)}`) : 'Doar istoric'}</small></strong></a>
    <nav aria-label="Secțiuni">
      ${nav('dashboard', '/', 'Dashboard')}
      ${nav('guide', '/guide', 'Ghid')}
      ${nav('cases', '/cases', 'Scenarii', scenarios)}
      ${nav('runs', '/runs', 'Rulări', view.totals?.total ?? total)}
      ${nav('archive', '/runs?archive=1', 'Arhivă rulări', view.archivedTotals?.total)}
      ${nav('settings', '/settings', 'Setări')}
      ${tree}
      <h2>Scurtături</h2>
      ${nav('useless', '/cases?useless=1', 'Inutile', useless)}
      ${nav('failed', prefix + 'status=failed', 'Picate', failed)}
      ${!evals && nav('review', prefix + 'review=attention', REVIEW.attention)}
      ${nav('video', prefix + 'video=1', 'Cu video', video)}
      ${nav('photo', prefix + 'photo=1', 'Cu foto', photo)}
      ${!view.archive && nav('active', '/runs?status=running', 'Active', running)}
    </nav>
    <footer>${view.version && html`<small>TestPigeon v${view.version}</small>`}<span data-connection>● Live · 5 s</span></footer>
  </div>`;
};

export function render(view: View): string {
  const path = view.url.pathname.replace(/\/+$/, '') || '/';
  const id = /^\/runs\/([^/]+)$/.exec(path)?.[1];
  const section = path === '/guide' ? 'guide' : path === '/cases' ? 'cases' : path === '/' || path === '/dashboard' ? 'dashboard' : path === '/settings' ? 'settings' : 'runs';
  const history = view.history ?? (path === '/runs'
    ? snapshotHistory(view.runs, view.media, Object.fromEntries(view.url.searchParams), view.cases) : undefined);
  const tree = categoryTree(view, section);
  const film = view.guideFilm;
  const [title, main]: [string, Html] =
    section === 'dashboard' ? ['Dashboard', dashboard(view)]
    : section === 'guide' ? ['Ghid', guide(view.runs.filter(r => !isEval(r.casePath)), film && {
      run: film.run, player: videoPanel(film.run, film.films),
    })]
    : section === 'cases' ? ['Scenarii', view.scenario ? new Html(scenarioPage(view, view.scenario)) : casesPage(view)]
    : section === 'settings' ? ['Setări', settingsPage(view)]
    : path === '/runs' && history ? [view.archive ? 'Arhivă' : 'Rulări', runsPage(view, history)]
    : id !== undefined ? runPage(view, id)
    : ['Pagină inexistentă', missing('Pagina nu există', 'Adresa nu corespunde niciunei pagini a consolei.', html`<a href="/runs">Mergi la rulări</a>`)];
  return html`<!doctype html>
<html lang="ro">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title} · TestPigeon</title>
<link rel="icon" type="image/svg+xml" href="${mark}">
<style>${new Html(css)}</style>
</head>
<body>
<a class="skip" href="#main">Sari la conținut</a>
<div class="app-shell">
  <aside class="rail">${sidebar(view, section, 'desktop-nav', tree)}</aside>
  <header class="mobile"><button type="button" data-open="drawer" aria-label="Deschide meniul">☰</button>${logo}<strong>TestPigeon</strong><small data-connection>● Live · 5 s</small></header>
  <dialog id="drawer" aria-label="Meniu"><form method="dialog"><button>Închide</button></form>${sidebar(view, section, 'mobile-nav', tree)}</dialog>
  <main id="main">
    ${view.message && html`<p class="callout flash" role="status">${view.message}</p>`}
    ${main}
  </main>
</div>
<script>${new Html(script)}</script>
</body>
</html>
`.text;
}
