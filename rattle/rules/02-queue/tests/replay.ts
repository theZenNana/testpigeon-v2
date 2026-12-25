// How a vector's input is played on the console, the same for the old rules that wrote the answers and for the ones that
// replaced them. It only calls the console's public functions and leaves out what a clock or a random number decides.
import type * as Reviews from '../../../../console/reviews.ts';
import type * as Stores from '../../../../console/store.ts';

type Store = Stores.Store;
type Run = Stores.Run;
type Media = Stores.RunMedia;
export type Api = Pick<typeof Stores, 'isSlow' | 'openStore' | 'pageKind' | 'zoneMatches'> & Pick<typeof Reviews, 'reviewNext'> & {
  /** The scheduler's duration of a run that threw at this time, null when there is none. */
  elapsed: (run: Run, end: number) => number | null;
};
type Settings = { model?: string; reviews?: string[]; policies?: [string[], Parameters<Store['setPolicies']>[1]][] };
export type Step = [name: string, ...args: any[]];

const outcome = (work: () => unknown) => {
  try {
    return { value: work() ?? null };
  } catch (error) {
    return { error: (error as Error).message };
  }
};
const TRACE = '123e4567-e89b-12d3-a456-426614174000';

export function rules({ elapsed, isSlow, openStore, pageKind, reviewNext, zoneMatches }: Api) {
  const inStore = <T>(work: (store: Store) => T): T => {
    const store = openStore(':memory:');
    try {
      return work(store);
    } finally {
      store.close();
    }
  };
  const settle = (store: Store, { model, reviews, policies = [] }: Settings) => {
    store.setDefaults(model, reviews ?? []);
    for (const [paths, update] of policies) store.setPolicies(paths, update);
  };
  const stored = (store: Store) => store.list().map(({ id, status, target, requiredReviewModels, blocked, cancelled, error, hash, continuedFrom }) =>
    ({ id, status, target, requiredReviewModels, blocked, cancelled, error, hash, continuedFrom }));
  const asked = (store: Store, ids: string[]) =>
    [...store.reviews(ids)].map(([id, reviews]) => [id, reviews.map(({ model, status, body, traceId }) => [model, status, body, traceId])]);
  const steps: Record<string, (store: Store, ...args: any[]) => unknown> = {
    settle,
    enqueue: (store, runs) => store.enqueue(runs),
    import: (store, runs: Run[]) => runs.map((run) => store.importRun(run)),
    record: (store, run) => store.beginRecording(run),
    claim: (store, target) => store.claim(target)?.id,
    // over: what the runner reports about the run it was given.
    finish: (store, id, over) => store.finish({ ...store.get(id)!, ...over }),
    cancel: (store, batch) => store.cancel(batch),
    interrupt: (store) => store.interrupt(),
    unblock: (store, target, id) => store.unblock(target ?? undefined, id ?? undefined),
    archive: (store) => { const { archiveCount, archiveKey } = store.archiveBatch(); return [archiveCount, archiveKey, archiveKey && store.archive(archiveKey)]; },
    archiveIds: (store, ids) => store.archiveIds(ids),
    // A run that finish queued has the time of the play.
    batches: (store) => store.activeBatches().map((batch) => ({ ...batch, queuedAt: batch.queuedAt.startsWith('2026-12-16') ? batch.queuedAt : 'now' })),
    request: (store, ids, models) => store.requestReviews(ids, models),
    answer: (store, status) => {
      const review = store.claimReview();
      if (review) store.finishReview(review.id, status, 'text', status === 'error' ? undefined : TRACE);
      return review && [review.runId, review.model];
    },
    interruptReviews: (store) => { store.claimReview(); store.interruptReviews(); },
    media: (store, items: [string, Media][]) => store.setMediaBatch(items),
  };
  const play = (store: Store, script: readonly Step[]) => script.map(([name, ...args]) => outcome(() => steps[name](store, ...args)));
  const ids = (store: Store) => store.list().map(({ id }) => id);

  return {
    /** Any sequence of queue operations: what each one gave, then every run and its reviews. */
    queue: (script: Step[]) => inStore((store) => ({ steps: play(store, script), runs: stored(store), reviews: asked(store, ids(store)) })),
    enqueueBatch: (before: Step[], batch: Run[]) => inStore((store) => {
      play(store, before);
      return { ...outcome(() => store.enqueue(batch)), runs: stored(store) };
    }),
    beginRecording: (before: Step[], run: Run) => inStore((store) => {
      play(store, before);
      return { ...outcome(() => store.beginRecording(run)), runs: stored(store) };
    }),
    policies: (paths: any, update: any) => inStore((store) =>
      ({ ...outcome(() => store.setPolicies(paths, update)), models: [...store.caseModels()], reviews: [...store.caseReviews()] })),
    defaults: (model: any, reviews: any) => inStore((store) => {
      settle(store, { model: 'before', reviews: ['fable'] });
      return { ...outcome(() => store.setDefaults(model, reviews)), auto: outcome(() => store.setAutoReviewModels(reviews)).error ?? null,
        model: store.defaultModel(), reviews: store.autoReviewModels() };
    }),
    analysis: (script: Step[], id: string, note: any) => inStore((store) => {
      play(store, script);
      return { ...outcome(() => store.addAnalysis(id, note)), saved: store.analyses(id).map(({ body, author, videoSec }) => [body, author, videoSec]) };
    }),
    requestReviews: (script: Step[], wanted: string[], models: string[]) => inStore((store) => {
      play(store, script);
      return { count: store.requestReviews(wanted, models), reviews: asked(store, ids(store)) };
    }),
    /** The oldest queued review ends with this answer. */
    finishReview: (script: Step[], status: any, body: any, traceId: any) => inStore((store) => {
      play(store, script);
      const { id } = store.claimReview()!;
      return { ...outcome(() => store.finishReview(id, status, body, traceId)), reviews: asked(store, ids(store)) };
    }),
    correction: (path: any, hash: any, author: any, body: any) => inStore((store) =>
      ({ ...outcome(() => store.addCorrection(path, hash, author, body)), saved: typeof path === 'string' ? store.scenario(path).corrections.length : 0 })),
    reviewers: (script: Step[]) => inStore((store) => {
      play(store, script);
      return [...store.scenarioSummaries()].map(([path, { total, archived, reviewers }]) => [path, total, archived, reviewers]);
    }),
    /** The trace id a model call returned, kept on the failed review only when it is a UUID. */
    traceId: async (traceId: any) => {
      const store = openStore(':memory:');
      try {
        store.importRun({ id: 'a', casePath: 'cases/a.yaml', title: 'a', status: 'passed', queuedAt: '2026-12-16T10:00:00.000Z' });
        store.requestReviews(['a'], ['fable']);
        await reviewNext(store, [], new AbortController().signal, () => Promise.resolve({ text: 'no verdict', traceId }));
        return asked(store, ['a']).flatMap(([, reviews]) => (reviews as unknown[][]).map((review) => [review[1], review[3]]));
      } finally {
        store.close();
      }
    },
    elapsed,
    isSlow: (run: Run, now: number) => isSlow(run, now),
    pageKind: (filters: any) => pageKind(filters),
    zoneMatches: (evals: boolean, filter: string | undefined, zone: string) => zoneMatches(evals, filter, zone),
    listRuns: (script: Step[], filters: any, cases: any[]) => inStore((store) => {
      play(store, script);
      const { runs, counts, all, active, slow, total, page, pages, video, photo, blocked } = store.listRuns(filters, cases);
      return { runs: runs.map(({ id }) => id), counts, all, active, slow, total, page, pages, video, photo, blocked: blocked.map(({ id }) => id) };
    }),
    totals: (script: Step[]) => inStore((store) => {
      play(store, script);
      return [undefined, 'browser' as const, 'eval' as const].flatMap((kind) => [store.totals(kind), store.totals(kind, true)]);
    }),
  };
}
