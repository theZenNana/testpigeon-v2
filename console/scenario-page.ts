import { isInvitation } from './invitations.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isArchived, placement } from './categories.ts';
import { html, glyph } from './html.ts';
import { modelLabel } from './models.ts';
import { site } from './site.ts';
import { askCases, type CaseAnswer, type CaseQuestion } from './rattle.ts';
import { isEval, latestReviews, pageKind, runsByCase, stateOf, type Run, type ScenarioState } from './store.ts';
import type { View } from './views.ts';
import type { Correction, Scenario } from './scenarios.ts';

type Entry = View['cases'][number];
type Stage = Exclude<ScenarioState['next'], 'complete'>;
type Card = CaseAnswer & { state: ScenarioState };

// Each view's cards, built once per render in one call and read by every row. The rules are in rattle/rules/01-calificare.
const cards = new WeakMap<View, Map<Entry, Card>>();
const cardsOf = (view: View, entries: readonly Entry[]) => {
  const index = runsByCase(view.qualificationRuns ?? view.runs);
  const test = view.targets.includes(site.testUrl);
  const questions = entries.map((entry): CaseQuestion => ({
    path: entry.path, hash: entry.hash, playwright: entry.playwright, broken: !!entry.error, test, models: view.models,
    invitation: isInvitation(entry.path), archived: isArchived(entry),
    preferred: view.caseModels?.get(entry.path) ?? view.defaultModel, runs: index.get(entry.path),
  }));
  return askCases(questions).map((answer, at): Card => ({ ...answer, state: stateOf(answer, questions[at].runs ?? []) }));
};
/** What a case shows and may launch, from the history http passes, else from view.runs. */
export function card(view: View, entry: Entry): Card {
  let known = cards.get(view);
  if (!known) {
    const all = cardsOf(view, view.cases);
    cards.set(view, known = new Map(view.cases.map((it, at) => [it, all[at]])));
  }
  let found = known.get(entry);
  if (!found) known.set(entry, found = cardsOf(view, [entry])[0]);
  return found;
}
/** The model of the stage the case runs next, '' when none is offered. */
export const stagedModel = (view: View, entry: Entry) => {
  const { models, stage } = card(view, entry);
  return models[stage];
};

const STAGE: Record<Stage, string> = { large: '1 Mare', small: '2 Mic', playwright: '3 E2E' };
const WHERE: Record<Stage, string> = { large: 'modelul mare', small: 'modelul mic', playwright: 'E2E' };
// The current stage's run status, before WHERE; a stage without a run, or with a stale pass, reads Urmează.
const AT: Record<string, string> = { failed: 'Eșec la', error: 'Eroare la', interrupted: 'Întrerupt la', queued: 'În coadă ·', running: 'În curs ·' };
const MISSING: Record<'large' | 'small', string> = { large: 'Model mare indisponibil', small: 'Model mic indisponibil' };
/** The engine and stage a run carries; '' for a run from before the qualification. */
export const runStage = (run: Run) =>
  run.engine === 'playwright' ? 'E2E · Playwright' : run.stage === 'large' ? 'Etapa 1 · Mare' : run.stage === 'small' ? 'Etapa 2 · Mic' : '';
const FAILED: Record<string, string> = { failed: 'picată', error: 'eroare', interrupted: 'întreruptă' };

// How each look of a stage reads: its classes, its icon and its hidden text; a failed one names its run's status.
const LOOK: Record<Card['looks'][Stage], [string, string, string]> = {
  blocked: ['badge', 'lock', 'blocată'],
  passed: ['badge s-passed', 'circle-check', 'trecută'],
  failed: ['badge s-failed', 'circle-x', ''],
  active: ['badge s-running', 'loader-circle', 'în curs'],
  current: ['chip', 'circle-dot', 'curentă'],
};

/** One compact row: 1 Mare · 2 Mic · 3 E2E, or Vizual AI for a visual case. Each stage links to its run and names its
 * model; state is in the icon and the hidden text too, never in the color alone. */
export function stageBand(view: View, entry: Entry) {
  const { state, looks, models } = card(view, entry);
  const order: Stage[] = entry.playwright ? ['large', 'small', 'playwright'] : ['large', 'small'];
  const item = (stage: Stage) => {
    const run = state[stage];
    const model = stage === 'playwright' ? 'Playwright, fără model AI'
      : run ? modelLabel(run.actualModel ?? run.model ?? '') || 'model necunoscut'
      : modelLabel(models[stage]) || 'model indisponibil';
    const [look, icon, name] = LOOK[looks[stage]];
    const text = name || FAILED[run?.status ?? ''];
    const label = html`${glyph(icon)}${STAGE[stage]}<span class="sr-only"> · ${text} · ${model}</span>`;
    const attributes = html` class="${look}" title="${model}"${stage === state.next && html` aria-current="step"`}`;
    return run && icon !== 'lock' ? html`<a href="${`/runs/${encodeURIComponent(run.id)}`}"${attributes}>${label}</a>` : html`<span${attributes}>${label}</span>`;
  };
  return html`<div class="pills stages" role="group" aria-label="Calificare">${order.map(item)}
    ${entry.playwright === false && html`<span class="tag">${glyph('scan-eye')}Vizual AI</span>`}
    <span class="strong">${state.next === 'complete' ? 'Complet' : `${AT[state[state.next]?.status ?? ''] ?? 'Urmează'} ${WHERE[state.next]}`}</span></div>`;
}

const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}">`;
/** The current step's launch and, once E2E opens, its export. Standalone forms: none sits inside another. */
function stageActions(view: View, entry: Entry) {
  const { state, stage, busy, e2eReady: e2e } = card(view, entry);
  const keys = [hidden('csrf', view.csrf), hidden('requestId', randomUUID())];
  const midscene = view.targets.length > 0 && (state.next === 'large' || state.next === 'small');
  const model = midscene ? stagedModel(view, entry) : '';
  const shared = view.targets.length === 1 && view.targets[0] === site.testUrl;
  return html`<div class="controls">
    ${midscene && html`<form method="post" action="/runs" class="direct">${keys}${hidden('casePath', entry.path)}${hidden('model', model)}
      ${hidden('target', shared ? site.testUrl : '')}${hidden('verifyDb', 'true')}
      <button type="submit" class="primary"${(busy || !model) && html` disabled`}>${glyph('play')}${model ? `Rulează cu ${modelLabel(model)}` : MISSING[stage]}</button></form>`}
    ${e2e && view.targets.includes(site.testUrl) && html`<form method="post" action="/runs" class="direct">${keys}${hidden('engine', 'playwright')}
      ${hidden('model', 'auto')}${hidden('target', site.testUrl)}${hidden('verifyDb', 'true')}${hidden('casePath', entry.path)}
      <button type="submit" class="primary"${busy && html` disabled`}>${glyph('play')}${state.next === 'complete' ? 'Reia E2E' : 'Rulează E2E'}</button></form>`}
    ${e2e && html`<a class="button" href="${'/cases/playwright?' + new URLSearchParams({ case: entry.path })}" download>${glyph('file-down')}Exportă .spec.mjs</a>`}
  </div>`;
}

/** Other ways to run the case, one native form with its own requestId; the server resolves model=auto. Always on the test
 * target with DB checks; the card's modes open each radio. */
function runModes(view: View, entry: Entry) {
  const { busy, modes: open, models } = card(view, entry);
  const label = (stage: 'large' | 'small') => modelLabel(models[stage]) || 'indisponibil';
  const modes: [Card['modes'][number], string][] = [
    ['full', 'Cap-coadă'], ['large', `LLM mare · ${label('large')}`], ['small', `LLM mic · ${label('small')}`],
    ...entry.playwright ? [['playwright', 'Playwright E2E'] as [Card['modes'][number], string]] : [],
  ];
  return html`<details class="review-request"><summary>Alte moduri de rulare</summary>
    <form method="post" action="/runs">${hidden('csrf', view.csrf)}${hidden('requestId', randomUUID())}${hidden('casePath', entry.path)}
      ${hidden('model', 'auto')}${hidden('target', site.testUrl)}${hidden('verifyDb', 'true')}
      <fieldset class="run-modes"${busy && html` disabled`}><legend>Mod de rulare</legend>
        ${modes.map(([value, text]) => html`<label><input type="radio" name="mode" value="${value}" required${!open.includes(value) && html` disabled`}> ${text}</label>`)}
      </fieldset>
      <p class="muted">Pe app-test, cu verificări DB. ${entry.playwright ? 'Cap-coadă rulează mare, mic, apoi E2E și continuă singur până la primul eșec sau la final. LLM mic cere mare trecut, E2E cere ambele.'
        : 'Cap-coadă rulează mare, apoi mic și continuă singur până la primul eșec. Un caz vizual se oprește după mic. LLM mic cere mare trecut.'}</p>
      <button type="submit" class="primary"${!open.length && html` disabled`}>${glyph('play')}Pornește modul ales</button>
    </form></details>`;
}

const dates = new Intl.DateTimeFormat('ro-RO', { dateStyle: 'medium', timeStyle: 'medium' });
const time = (iso: string) => Number.isNaN(Date.parse(iso)) ? html`${iso}`
  : html`<time datetime="${iso}">${dates.format(new Date(iso))}</time>`;
const statuses = {
  queued: 'În coadă', running: 'Rulează', passed: 'Reușită', failed: 'Picată', error: 'Eroare', interrupted: 'Întreruptă',
};
const opinions = {
  queued: 'În coadă', running: 'În verificare', confirmed: 'Confirmă verdictul',
  disputed: 'Contestă verdictul', unclear: 'Neclar', error: 'Eroare',
};
const correction = (note: Correction) => html`<div class="analysis-entry">
  <p class="analysis-body">${note.body}</p>
  <p class="analysis-meta analysis-body">Autor declarat: ${note.author} · ${time(note.createdAt)}</p>
  <code class="path">Versiune: ${note.hash}</code>
</div>`;

/** Main content only. The caller wraps this trusted, escaped HTML in the console layout. */
export function scenarioPage(view: View, scenario: Scenario): string {
  const entry = view.cases.find(entry => entry.path === scenario.casePath);
  const category = entry ? placement(entry) : undefined;
  const archived = !!entry && isArchived(entry);
  const query = new URLSearchParams();
  if (isEval(scenario.casePath)) query.set('kind', 'eval');
  // A browser case moved by hand to Chat would otherwise open the eval tab, which pageKind infers from that zone.
  else if (category && pageKind({ zone: category.zone }) === 'eval') query.set('kind', 'browser');
  if (category) {
    query.set('zone', category.zone);
    if (category.group) query.set('group', category.group);
  }
  const reviews = scenario.runs.map(run => view.reviews?.get(run.id) ?? []);
  const reviewers = [...new Set(reviews.flat().filter(review =>
    ['confirmed', 'disputed', 'unclear'].includes(review.status)).map(review => review.model))];
  const [latest, ...older] = scenario.corrections;
  const validHash = !!entry && /^[0-9a-f]{64}$/.test(entry.hash);
  const knownRuns = scenario.runs.filter(run => run.hash);
  // Compare adjacent observations, not distinct hashes: returning to an earlier revision is also a change.
  const changes = knownRuns.flatMap((run, index) => {
    const previous = knownRuns[index + 1];
    return previous && previous.hash !== run.hash ? [{ hash: run.hash!, date: run.queuedAt }] : [];
  });
  const previousHash = knownRuns[0]?.hash ?? latest?.hash;
  if (validHash && previousHash && entry.hash !== previousHash) changes.unshift({ hash: entry.hash, date: '' });
  const unnoted = changes.filter(change => !scenario.corrections.some(note => note.hash === change.hash));
  // Runs are newest-first, so the last recording is the first attempt; a later pass never hides its failure.
  const created = scenario.runs.filter(run => run.recording).at(-1);
  const createdOk = created?.status === 'passed' && validHash && created.hash === entry.hash;
  const createdState = !created ? '' : createdOk ? 'Reușită din prima'
    : created.status !== 'passed' ? `Prima încercare: ${statuses[created.status] ?? created.status}`
    : created.hash && validHash ? 'Trecută pe altă versiune' : 'Trecută, versiune neconfirmată';
  const staged = entry?.playwright !== undefined && validHash && !entry.error;
  const content = html`<p class="back"><a href="${'/cases' + (query.size ? `?${query}` : '')}">${glyph('arrow-left')} Înapoi la cazuri</a></p>
    <header class="head"><div><h1 class="analysis-body">${entry?.title ?? scenario.runs[0]?.title ?? scenario.casePath}</h1>
      <p class="muted analysis-body">${category ? [category.zone, category.group].filter(Boolean).join(' · ') : 'Categorie necunoscută'}</p>
      <code class="path">${scenario.casePath}</code>
      <code class="path">Versiune curentă: ${validHash ? entry.hash : 'necunoscută'}</code></div></header>
    ${entry && isInvitation(entry.path) && !entry.error && view.targets.length > 0 && !view.useless?.has(entry.path) && !archived && html`
      <form method="post" action="/runs" class="direct">${hidden('csrf', view.csrf)}${hidden('requestId', randomUUID())}
        ${hidden('model', 'auto')}${hidden('target', '')}${hidden('verifyDb', 'true')}${hidden('casePath', entry.path)}
        <button type="submit" class="primary">${glyph('play')}Rulează local cu Playwright</button></form>`}
    ${staged && html`${stageBand(view, entry)}${stageActions(view, entry)}
      ${entry.playwright && html`<p class="muted">Pașii sunt automați. Modelele verifică raportul. Playwright îi repetă fără AI.</p>`}
      ${!view.useless?.has(entry.path) && !archived && view.targets.includes(site.testUrl) && runModes(view, entry)}`}
    ${!entry && html`<p class="callout warn">Cazul nu mai este în catalog. Istoricul rămâne disponibil.</p>`}
    ${entry?.error && html`<p class="callout warn analysis-body">Caz invalid: ${entry.error}</p>`}
    <div class="summary"><span class="chip"><b>${scenario.runs.length}</b> rulări, inclusiv arhive</span></div>
    ${created && html`<p class="callout" data-recording><a href="${`/runs/${encodeURIComponent(created.id)}`}">${glyph('video')} Creare live</a>
      <span class="badge s-${createdOk ? 'passed' : created.status !== 'passed' && Object.hasOwn(statuses, created.status) ? created.status : 'other'}">${createdState}</span>
      ${!createdOk && created.status === 'passed' && html`<code class="path">Versiune creare: ${created.hash ?? 'necunoscută'}</code>`}</p>`}
    <section class="callout info" aria-labelledby="scenario-corrections"><h2 id="scenario-corrections">${glyph('file-pen-line')} Corecții declarate</h2>
      ${latest ? html`<h3>Ultima corecție</h3>${correction(latest)}
        ${older.length > 0 && html`<details><summary>Toate notele de corecție</summary>${older.map(correction)}</details>`}`
        : html`<p class="muted">Nicio notă de corecție. Autor necunoscut.</p>`}
      ${unnoted.map(change => html`<div class="analysis-entry">
        <p>Schimbare fără notă. Autor necunoscut.</p><code class="path">Versiune: ${change.hash}</code>
        <p class="analysis-meta">${change.date ? html`Observată la rularea din ${time(change.date)}` : 'Versiunea curentă. Data modificării necunoscută.'}</p>
      </div>`)}
    </section>
    <section class="callout" aria-labelledby="scenario-verification"><h2 id="scenario-verification">${glyph('shield-check')} Verificare prin modele</h2>
      <p class="analysis-body" data-reviewers>${reviewers.length ? html`Opinii finalizate: ${reviewers.join(', ')}` : 'Nicio opinie finalizată.'}</p>
      <p class="muted">Opiniile verifică rulările. Nu identifică autorul corecției și nu schimbă verdictul.</p></section>
    <section aria-labelledby="scenario-runs"><h2 id="scenario-runs">${glyph('history')} Istoricul rulărilor</h2>
      ${!scenario.runs.length && html`<p class="callout">Nicio rulare în istoric.</p>`}
      ${scenario.runs.map((run, index) => html`<article class="callout" aria-label="${`Rulare ${run.id}`}">
        <div class="panel-head"><h3 class="analysis-body"><a href="${`/runs/${encodeURIComponent(run.id)}`}">Rulare ${run.id}</a></h3>
          <div class="controls"><span class="badge s-${Object.hasOwn(statuses, run.status) ? run.status : 'other'}">${statuses[run.status] ?? run.status}</span>
          ${runStage(run) && html`<span class="tag">${runStage(run)}</span>`}
          ${run.archived && html`<span class="chip">${glyph('archive')} Arhivată</span>`}</div></div>
        <p>${time(run.startedAt ?? run.queuedAt)}</p><code class="path">Versiune: ${run.hash ?? 'necunoscută'}</code>
        <p class="analysis-body">${run.recording ? html`${glyph('video')} Creare live`
          : run.engine === 'playwright' ? 'Playwright determinist, fără model AI'
          : html`Model efectiv: ${run.actualModel || 'necunoscut'} · Model cerut: ${run.model || 'necunoscut'}`}</p>
        <h4>Verificare prin modele</h4>
        ${reviews[index].length ? [...latestReviews(reviews[index]).values()].map(review => html`<div class="review-entry">
          <p class="analysis-body"><strong>${review.model}</strong> · ${opinions[review.status] ?? review.status} · ${time(review.finishedAt ?? review.requestedAt)}</p>
          <p class="analysis-body">${review.body || 'Fără notă.'}</p>
          ${review.traceId ? html`<details><summary>ID trace</summary><code class="path">${review.traceId}</code></details>` : html`<p class="muted">Trace indisponibil.</p>`}
        </div>`) : html`<p class="muted">Nicio verificare înregistrată.</p>`}
        <h4>Analize</h4>${run.analyses.length ? run.analyses.map(analysis => html`<div class="analysis-entry">
          <p class="analysis-body">${analysis.body}</p><p class="analysis-meta analysis-body">${analysis.author} · ${time(analysis.createdAt)}</p>
          ${analysis.videoSec !== undefined && Number.isFinite(analysis.videoSec) && analysis.videoSec >= 0
            && html`<p class="muted">Reper video: ${analysis.videoSec} s</p>`}
        </div>`) : html`<p class="muted">Nicio analiză.</p>`}
      </article>`)}
    </section>`;
  // The launch forms' fresh requestId stays out of the stamp, or every refresh would swap the region.
  const stamp = createHash('sha1').update(content.text.replace(/ name="requestId" value="[^"]*"/g, '')).digest('hex');
  return html`<div id="scenario-live" data-live="${stamp}">${content}</div>
    ${validHash && !entry.error ? html`<details class="panel"><summary>Adaugă o notă de corecție</summary>
      <p class="muted analysis-body">Autorul este declarat. Nota descrie versiunea de mai jos, fără a confirma cine a modificat fișierul.</p>
      <code class="path">Versiunea notei: ${entry.hash}</code>
      <form class="filters" method="post" action="/cases/correction">
        <input type="hidden" name="csrf" value="${view.csrf}">
        <input type="hidden" name="casePath" value="${scenario.casePath}">
        <input type="hidden" name="hash" value="${entry.hash}">
        <label class="field">Autor declarat<input type="text" name="author" maxlength="100" required></label>
        <label class="field grow">Notă de corecție<textarea class="analysis-body" name="body" maxlength="1200" required rows="4" cols="20"></textarea></label>
        <button type="submit" class="primary">Salvează nota</button>
      </form>
    </details>` : html`<p class="callout">Adăugarea unei note cere un caz valid și o versiune cunoscută în catalog.</p>`}`.text;
}
