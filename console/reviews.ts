// Model reviews of finished runs, one at a time, on demand: claims the oldest queued review, asks its model about
// the run's evidence and saves the checked opinion. Each review gets one model call; any failure ends it as error.
import * as Schema from 'effect/Schema';
import { reviewModel } from '../nodes/haiku.ts';
import { hasImages } from './models.ts';
import { evidence, readOpinion } from './review-evidence.ts';
import type { ReviewModel, Store } from './store.ts';

const isTraceId = Schema.is(Schema.String.check(Schema.isUUID()));
type Ask = (model: ReviewModel, prompt: string, images: string[], signal: AbortSignal) => Promise<{ text: string; traceId: string }>;

// False when nothing is queued. Never rejects for a claimed review and never asks its model twice.
export async function reviewNext(store: Store, roots: string[], signal: AbortSignal, ask: Ask = reviewModel): Promise<boolean> {
  const review = store.claimReview();
  if (!review) return false;
  // The saved error names only the failed step: model errors and answers may echo run data.
  let step = 'Nu am putut citi rularea.';
  let traceId: string | undefined;
  try {
    const run = store.get(review.runId);
    if (!run) throw new Error('missing run');
    step = 'Nu am putut pregăti pașii și capturile.';
    const { prompt, images } = evidence(roots, run, hasImages(review.model));
    step = 'Nu am primit un răspuns verificabil de la model. Poți cere din nou verificarea.';
    const reply = await ask(review.model, prompt, images, signal);
    traceId = reply.traceId;
    step = 'Modelul a răspuns fără un verdict sau o explicație validă.';
    const { status, body } = readOpinion(reply.text);
    step = 'Nu am putut salva verificarea.';
    store.finishReview(review.id, status, body, traceId);
  } catch {
    try {
      store.finishReview(review.id, 'error', step, isTraceId(traceId) ? traceId : undefined);
    } catch {
      // Store closed or refused: the review stays running and the next start marks it error.
    }
  }
  return true;
}
