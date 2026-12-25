// Midscene MCP server over stdio: tools that call the console through ./mcp-client.ts.
// stdout is the JSON-RPC stream, so logs go to stderr and nothing here may print.
//   node console/mcp.ts (Node 26)
import pkg from '../package.json' with { type: 'json' };
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeStdio from '@effect/platform-node/NodeStdio';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import * as Schema from 'effect/Schema';
import { McpProtocol, McpServer, Tool, Toolkit } from 'effect/ai';
import { ARCHIVE } from './categories.ts';
import {
  BatchStatus, CaseCorrection as CaseCorrectionResult, CaseReview as CaseReviewResult, ListedCases, MidsceneError, StartedBatch,
  batchStatus, caseCorrection, caseReview, listCases, startBatch,
} from './mcp-client.ts';

const offset = Schema.optionalKey(Schema.Int.annotate({ description: 'Skip this many items, for the next page.' }));
const zone = Schema.optionalKey(Schema.String.annotate({
  description: `A zone name from midscene_cases. ${ARCHIVE} selects archived cases.`,
}));
const group = Schema.optionalKey(Schema.String.annotate({ description: 'A group name inside the zone, from midscene_cases.' }));
const casePath = Schema.String.annotate({ description: 'A case path from midscene_cases.' });

const Cases = Tool.make('midscene_cases', {
  description: 'List browser cases with their effective rules: requiredModel is the only model a case runs with ' +
    '(empty: none can run it), requiredReviewModels the mandatory reviewers of a failure (empty: none). ' +
    'Staged cases also return playwright, next (large, small, playwright or complete), complete and the status of each stage ' +
    'on the current revision; their requiredModel is the model of the next Midscene stage. ' +
    `Lists active cases only; archived cases appear only for a non-empty q or zone ${ARCHIVE}. ` +
    'Returns a new requestId for midscene_run.',
  parameters: Schema.Struct({
    q: Schema.optionalKey(Schema.String.annotate({
      description: `Text to search in case names and paths. Also searches the ${ARCHIVE} zone.`,
    })),
    zone, group, offset,
  }),
  success: ListedCases,
  failure: MidsceneError,
}).annotate(Tool.Strict, true).annotate(Tool.Readonly, true).annotate(Tool.Destructive, false);

const Run = Tool.make('midscene_run', {
  description:
    'Start a Midscene batch on app-test (writes data there). Pick exactly one selection: cases (case paths), ' +
    'all: true only when the user explicitly asked for all cases, or zone with optional group. ' +
    `all: true never runs the ${ARCHIVE} zone; archived cases run only by explicit cases or zone ${ARCHIVE}. ` +
    'Reuse the same requestId when retrying. Each case runs with its own requiredModel; model in the reply is mixed ' +
    'when they differ. engine playwright runs the deterministic E2E stage without a model, only for cases with ' +
    'playwright true and next playwright or complete: all and zone keep just those, explicit cases must all qualify. ' +
    'It refuses model and verifyDb false.',
  parameters: Schema.Struct({
    requestId: Schema.String.annotate({ description: 'The requestId from midscene_cases.' }),
    cases: Schema.optionalKey(Schema.Array(casePath)),
    all: Schema.optionalKey(Schema.Boolean.annotate({ description: `true runs every active case, never the ${ARCHIVE} zone.` })),
    zone, group,
    engine: Schema.optionalKey(Schema.Literal('playwright').annotate({
      description: 'playwright: deterministic E2E, no model, DB checks always on. Absent: ordinary Midscene run.',
    })),
    model: Schema.optionalKey(Schema.String.annotate({
      description: 'Optional check, not a choice: fails unless it equals the requiredModel of every selected case.',
    })),
    verifyDb: Schema.optionalKey(Schema.Boolean.annotate({
      description: 'Default true. false skips only the DB checks, not the data preparation.',
    })),
  }),
  success: StartedBatch,
  failure: MidsceneError,
}).annotate(Tool.Strict, true).annotate(Tool.Readonly, false).annotate(Tool.Destructive, true).annotate(Tool.Idempotent, true);

const Status = Tool.make('midscene_status', {
  description: 'Progress and errors of a batch, with the models and reviewers saved when it was queued. ' +
    'done means processing stopped; with stoppedUnverified it stopped before every mandatory reviewer answered.',
  parameters: Schema.Struct({ batchId: Schema.String.annotate({ description: 'The batchId from midscene_run.' }), offset }),
  success: BatchStatus,
  failure: MidsceneError,
}).annotate(Tool.Strict, true).annotate(Tool.Readonly, true).annotate(Tool.Destructive, false);

const CaseReview = Tool.make('midscene_case_review', {
  description: 'Read the effective rules of one browser case: its mandatory reviewers (empty: none) and requiredModel. ' +
    'Rules change only in the console. hash is the SHA-256 (lowercase hex) of the case YAML now: ' +
    'read it again after editing the YAML and pass it to midscene_case_correction.',
  parameters: Schema.Struct({ casePath }),
  success: CaseReviewResult,
  failure: MidsceneError,
}).annotate(Tool.Strict, true).annotate(Tool.Readonly, true).annotate(Tool.Destructive, false);

const CaseCorrection = Tool.make('midscene_case_correction', {
  description: 'Append a note to the case history saying what you changed in its YAML and why. Every call adds a new ' +
    'note and never replaces one, so after a reply you did not get, check the case history before sending again. ' +
    'A note records a change; it is not a validation of the case. HTTP 409: the YAML changed since you read hash.',
  parameters: Schema.Struct({
    casePath,
    hash: Schema.String.annotate({
      description: 'SHA-256, 64 lowercase hex, from midscene_case_review read AFTER your YAML edit. Sent exactly as given.',
    }),
    author: Schema.String.annotate({ description: 'Declared name of who made the change, not verified. 1-100 characters after trim.' }),
    body: Schema.String.annotate({ description: 'What changed in the YAML and why. 1-1200 characters after trim.' }),
  }),
  success: CaseCorrectionResult,
  failure: MidsceneError,
}).annotate(Tool.Strict, true).annotate(Tool.Readonly, false).annotate(Tool.Destructive, false).annotate(Tool.Idempotent, false);

const toolkit = Toolkit.make(Cases, Run, Status, CaseReview, CaseCorrection);
const handlers = toolkit.toLayer({
  midscene_cases: listCases,
  midscene_run: startBatch,
  midscene_status: batchStatus,
  midscene_case_review: caseReview,
  midscene_case_correction: caseCorrection,
});

const server = McpServer.toolkit(toolkit).pipe(
  Layer.provide(handlers),
  Layer.provideMerge(McpServer.layerStdio({
    name: 'midscene', version: pkg.version, protocols: [McpProtocol.v2025_06_18, McpProtocol.v2025_11_25],
  })),
  Layer.provide(NodeStdio.layer),
);

// runMain's own error report would log to stdout, so the failure is logged here, inside LogToStderr.
NodeRuntime.runMain(
  Layer.launch(server).pipe(
    Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause))),
    Effect.provideService(Logger.LogToStderr, true),
  ),
  { disableErrorReporting: true },
);
