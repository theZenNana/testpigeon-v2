// The models the console offers and which case may run with which. Browser runs: supported LiteLLM models, listed by the
// gateway at start, and for cases/e2e/ also the Claude models agent-run routes. Reviews: the Claude and Codex models of
// ~/.config/agent-run2 (models.yaml route, kept only where runners/<runner>.yaml allows the id). Offline: fixed fixtures.
// Imports only site.ts: store.ts and packs/app/nodes/port-guard.ts import this file.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';
import { parse } from 'yaml';
import { keyPath, site } from './site.ts';

export type ReviewModel = string;
type Runner = 'claude' | 'codex';

// Same id as PORT_MODEL in packs/app/nodes/port-guard.ts, which cannot be imported here.
const HAIKU = 'claude-haiku-5-5';
export const LUNA = 'sub/gpt-5.6-luna';
// An execution check, never a Midscene driver, reviewer, or choice for a ported flow.
export const TRIAGE = 'gemini-decision-2-opus';
export const GEMINI_THRESHOLD = 0.5;
export const GEMINI = 'google/gemini-decision-2-20261215';
export const STUDIO = 'Google AI Studio';
export const routerKeyPath = join(homedir(), '.config/openrouter-voice-50.key');
// Agent-run ids reach argv and HTML: lowercase letters, digits, dots and dashes only.
const SAFE_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
// LiteLLM models Midscene drives by screenshot: GLM 5.3 Flash and the GPT-5.x and GPT-6 families.
const LITE_ID = /^sub\/(glm-5\.3-flash|gpt-5\.[a-z0-9.-]+|gpt-6([.-][a-z0-9.-]+)?)$/;
// README, model verify 2026-12-15: the gateway lists these but answers 400 on the ChatGPT account.
const UNSUPPORTED_LITE = new Set(['sub/gpt-5.4', 'sub/gpt-5.4-mini']);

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
  return new Map(Object.entries(decodeRoute(models).route).filter((entry): entry is [string, Runner] =>
    (entry[1] === 'claude' || entry[1] === 'codex') && SAFE_ID.test(entry[0]) && allow[entry[1]].has(entry[0])));
}

const ROUTES = offline ? FIXTURE_ROUTES : readRoutes(join(homedir(), '.config/agent-run2'));

/** The reviewers a run can ask: configured Claude and Codex models, in models.yaml order. */
export const REVIEW_MODELS: string[] = [...ROUTES.keys()];
export const isReviewModel = (model: unknown): model is string => typeof model === 'string' && ROUTES.has(model);
/** The agent-run runner the model's run must report. */
export const reviewerRunner = (id: string): Runner | undefined => ROUTES.get(id);
/** Only Claude reviewers see the run's screenshots. */
export const hasImages = (id: string) => ROUTES.get(id) === 'claude';
export const isLiteModel = (id: string) => LITE_ID.test(id) && !UNSUPPORTED_LITE.has(id);
/** A model a cases/e2e/ flow may run with: configured Claude, through agent-run, or supported LiteLLM. */
export const isFlowModel = (id: unknown) => typeof id === 'string' && (hasImages(id) || isLiteModel(id));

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
  if (claude.includes(OPUS) && existsSync(routerKeyPath)) claude.push(TRIAGE);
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

const OPUS = 'claude-opus-5-5';
const isEvalCase = (path: string) => path.startsWith('cases/eval/');
const isE2eCase = (path: string) => path.startsWith('cases/e2e/');
// 'cases/' is the settings page's global model; native cases sit directly in cases/.
const takesOpus = (path: string) => path === 'cases/' || /^cases\/[^/]+\.ya?ml$/.test(path);

/** cases/eval/: Haiku only. cases/e2e/: configured Claude or supported LiteLLM. Other cases: what the console offers
 * except agent-run models, so LiteLLM in production and fixtures such as model-1 in tests; native cases and the settings
 * default also take Opus 5.5 when it is offered on the Claude runner. */
export function eligibleModels(path: string, models: readonly string[]): string[] {
  if (isEvalCase(path)) return models.filter((id) => id === HAIKU);
  if (isE2eCase(path)) return models.filter(isFlowModel);
  return models.filter((id) => id !== TRIAGE && (!ROUTES.has(id) || (id === OPUS && hasImages(id) && takesOpus(path))));
}

/** The model a case runs with. cases/eval/ always Haiku. Otherwise the case's override or the global default, '' when that
 * one is not eligible here, never replaced; with neither, Haiku for cases/e2e/ ('' when not offered) and Luna or the
 * first eligible non-agent-run model elsewhere. */
export function executionModel(path: string, models: readonly string[], defaultModel?: string, override?: string): string {
  if (isEvalCase(path)) return HAIKU;
  const eligible = eligibleModels(path, models);
  const chosen = override ?? defaultModel;
  if (chosen !== undefined) return eligible.includes(chosen) ? chosen : '';
  if (isE2eCase(path)) return eligible.includes(HAIKU) ? HAIKU : '';
  return eligible.includes(LUNA) ? LUNA : eligible.find((id) => !ROUTES.has(id)) ?? '';
}
