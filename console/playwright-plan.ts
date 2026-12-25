// The Playwright plan of a root case: the same YAML, read strictly, so only deterministic Nodes run without Midscene.
// A case is refused whole (undefined) on anything the Playwright runner would not execute as written.
import { z } from '@midscene/test';
import { javascriptInputSchema } from '@midscene/test/midscene';
import { parseDocument } from 'yaml';
import { loadPack } from './pack.ts';

export interface PlaywrightStep {
  node: string;
  input: Record<string, unknown>;
  phase: 'beforeAll' | 'case' | 'afterAll';
}

export interface PlaywrightPlan {
  title: string;
  steps: PlaywrightStep[];
}

// Same pattern as RECORDING_PATH in store.ts: a root case, never a subdirectory.
export const CASE_PATH = /^cases\/[a-z0-9][a-z0-9-]{0,99}\.yaml$/;
const SHA256 = /^[0-9a-f]{64}$/;

// The Nodes' own schemas decide their keys; Midscene's recordToReport options also take screenshots, which this runner never records.
const schemas = new Map<string, { safeParse(input: unknown): { success: boolean } } | undefined>([
  // The pack's Nodes that run without a model: the same list console/playwright-runtime.ts executes.
  ...(await loadPack()).playwrightNodes.map((node) => [node.name, node.inputSchema] as const),
  ['javascript', javascriptInputSchema],
  ['gotoUrl', z.strictObject({ url: z.string().min(1), waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional() })],
  ['recordToReport', z.strictObject({ title: z.string().min(1), options: z.strictObject({ content: z.string() }).optional() })],
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));

// midscene.config.ts declares only these two variables; any other ${…} would reach the page unresolved.
const variablesKnown = (value: unknown): boolean =>
  typeof value === 'string' ? !value.replaceAll('${qaId}', '').replaceAll('${baseUrl}', '').includes('${')
  : Array.isArray(value) ? value.every(variablesKnown)
  : isRecord(value) ? Object.entries(value).every(([key, item]) => variablesKnown(key) && variablesKnown(item))
  : true;

// Schemas check resolved values, as Midscene does: qaId is 8 hex characters per process.
const sample = (input: Record<string, unknown>): unknown =>
  JSON.parse(JSON.stringify(input).replaceAll('${qaId}', '0123abcd').replaceAll('${baseUrl}', 'http://127.0.0.1'));

function planStep(raw: unknown, phase: PlaywrightStep['phase']): PlaywrightStep | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 1) return undefined;
  const [[node, value]] = Object.entries(raw) as [[string, unknown]];
  const schema = schemas.get(node);
  let input: Record<string, unknown>;
  if (node === 'javascript' && typeof value === 'string') input = { script: value };
  else if (node === 'gotoUrl' && typeof value === 'string') input = { url: value };
  else if (isRecord(value)) {
    const { $, ...rest } = value;
    // Only a step timeout, dropped: the spec's test.setTimeout bounds the whole case instead.
    if ('$' in value && !(isRecord($) && only($, ['timeout']) && Number.isInteger($.timeout) && Number($.timeout) > 0)) return undefined;
    input = rest;
  } else return undefined;
  return schema?.safeParse(sample(input)).success ? { node, input, phase } : undefined;
}

export function playwrightPlan(path: string, source: string): PlaywrightPlan | undefined {
  if (!CASE_PATH.test(path)) return undefined;
  const document = parseDocument(source);
  if (document.errors.length > 0 || document.warnings.length > 0) return undefined;
  let yaml: unknown;
  try {
    yaml = document.toJS(); // throws past maxAliasCount
  } catch {
    return undefined;
  }
  if (!isRecord(yaml) || !only(yaml, ['beforeAll', 'cases', 'afterAll']) || !variablesKnown(yaml)) return undefined;
  const { beforeAll = [], cases, afterAll = [] } = yaml;
  if (!Array.isArray(beforeAll) || !Array.isArray(afterAll) || !Array.isArray(cases) || cases.length !== 1) return undefined;
  const [entry] = cases as unknown[];
  if (!isRecord(entry) || !only(entry, ['name', 'tags', 'steps']) || typeof entry.name !== 'string' || !entry.name.trim()) return undefined;
  if (entry.tags !== undefined && !(Array.isArray(entry.tags) && entry.tags.every((tag) => typeof tag === 'string'))) return undefined;
  if (!Array.isArray(entry.steps) || entry.steps.length === 0) return undefined;
  const steps = [
    ...beforeAll.map((step) => planStep(step, 'beforeAll')),
    ...entry.steps.map((step) => planStep(step, 'case')),
    ...afterAll.map((step) => planStep(step, 'afterAll')),
  ];
  return steps.every((step): step is PlaywrightStep => step !== undefined) ? { title: entry.name, steps } : undefined;
}

/** A Playwright Test file for one case at one SHA-256; local imports through absolute file URLs, so it runs from any directory. */
export function playwrightSpec(path: string, hash: string, local = false): string {
  if (!CASE_PATH.test(path)) throw new Error('playwrightSpec: path must be a root case, cases/<slug>.yaml');
  if (!SHA256.test(hash)) throw new Error('playwrightSpec: hash must be a lowercase hex SHA-256');
  const [testModule, runtime] = local
    ? [import.meta.resolve('playwright/test'), new URL('./playwright-runtime.ts', import.meta.url).href]
    : ['playwright/test', './console/playwright-runtime.ts'];
  return [
    `import { test } from ${JSON.stringify(testModule)};`,
    `import { runPlaywright } from ${JSON.stringify(runtime)};`,
    `test(${JSON.stringify(path)}, async () => {`,
    '  test.setTimeout(900000);',
    `  await runPlaywright(${JSON.stringify(path)}, ${JSON.stringify(hash)});`,
    '});',
    '',
  ].join('\n');
}
