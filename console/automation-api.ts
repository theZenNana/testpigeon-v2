// Read side for the local MCP adapter. Launches and corrections go through the ordinary POST /runs and /cases/correction forms.
import { createHmac } from 'node:crypto';
import { site } from './site.ts';
import * as Response from 'effect/http/HttpServerResponse';
import { isArchived, placement, primeCases } from './categories.ts';
import type { ConsoleState } from './http.ts';
import { executionModel, primeModels } from './models.ts';
import { localRulePath } from './rattle-local.ts';
import { askBatchStatus, askFirstFailed, askReviewed } from './rattle-result.ts';
import { askCatalogRows, askSavedBatch, askStageReport } from './rattle-views.ts';
import { cleanEvidence } from './review-evidence.ts';
import {
  isEval, latestReviews, nextStage, primeReviews, primeStageModels, requiredAnswers, reviewState, scenarioStates, stageModel, type Run,
} from './store.ts';
import { TEST_URL } from './views.ts';

type State = ConsoleState['Service'];

/** The stdio client's form token: valid only for its POST /runs, never for settings. Report links sign `id\nexpires`, never this text. */
export const automationToken = (state: State): string =>
  createHmac('sha256', state.key).update('midscene-automation-runs-v1').digest('hex');

/** The stdio client's correction token: valid only for its POST /cases/correction, never for runs or settings. */
export const correctionToken = (state: State): string =>
  createHmac('sha256', state.key).update('midscene-automation-corrections-v1').digest('hex');

// Effective rules only: '' is a case no available model can run, [] a failure nobody reviews.
// Without includeArchive the archive zone is left out, so an older stdio client's all=true never reaches it.
function catalog(state: State, includeArchive: boolean) {
  const { store } = state;
  const hidden = store.useless();
  const groups = store.groups();
  const reviews = store.caseReviews();
  const caseModels = store.caseModels();
  const defaultModel = store.defaultModel();
  const autoReviewModels = store.autoReviewModels();
  const known = state.cases();
  const placed = (c: (typeof known)[number]) => ({ ...c, placement: groups.get(c.path) ?? c.placement });
  primeCases(known.map(placed));
  const rows = askCatalogRows(includeArchive, known.map(c => ({
    path: localRulePath(c.path), hasError: c.error !== undefined, isHidden: hidden.has(c.path), isArchived: isArchived(placed(c)), plan: c.playwright, hasReviews: reviews.has(c.path),
  })));
  const listed = known.flatMap((c, index) => rows[index].kind === 'Out' ? [] : [{ c, ...rows[index] }]);
  const preferred = (path: string) => caseModels.get(path) ?? defaultModel;
  const staged = listed.flatMap(({ c, kind }) => kind === 'Staged' ? [c] : []);
  const states = scenarioStates(staged, staged.length ? store.list() : []);
  const scenarios = new Map(staged.map((c, index) => [c.path, states[index]]));
  // One call each for the whole catalog; the single questions below then answer from memory.
  primeStageModels(state.models, staged.map(c => ({ preferred: preferred(c.path), entry: placed(c) })));
  primeModels(listed.map(({ c }) => ({ path: c.path, own: caseModels.get(c.path) })), state.models, defaultModel);
  const cases = listed
    .map(({ c, kind, reviewers }) => {
      const base = { path: c.path, title: c.title, hash: c.hash, ...placement(placed(c)) };
      const requiredReviewModels = { Nobody: [], Own: reviews.get(c.path) ?? [], Global: autoReviewModels }[reviewers];
      if (kind === 'Local') return { ...base, requiredModel: '', requiredReviewModels, playwright: true, next: 'playwright' };
      // playwright absent: an older fixture, e2e or eval case keeps its single model and its old reply.
      const scenario = scenarios.get(c.path);
      if (!scenario) {
        return { ...base, requiredModel: executionModel(c.path, state.models, defaultModel, caseModels.get(c.path)), requiredReviewModels };
      }
      // The model the next ordinary Midscene launch uses: large until a large run passes, small after.
      return {
        ...base, requiredModel: stageModel(nextStage(scenario), state.models, preferred(c.path), placed(c)), requiredReviewModels,
        playwright: c.playwright, complete: scenario.complete, next: scenario.next,
        ...(scenario.large && { largeStatus: scenario.large.status }),
        ...(scenario.small && { smallStatus: scenario.small.status }),
        ...(scenario.playwright && { playwrightStatus: scenario.playwright.status }),
      };
    });
  return {
    csrf: automationToken(state), correctionCsrf: correctionToken(state), models: state.models, autoReviewModels,
    // Compatibility: stdio clients from v0.3.0 reject a catalog without it. Effective model of a native case, '' if unavailable.
    defaultModel: executionModel('cases/browser.yaml', state.models, defaultModel),
    target: state.targets.includes(TEST_URL) ? TEST_URL : null, cases,
  };
}

const runsUrl = 'https://' + site.consoleHost + '/runs';
// What the batch saved when it was queued, not the rules of today. A list differing between runs is not reported as one.
function saved(runs: Run[]) {
  const { models, reviewed, isShared, verifyDb } = askSavedBatch(runs);
  return { models, requiredReviewCount: reviewed, requiredReviewModels: isShared ? runs[0].requiredReviewModels : undefined, verifyDb };
}
// Both keys stay absent for a Midscene batch of unstaged cases, so its reply is the old one.
// completeCount: staged cases complete at their current revision, apart from the run counts.
function stages(state: State, runs: Run[]) {
  const cases = state.cases();
  const staged = cases.filter(c => c.playwright !== undefined);
  const states = scenarioStates(staged, staged.length ? state.store.list() : []);
  const completions = new Map(staged.map((c, index) => [c, states[index].complete]));
  const { isEngine, complete } = askStageReport(
    runs.map(run => ({ path: run.casePath, isPlaywright: run.engine === 'playwright' })),
    cases.map(c => ({ path: c.path, hasError: c.error !== undefined, completion: completions.get(c) })),
  );
  return { ...(isEngine && { engine: 'playwright' }), ...(complete !== undefined && { completeCount: complete }) };
}
function status(state: State, batchId: string, offset: number) {
  const runs = state.store.batch(batchId).filter(run => !isEval(run.casePath));
  if (!runs.length) return Response.empty({ status: 404 });
  const results = state.store.reviews(runs.map(run => run.id));
  const asked = askReviewed(runs.map(run => ({ status: run.status, required: run.requiredReviewModels?.length ?? 0 })));
  const reviewed = runs.map((run, index) => ({ run, opinions: results.get(run.id) ?? [], required: asked[index] ? run.requiredReviewModels : undefined }));
  primeReviews(reviewed.map(({ opinions, required }) => ({ reviews: opinions, required })));
  const rows = reviewed.map((it) => ({
    ...it, review: reviewState(it.opinions, it.required), answers: it.required && requiredAnswers(it.required, it.opinions),
  }));
  const held = new Map([...new Set(runs.map(run => run.target || TEST_URL))].map(target => [target, state.store.isBlocked(target)]));
  const { counts, reviews, unverified, isDone, isStoppedUnverified, isBlocked, failures, nextOffset } = askBatchStatus(rows.map(({ run, review, answers }) => ({
    status: run.status, required: run.requiredReviewModels?.length ?? 0, review, answers: answers ?? 0, isBlocked: !!run.blocked, isTargetHeld: !!held.get(run.target || TEST_URL),
  })), offset);
  return Response.jsonUnsafe({
    batchId, count: runs.length, counts, reviews, done: isDone, stoppedUnverified: isStoppedUnverified, unverified, ...saved(runs), ...stages(state, runs),
    blocked: isBlocked, pollAfterSeconds: isDone ? null : 30,
    failures: failures.map((index) => {
      const { run, opinions, required, review, answers } = rows[index];
      const failedAt = askFirstFailed(run.steps?.map(step => step.status) ?? []);
      const step = failedAt === undefined ? undefined : run.steps?.[failedAt];
      return {
        casePath: run.casePath, status: run.status, model: run.model, review, step: step && cleanEvidence(step.name).slice(0, 100),
        reason: cleanEvidence(step?.error || run.error || '').split('\n').slice(0, 2).join(' ').slice(0, 240),
        requiredReviewModels: required, answers,
        opinions: [...latestReviews(opinions).values()]
          .map(r => ({ model: r.model, status: r.status, summary: r.body && cleanEvidence(r.body).slice(0, 300) })),
        url: runsUrl + '/' + encodeURIComponent(run.id),
      };
    }),
    nextOffset,
    url: runsUrl + '?q=' + batchId, firstRun: runsUrl + '/' + encodeURIComponent(runs[0].id),
  });
}

export function automationResponse(state: State, url: URL): Response.HttpServerResponse {
  const batchId = url.searchParams.get('batchId');
  if (batchId === null) return Response.jsonUnsafe(catalog(state, url.searchParams.get('includeArchive') === '1'));
  const offset = Number(url.searchParams.get('offset') ?? '0');
  if (!Number.isSafeInteger(offset) || offset < 0 || !/^[0-9a-f-]{36}$/.test(batchId)) return Response.empty({ status: 400 });
  return status(state, batchId, offset);
}
