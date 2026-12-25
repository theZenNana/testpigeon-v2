import { isInvitation } from './invitations.ts';
// Read side for the local MCP adapter. Launches and corrections go through the ordinary POST /runs and /cases/correction forms.
import { createHmac } from 'node:crypto';
import { site } from './site.ts';
import * as Response from 'effect/http/HttpServerResponse';
import { isArchived, placement, primeCases } from './categories.ts';
import type { ConsoleState } from './http.ts';
import { executionModel, primeModels } from './models.ts';
import { cleanEvidence } from './review-evidence.ts';
import {
  isEval, latestReviews, nextStage, primeReviews, primeStageModels, requiredAnswers, reviewState, scenarioStates, stageModel, type ReviewState, type Run,
  type Status,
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
  primeCases(known.map(c => ({ ...c, placement: groups.get(c.path) ?? c.placement })));
  const listed = known.filter(c => c.error === undefined && !isEval(c.path) && !hidden.has(c.path));
  const placed = (c: (typeof listed)[number]) => ({ ...c, placement: groups.get(c.path) ?? c.placement });
  const preferred = (path: string) => caseModels.get(path) ?? defaultModel;
  const staged = listed.filter(c => c.playwright !== undefined && !isInvitation(c.path));
  const states = scenarioStates(staged, staged.length ? store.list() : []);
  const scenarios = new Map(staged.map((c, index) => [c.path, states[index]]));
  // One call each for the whole catalog; the single questions below then answer from memory.
  primeStageModels(state.models, staged.map(c => ({ preferred: preferred(c.path), entry: placed(c) })));
  primeModels(listed.map(({ path }) => ({ path, own: caseModels.get(path) })), state.models, defaultModel);
  const cases = listed
    .filter(c => includeArchive || !isArchived(placed(c)))
    .map(c => {
      const base = { path: c.path, title: c.title, hash: c.hash, ...placement(placed(c)) };
      if (isInvitation(c.path)) return { ...base, requiredModel: '', requiredReviewModels: [], playwright: true, next: 'playwright' };
      const requiredReviewModels = reviews.get(c.path) ?? autoReviewModels;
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
  const lists = new Set(runs.map(run => JSON.stringify(run.requiredReviewModels ?? null)));
  const shared = lists.size === 1 ? runs[0].requiredReviewModels : undefined;
  return {
    models: [...new Set(runs.flatMap(run => (run.model ? [run.model] : [])))],
    requiredReviewCount: runs.filter(run => run.requiredReviewModels?.length).length,
    requiredReviewModels: shared?.length ? shared : undefined,
    verifyDb: runs[0].verifyDb ?? true,
  };
}
// Both keys stay absent for a Midscene batch of unstaged cases, so its reply is the old one.
// completeCount: staged cases complete at their current revision, apart from the run counts.
function stages(state: State, runs: Run[]) {
  const paths = new Set(runs.map(run => run.casePath));
  const staged = state.cases().filter(c => c.playwright !== undefined && c.error === undefined && paths.has(c.path));
  return {
    ...(runs.every(run => run.engine === 'playwright') && { engine: 'playwright' }),
    ...(staged.length > 0 && { completeCount: scenarioStates(staged, state.store.list()).filter(scenario => scenario.complete).length }),
  };
}
// An interrupted run never queued its reviewers, so its saved list asks for nothing.
const requiredOf = (run: Run) => (run.status !== 'interrupted' && run.requiredReviewModels?.length ? run.requiredReviewModels : undefined);
function status(state: State, batchId: string, offset: number) {
  const runs = state.store.batch(batchId).filter(run => !isEval(run.casePath));
  if (!runs.length) return Response.empty({ status: 404 });
  const counts: Record<Status, number> = { queued: 0, running: 0, passed: 0, failed: 0, error: 0, interrupted: 0 };
  const reviews: Record<ReviewState, number> = { none: 0, pending: 0, attention: 0, validated: 0 };
  const results = state.store.reviews(runs.map(run => run.id));
  primeReviews(runs.map(run => ({ reviews: results.get(run.id) ?? [], required: requiredOf(run) })));
  const failures = [];
  let failureCount = 0;
  let unverified = 0;
  for (const run of runs) {
    counts[run.status]++;
    if (!['failed', 'error', 'interrupted'].includes(run.status)) continue;
    const opinions = results.get(run.id) ?? [];
    const required = requiredOf(run);
    const review = reviewState(opinions, required);
    reviews[review]++;
    const answers = required && requiredAnswers(required, opinions);
    if (required && answers !== required.length) unverified++;
    if (failureCount++ < offset || failures.length === 20) continue;
    const step = run.steps?.find(s => s.status === 'failed' || s.status === 'error');
    failures.push({
      casePath: run.casePath, status: run.status, model: run.model, review, step: step && cleanEvidence(step.name).slice(0, 100),
      reason: cleanEvidence(step?.error || run.error || '').split('\n').slice(0, 2).join(' ').slice(0, 240),
      requiredReviewModels: required, answers,
      opinions: [...latestReviews(opinions).values()]
        .map(r => ({ model: r.model, status: r.status, summary: r.body && cleanEvidence(r.body).slice(0, 300) })),
      url: runsUrl + '/' + encodeURIComponent(run.id),
    });
  }
  const done = counts.queued + counts.running + reviews.pending === 0;
  return Response.jsonUnsafe({
    batchId, count: runs.length, counts, reviews, done, stoppedUnverified: done && unverified > 0, unverified, ...saved(runs), ...stages(state, runs),
    blocked: runs.some(run => run.blocked) || runs.some(run => run.status === 'queued' && state.store.isBlocked(run.target || TEST_URL)),
    pollAfterSeconds: done ? null : 30, failures,
    nextOffset: offset + 20 < failureCount ? offset + 20 : null,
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
