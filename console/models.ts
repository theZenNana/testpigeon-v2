// The models the console offers and which case may run with which. Browser runs: supported LiteLLM models, listed by the
// gateway at start, and for cases/e2e/ also the Claude models agent-run routes. Reviews: the Claude and Codex models of
// ~/.config/agent-run2 (models.yaml route, kept only where runners/<runner>.yaml allows the id). Offline: fixed fixtures.
// The rules over these ids are in rattle/rules/01-calificare/tp2_model. Imports only site.ts and rattle.ts: store.ts and
// a pack's port guard import this file.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';
import { parse } from 'yaml';
import { askCases, askModels, askOffers, type Offer } from './rattle.ts';
import { keyPath, site } from './site.ts';

export type ReviewModel = string;
type Runner = 'claude' | 'codex';

// Same id as PORT_MODEL in a pack's port guard, which cannot be imported here.
const HAIKU = 'claude-haiku-5-5';
export const LUNA = 'sub/gpt-5.6-luna';
// An execution check, never a Midscene driver, reviewer, or choice for a ported flow.
export const TRIAGE = 'gemini-decision-2-opus';
export const GEMINI_THRESHOLD = 0.5;
export const GEMINI = 'google/gemini-decision-2-20261215';
export const STUDIO = 'Google AI Studio';
export const routerKeyPath = join(homedir(), '.config/openrouter-voice-50.key');

const offline = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.MSQA_OFFLINE === '1';
const FIXTURE_ROUTES = new Map<string, Runner>([
  ['claude-opus-5-5', 'claude'], ['fable', 'claude'], ['claude-sonnet-5-5', 'claude'], [HAIKU, 'claude'],
  ['gpt-6-astra', 'codex'], ['gpt-5.6-sol', 'codex'], ['gpt-5.6-terra', 'codex'],
]);
const FIXTURE_LITE = ['sub/glm-5.3-flash', LUNA];

const decodeRoute = Schema.decodeUnknownSync(Schema.Struct({ route: Schema.Record(Schema.String, Schema.String) }));
const decodeAllow = Schema.decodeUnknownSync(Schema.Struct({ models: Schema.Struct({ allow: Schema.Array(Schema.String) }) }));
const decodeList = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }));

/** The claude and codex ids of dir/models.yaml's route that dir/runners/<runner>.yaml also allows, in route order.
 * A missing file allows nothing; an invalid one throws. */
export function readRoutes(dir: string): Map<string, Runner> {
  const read = (file: string): unknown => (existsSync(join(dir, file)) ? parse(readFileSync(join(dir, file), 'utf8')) : undefined);
  const allowed = (runner: Runner) => {
    const doc = read(`runners/${runner}.yaml`);
    return new Set(doc === undefined ? [] : decodeAllow(doc).models.allow);
  };
  const models = read('models.yaml');
  if (models === undefined) return new Map();
  const allow = { claude: allowed('claude'), codex: allowed('codex') };
  const routes = Object.entries(decodeRoute(models).route).filter((entry): entry is [string, Runner] =>
    (entry[1] === 'claude' || entry[1] === 'codex') && allow[entry[1]].has(entry[0]));
  // Agent-run ids reach argv and HTML, so only safe ones stay.
  const facts = askModels(routes.map(([id, runner]) => ({ id, claude: runner === 'claude' })));
  return new Map(routes.filter((_, index) => facts[index].safe));
}

const ROUTES = offline ? FIXTURE_ROUTES : readRoutes(join(homedir(), '.config/agent-run2'));

/** The reviewers a run can ask: configured Claude and Codex models, in models.yaml order. */
export const REVIEW_MODELS: string[] = [...ROUTES.keys()];
export const isReviewModel = (model: unknown): model is string => typeof model === 'string' && ROUTES.has(model);
/** The agent-run runner the model's run must report. */
export const reviewerRunner = (id: string): Runner | undefined => ROUTES.get(id);
/** Only Claude reviewers see the run's screenshots. */
export const hasImages = (id: string) => ROUTES.get(id) === 'claude';
const factsOf = (id: string) => askModels([{ id, claude: hasImages(id) }])[0];
/** A LiteLLM model Midscene drives by screenshot. */
export const isLiteModel = (id: string) => factsOf(id).lite;
/** A model a cases/e2e/ flow may run with: configured Claude, through agent-run, or supported LiteLLM. */
export const isFlowModel = (id: unknown) => typeof id === 'string' && factsOf(id).flow;

/** 'claude-opus-5-5' is Claude Opus 5.5, 'gpt-6-astra' GPT-6 Astra, 'sub/glm-5.3-flash' GLM 5.3 Flash. */
export const modelLabel = (id: string) =>
  id === TRIAGE ? 'Gemini Decision 2 · Opus 5.5 la respingere' :
  id.replace(/^sub\//, '').replace(/-(\d+)-(\d+)$/, '-$1.$2').split('-')
    .map((part) => (part === 'gpt' || part === 'glm' ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ').replace(/^GPT /, 'GPT-');

/** The browser-run models: supported LiteLLM models the gateway lists now, then configured Claude ones. Offline, the
 * fixtures without network. A gateway that fails or answers badly leaves Claude only; the key never reaches a log. */
export async function discoverModels(): Promise<string[]> {
  const claude = REVIEW_MODELS.filter(hasImages);
  if (offline) return [...FIXTURE_LITE, ...claude];
  // Offered only when the stage rule would choose it with these models; Rattle knows what the Gemini check needs.
  const checked = [...claude, TRIAGE];
  const [{ models }] = askCases([{ path: 'cases/a.yaml', hash: '', playwright: true, models: checked }]);
  if (models.large === TRIAGE && existsSync(routerKeyPath)) claude.push(TRIAGE);
  try {
    const response = await fetch(`${site.litellm.replace(/\/$/, '')}/models`, {
      headers: { authorization: `Bearer ${readFileSync(keyPath, 'utf8').trim()}` },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      console.error(`LiteLLM /models a răspuns ${response.status}; consola oferă doar modelele Claude.`);
      return claude;
    }
    return [...new Set(decodeList(await response.json()).data.map((model) => model.id).filter(isLiteModel)), ...claude];
  } catch (error) {
    // Only the error's name: a rejected header value would quote the key.
    console.error(`LiteLLM /models nu a răspuns (${error instanceof Error ? error.name : 'eroare'}); consola oferă doar modelele Claude.`);
    return claude;
  }
}

/** The models as the rules read them. */
export const offeredModels = (models: readonly string[]): Offer['models'] => models.map((id) => ({ id, claude: hasImages(id), routed: ROUTES.has(id) }));
const offer = (path: string, models: readonly string[], global?: string, own?: string): Offer => ({ path, global, own, models: offeredModels(models) });

/** The offered models the case at path may run with, in order. 'cases/' is the settings page's global model. */
export const eligibleModels = (path: string, models: readonly string[]): string[] => [...askOffers([offer(path, models)])[0].eligible];

/** The model a case runs with: its override or the global default, '' when that one is not eligible here, never replaced. */
export const executionModel = (path: string, models: readonly string[], defaultModel?: string, override?: string): string =>
  askOffers([offer(path, models, defaultModel, override)])[0].model;

/** One call for many cases: eligibleModels and executionModel then answer from memory. */
export function primeModels(cases: readonly { path: string; own?: string }[], models: readonly string[], defaultModel?: string) {
  askOffers(cases.flatMap(({ path, own }) => [offer(path, models), offer(path, models, defaultModel, own)]));
}
