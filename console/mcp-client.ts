// The stdio process has no DB handle, model keys or runner. Only the local console owns the queue.
import { site } from './site.ts';
import { randomUUID } from 'node:crypto';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as Request from 'effect/http/HttpClientRequest';
import { ARCHIVE } from './categories.ts';
import { askListing, askNeeded, askPosted, askQuestion, askRead, askSavedModel, askSelection, askStart } from './rattle.ts';
import { localRulePath } from './rattle-local.ts';

export class MidsceneError extends Schema.TaggedError<MidsceneError>()('MidsceneError', { message: Schema.String }) {}
const fail = (message: string) => Effect.fail(new MidsceneError({ message }));
const strings = Schema.Array(Schema.String);
const counts = Schema.Record(Schema.String, Schema.Int);
const usedModels = strings.annotate({ description: 'Distinct execution models saved with the batch runs.' });
const savedReviews = Schema.optionalKey(strings.annotate({
  description: 'Mandatory reviewers saved with every run of the batch. Absent when none or when runs differ.',
}));
const reviewCount = Schema.Int.annotate({ description: 'Runs saved with a non-empty mandatory reviewer list.' });
const verifyDb = Schema.Boolean.annotate({
  description: 'DB checks saved with the batch. false skips only the DB checks, not the data preparation.',
});
const engine = Schema.optionalKey(Schema.Literal('playwright').annotate({
  description: 'playwright: deterministic E2E runs without a model (models is []). Absent: Midscene runs.',
}));
export const BatchStatus = Schema.Struct({
  batchId: Schema.String, count: Schema.Int, counts, reviews: counts, models: usedModels,
  requiredReviewCount: reviewCount, requiredReviewModels: savedReviews, verifyDb, engine,
  completeCount: Schema.optionalKey(Schema.Int.annotate({
    description: 'Staged cases of the batch whose current revision passed large, small and Playwright. ' +
      'Separate from counts, which count runs. Absent when the batch has no staged case.',
  })),
  done: Schema.Boolean.annotate({ description: 'No run or review queued or running. Also true when stoppedUnverified.' }),
  stoppedUnverified: Schema.Boolean.annotate({
    description: 'done, yet a failure still misses answers from its mandatory reviewers. Not a verified result.',
  }),
  unverified: Schema.Int.annotate({ description: 'Failures still missing an answer from a mandatory reviewer.' }),
  blocked: Schema.Boolean, pollAfterSeconds: Schema.NullOr(Schema.Int),
  url: Schema.String, firstRun: Schema.String, nextOffset: Schema.NullOr(Schema.Int),
  failures: Schema.Array(Schema.Struct({
    casePath: Schema.String, status: Schema.String, model: Schema.optionalKey(Schema.String), review: Schema.String,
    requiredReviewModels: Schema.optionalKey(strings), answers: Schema.optionalKey(Schema.Int),
    step: Schema.optionalKey(Schema.String), reason: Schema.String, url: Schema.String,
    opinions: Schema.Array(Schema.Struct({ model: Schema.String, status: Schema.String, summary: Schema.optionalKey(Schema.String) })),
  })),
});
const requiredModel = Schema.String.annotate({
  description: 'The only model the next Midscene run of this case uses; for a staged case, the model of its next stage. ' +
    'Empty: no available model. Portal local and Admin local always uses Playwright without a model.',
});
const stageStatus = Schema.optionalKey(Schema.String.annotate({ description: 'Status of the latest run of this stage on the current revision.' }));
const requiredReviewModels = strings.annotate({ description: 'Mandatory reviewers of a failure, case rule or global. Empty: no review.' });
const autoReviewModels = strings.annotate({ description: 'Global mandatory reviewers, for cases without their own rule.' });
const hash = Schema.String.annotate({
  description: 'SHA-256, 64 lowercase hex characters, of the case YAML as the console reads it now. ' +
    'midscene_case_correction accepts only this revision.',
});
const Catalog = Schema.Struct({
  models: strings, autoReviewModels, csrf: Schema.String, correctionCsrf: Schema.String, target: Schema.NullOr(Schema.String),
  cases: Schema.Array(Schema.Struct({
    path: Schema.String, title: Schema.String, zone: Schema.String, group: Schema.String, hash, requiredModel, requiredReviewModels,
    // Present only on staged cases: Midscene large, then small, then Playwright E2E when playwright is true.
    playwright: Schema.optionalKey(Schema.Boolean.annotate({
      description: 'true: has a deterministic Playwright E2E stage. false: visual only, never runs with engine playwright.',
    })),
    complete: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Every stage of the current revision passed.' })),
    next: Schema.optionalKey(Schema.Literals(['large', 'small', 'playwright', 'complete']).annotate({
      description: 'The stage still missing. engine playwright accepts the case only at playwright or complete.',
    })),
    largeStatus: stageStatus, smallStatus: stageStatus, playwrightStatus: stageStatus,
  })),
});

export const ListedCases = Schema.Struct({
  requestId: Schema.String, targetAvailable: Schema.Boolean, models: strings, autoReviewModels,
  zones: strings.annotate({ description: `Every zone, ${ARCHIVE} included when an archived case exists.` }),
  totalEligible: Schema.Int.annotate({ description: `Active cases only, without the ${ARCHIVE} zone.` }),
  count: Schema.Int, cases: Catalog.fields.cases, nextOffset: Schema.NullOr(Schema.Int),
});
export const StartedBatch = Schema.Struct({
  batchId: Schema.String, count: Schema.Int, engine,
  model: Schema.optionalKey(Schema.String.annotate({
    description: 'The saved execution model, or mixed when the runs use different ones. Absent for engine playwright.',
  })), models: usedModels,
  requiredReviewCount: reviewCount, requiredReviewModels: savedReviews, verifyDb, url: Schema.String, pollAfterSeconds: Schema.Int,
});
export const CaseReview = Schema.Struct({ casePath: Schema.String, hash, models: requiredReviewModels, requiredModel });
export const CaseCorrection = Schema.Struct({
  casePath: Schema.String, hash: Schema.String.annotate({ description: 'The revision the note was appended to.' }),
  url: Schema.String.annotate({ description: 'The case history in the console.' }),
});

interface Filter { zone?: string; group?: string }
interface Selection extends Filter {
  requestId: string; cases?: readonly string[]; all?: boolean; model?: string; verifyDb?: boolean; engine?: 'playwright';
}
// Keep the request and its body within the same interruptible scope. Never follow a form redirect.
const request = Effect.fnUntraced(function* (path: string, body?: URLSearchParams) {
  const port = yield* Config.Port('MSQA_PORT').pipe(Config.withDefault(7419));
  const origin = 'http://127.0.0.1:' + port;
  const url = origin + path;
  const req = body ? Request.post(url).pipe(Request.bodyUrlParams(body)) : Request.get(url);
  const response = yield* HttpClient.execute(Request.setHeaders(req, { origin, 'x-midscene-client': 'stdio' }));
  const data = !body && response.status === 200 ? yield* response.json : undefined;
  return { status: response.status, data };
}, effect => effect.pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  Effect.timeout(15000),
  Effect.mapError(() => new MidsceneError({ message: 'Consola Midscene nu răspunde. La reluare păstrează același requestId.' })),
));

// The archive is fetched too: an explicit path or zone may still reach it, all=true and the plain list never do.
const catalog = Effect.gen(function* () {
  const response = yield* request('/automation?includeArchive=1');
  if (askRead(response.status) !== 'done') return yield* fail('Catalogul Midscene nu este disponibil.');
  return yield* Schema.decodeUnknownEffect(Catalog)(response.data).pipe(
    Effect.mapError(() => new MidsceneError({ message: 'Catalog Midscene invalid.' })),
  );
});
// Which cases are listed or started, and with which model, is Rattle's to say: rattle/rules/04-admit/tp2_select.
const QUESTION_FLAWS = { offset: 'offset trebuie să fie un întreg pozitiv sau zero.', batch: 'Folosește batchId din midscene_run.' };
const START_FLAWS = {
  request: 'Folosește requestId din midscene_cases.',
  playwright: 'engine playwright rulează fără model și mereu cu verifyDb=true. Scoate model și verifyDb.',
};

export const listCases = Effect.fnUntraced(function* ({ q, zone, group, offset = 0 }: Filter & { q?: string; offset?: number }) {
  const flaw = askQuestion(offset);
  if (flaw) return yield* fail(QUESTION_FLAWS[flaw]);
  const { cases, models, target, autoReviewModels } = yield* catalog;
  // Rattle has no Romanian lower case, so the text is searched here.
  const search = q?.trim().toLocaleLowerCase('ro');
  const { active, count, next = null, places } = askListing({
    zone, group, search: Boolean(search), offset,
    cases: cases.map(c => ({
      zone: c.zone, group: c.group, hit: Boolean(search) && [c.path, c.title, c.zone, c.group].join(' ').toLocaleLowerCase('ro').includes(search!),
    })),
  });
  return {
    requestId: randomUUID(), targetAvailable: !!target, models, autoReviewModels,
    zones: [...new Set(cases.map(c => c.zone))], totalEligible: active, count, cases: places.map(place => cases[place]), nextOffset: next,
  };
});

// Read-only: the rules are edited only in the console. The stdio token cannot post settings.
export const caseReview = Effect.fnUntraced(function* ({ casePath }: { readonly casePath: string }) {
  const found = (yield* catalog).cases.find(c => c.path === casePath);
  if (!found) return yield* fail('Test indisponibil. Verifică midscene_cases.');
  return { casePath, hash: found.hash, models: found.requiredReviewModels, requiredModel: found.requiredModel };
});

// The console checks casePath, the trimmed lengths and the revision; the hash is sent as given, never refreshed here.
export const caseCorrection = Effect.fnUntraced(function* ({ casePath, hash, author, body }: {
  readonly casePath: string; readonly hash: string; readonly author: string; readonly body: string;
}) {
  const { correctionCsrf } = yield* catalog;
  const url = 'https://' + site.consoleHost + '/cases?case=' + encodeURIComponent(casePath);
  const form = new URLSearchParams({ csrf: correctionCsrf, casePath, hash, author, body });
  // Not idempotent: a lost reply may hide a saved note, and a blind resend would add a second one.
  const reply = yield* request('/cases/correction', form).pipe(Effect.mapError(() => new MidsceneError({
    message: 'Consola nu a confirmat corecția. Poate s-a salvat: verifică istoricul cazului la ' + url + ' înainte să o retrimiți.',
  })));
  const answer = askPosted(reply.status);
  if (answer === 'conflict') {
    return yield* fail('HTTP 409: YAML-ul cazului nu mai are acest hash. Nimic nu s-a scris. ' +
      'Recitește YAML-ul și midscene_case_review, apoi trimite corecția cu hash-ul nou.');
  }
  if (answer !== 'done') {
    return yield* fail('Consola a refuzat corecția. HTTP ' + reply.status + '. Verifică casePath în midscene_cases, ' +
      'author 1-100 și body 1-1200 caractere după trim.');
  }
  return { casePath, hash, url };
});

const select = Effect.fnUntraced(function* ({ cases, all, zone, group, engine }: Selection, catalog: typeof Catalog.Type) {
  const { flaw, marks } = askSelection({ paths: cases, all: all === true, zone, group, playwright: engine === 'playwright', cases: catalog.cases });
  if (flaw === 'choice') return yield* fail('Alege o singură variantă. cases, zone cu group opțional, sau all=true.');
  if (flaw === 'cases') return yield* fail('Selecție goală, duplicată sau neeligibilă. Verifică midscene_cases.');
  if (flaw === 'blocked') {
    const blocked = catalog.cases.flatMap(({ path, next }, at) => marks[at] === 'no-plan' ? [path + ': nu are etapă Playwright']
      : marks[at] === 'too-early' ? [path + ': urmează etapa Midscene ' + next] : []);
    return yield* fail('E2E Playwright blocat, nimic nu a pornit. ' + blocked.join('; ') + '. ' +
      'Rulează întâi etapele Midscene care lipsesc (midscene_run fără engine).');
  }
  if (flaw === 'none-ready') {
    return yield* fail('E2E Playwright blocat: niciun caz din selecție nu are playwright=true cu ambele etape Midscene ' +
      'verzi pe versiunea curentă. Verifică next în midscene_cases.');
  }
  return catalog.cases.filter((_, at) => marks[at] === 'runs');
});

export const startBatch = Effect.fnUntraced(function* (input: Selection) {
  const playwright = input.engine === 'playwright';
  const flaw = askStart({ requestId: input.requestId, playwright, model: input.model !== undefined, verifyDb: input.verifyDb });
  if (flaw) return yield* fail(START_FLAWS[flaw]);
  const info = yield* catalog;
  if (!info.target) return yield* fail('app-test nu este configurat în consolă.');
  const chosen = yield* select(input, info);
  // Playwright needs no model: no case asks for one, so auto is posted, the only value the console accepts for it.
  const { post, needed } = askNeeded({
    asked: input.model, cases: playwright ? [] : chosen.map(c => ({ path: localRulePath(c.path), model: c.requiredModel, staged: c.playwright !== undefined })),
  });
  if (post === 'missing') return yield* fail('Un test ales nu poate rula cu niciun model disponibil. Verifică midscene_cases.');
  if (post === 'other') return yield* fail('model nu se potrivește cu modelul cerut de fiecare test ales: ' + needed.join(', ') + '.');
  // auto lets the console pick each case's own model; it refuses any other model a case does not allow.
  const model = post === 'one' ? needed[0] : 'auto';
  const form = new URLSearchParams({
    csrf: info.csrf, requestId: input.requestId, target: info.target, model, verifyDb: String(input.verifyDb ?? true),
  });
  if (playwright) form.set('engine', 'playwright');
  for (const c of chosen) form.append('casePath', c.path);
  const reply = yield* request('/runs', form);
  const answer = askPosted(reply.status);
  if (answer === 'conflict') {
    return yield* fail(playwright
      ? 'Consola a refuzat lotul E2E (HTTP 409): requestId folosit cu alte alegeri sau un caz nu mai are ambele etape ' +
        'Midscene verzi. Verifică midscene_status cu același ID, apoi next în midscene_cases.'
      : 'Cerere în conflict. Verifică midscene_status cu același ID.');
  }
  if (answer !== 'done') return yield* fail('Consola a refuzat lotul. HTTP ' + reply.status + '.');
  // A retried request may refer to a batch queued under older rules: report what was saved then.
  const saved = yield* batchStatus({ batchId: input.requestId });
  const reported = askSavedModel(saved.engine !== undefined, saved.models.length);
  const result: typeof StartedBatch.Type = {
    batchId: input.requestId, count: saved.count,
    ...(reported === 'engine' ? { engine: saved.engine } : { model: reported === 'one' ? saved.models[0] : 'mixed' }),
    models: saved.models, requiredReviewCount: saved.requiredReviewCount,
    ...(saved.requiredReviewModels && { requiredReviewModels: saved.requiredReviewModels }), verifyDb: saved.verifyDb,
    url: 'https://' + site.consoleHost + '/runs?q=' + input.requestId, pollAfterSeconds: 30,
  };
  return result;
});

export const batchStatus = Effect.fnUntraced(function* ({ batchId, offset = 0 }: { batchId: string; offset?: number }) {
  const flaw = askQuestion(offset, batchId);
  if (flaw) return yield* fail(QUESTION_FLAWS[flaw]);
  const response = yield* request('/automation?batchId=' + batchId + '&offset=' + offset);
  const answer = askRead(response.status);
  if (answer === 'unknown') return yield* fail('Lot de browser necunoscut.');
  if (answer !== 'done') return yield* fail('Starea lotului nu este disponibilă.');
  return yield* Schema.decodeUnknownEffect(BatchStatus)(response.data).pipe(
    Effect.mapError(() => new MidsceneError({ message: 'Raport Midscene invalid.' })),
  );
});
