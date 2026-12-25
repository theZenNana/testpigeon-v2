// The Playwright plan of a root case: the same YAML, read strictly, so only deterministic Nodes run without Midscene.
// A case is refused whole (undefined) on anything the Playwright runner would not execute as written.
import { z } from '@midscene/test';
import { javascriptInputSchema } from '@midscene/test/midscene';
import { parseDocument } from 'yaml';
import { loadPack } from './pack.ts';
import { askPaths, askPlan, askSpec, askSteps, type StepForm } from './rattle.ts';

export interface PlaywrightStep {
  node: string;
  input: Record<string, unknown>;
  phase: 'beforeAll' | 'case' | 'afterAll';
}

export interface PlaywrightPlan {
  title: string;
  steps: PlaywrightStep[];
}

/** A root case, never one in a folder. */
export const CASE_PATH = { test: (path: string) => askPaths([path])[0].root };

// The Nodes' own schemas decide their keys; Midscene's recordToReport options also take screenshots, which this runner never records.
const schemas = new Map<string, { safeParse(input: unknown): { success: boolean } } | undefined>([
  // The pack's Nodes that run without a model: the same list console/playwright-runtime.ts executes.
  ...(await loadPack()).playwrightNodes.map((node) => [node.name, node.inputSchema] as const),
  ['javascript', javascriptInputSchema],
  ['gotoUrl', z.strictObject({ url: z.string().min(1), waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional() })],
  ['recordToReport', z.strictObject({ title: z.string().min(1), options: z.strictObject({ content: z.string() }).optional() })],
]);

// Schemas check resolved values, as Midscene does: qaId is 8 hex characters per process.
const sample = (input: Record<string, unknown>): unknown =>
  JSON.parse(JSON.stringify(input).replaceAll('${qaId}', '0123abcd').replaceAll('${baseUrl}', 'http://127.0.0.1'));

const INPUT: Record<StepForm, (value: unknown) => Record<string, unknown>> = {
  script: (script) => ({ script }),
  url: (url) => ({ url }),
  // The step timeout is dropped: the spec's test.setTimeout bounds the whole case instead.
  fields: (value) => { const { $: _, ...input } = value as Record<string, unknown>; return input; },
};
function planStep(raw: unknown, form: StepForm | undefined, phase: PlaywrightStep['phase']): PlaywrightStep | undefined {
  if (!form) return undefined;
  const [[node, value]] = Object.entries(raw as Record<string, unknown>);
  const input = INPUT[form](value);
  return schemas.get(node)?.safeParse(sample(input)).success ? { node, input, phase } : undefined;
}

/** What askPlan accepted. */
type PlanYaml = { beforeAll?: unknown[]; cases: [{ name: string; steps: unknown[] }]; afterAll?: unknown[] };

/** The YAML is read here; rattle/rules/03-catalog/tp2_plan/src/plan.rt says whether its outline and each step can run. */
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
  if (!askPlan({ path, yaml })) return undefined;
  const { beforeAll = [], cases: [entry], afterAll = [] } = yaml as PlanYaml;
  const raw = [
    ...beforeAll.map((step) => ({ step, phase: 'beforeAll' as const })),
    ...entry.steps.map((step) => ({ step, phase: 'case' as const })),
    ...afterAll.map((step) => ({ step, phase: 'afterAll' as const })),
  ];
  const forms = askSteps(raw.map(({ step }) => step));
  const steps = raw.map(({ step, phase }, index) => planStep(step, forms[index], phase));
  return steps.every((step): step is PlaywrightStep => step !== undefined) ? { title: entry.name, steps } : undefined;
}

const SPEC_FLAWS = { path: 'path must be a root case, cases/<slug>.yaml', hash: 'hash must be a lowercase hex SHA-256' };
/** A Playwright Test file for one case at one SHA-256; local imports through absolute file URLs, so it runs from any directory. */
export function playwrightSpec(path: string, hash: string, local = false): string {
  const flaw = askSpec(path, hash);
  if (flaw) throw new Error(`playwrightSpec: ${SPEC_FLAWS[flaw]}`);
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
