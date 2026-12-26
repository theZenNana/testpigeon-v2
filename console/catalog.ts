import { invitations } from './invitations.ts';
import { localCases } from './local-cases.ts';
// The cases the console offers: one entry per YAML file the pack's Midscene project selects under its cases/, valid or not.
// Reads YAML from disk only, never through a symlink; errors go through redact with the pack's path cut off.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { collectWorkflowDocument } from '@midscene/test';
import { discoverTestFiles } from '@midscene/test/config';
import { loadPack, PACK } from './pack.ts';
import { playwrightPlan } from './playwright-plan.ts';
import { askPaths, askUnresolved } from './rattle.ts';
import { redact } from './result.ts';

const { default: project } = await loadPack();

export interface CatalogEntry {
  path: string;
  title: string;
  tags: string[];
  hash: string;
  error?: string;
  // Root cases only: whether console/playwright-plan.ts accepts the bytes behind `hash`.
  playwright?: boolean;
}

/** The cases under `root`/cases, read with the pack's project; tests pass a folder of their own. */
export function catalog(root = PACK): CatalogEntry[] {
  const execution = project.projects?.[0];
  if (!execution) throw new Error(`${PACK}/midscene.config.ts declares no execution project`);
  const nodes = new Map((project.nodes ?? []).map((node) => [node.name, node]));
  const realRoot = realpathSync(root);
  const clean = (error: unknown) => redact((error instanceof Error ? error.message : String(error)).replaceAll(`${root}${sep}`, ''));

  return invitations().concat(localCases(), discoverTestFiles(root, execution.files).flatMap((file) => {
    const path = relative(root, file).split(sep).join('/');
    const [{ place }] = askPaths([path]);
    if (place === 'outside') return [];
    const entry: CatalogEntry = { path, title: path, tags: [], hash: '' };
    // Without playwright the case stays unstaged; the error keeps POST /runs from sending it at all.
    if (place === 'bad-root') return [{ ...entry, error: 'pentru calificare, cazul trebuie să fie cases/<slug>.yaml, cu slug din litere mici, cifre și cratime' }];
    if (place === 'root') entry.playwright = false;
    try {
      if (lstatSync(file).isSymbolicLink() || realpathSync(file) !== join(realRoot, path)) throw new Error('symlink refused');
      // shortcut: collectWorkflowDocument reads the file again, so an edit between the two reads mismatches the hash; fine for files edited by hand.
      const bytes = readFileSync(file);
      entry.hash = createHash('sha256').update(bytes).digest('hex');
      if (place === 'root') entry.playwright = playwrightPlan(path, bytes.toString('utf8')) !== undefined;
      const document = collectWorkflowDocument(
        { projectId: execution.name, projectName: execution.name, sourcePath: path, absolutePath: file },
        { resolveNode: (name) => nodes.get(name), variables: execution.variables, env: process.env },
      );
      // The same checks as scripts/validate-cases.ts.
      const steps = [...Object.values(document.lifecycle).flat(), ...document.cases.flatMap((collected) => collected.definition.steps)];
      const unresolved = askUnresolved(steps.map((step) => step.input));
      for (const [index, step] of steps.entries()) {
        const node = nodes.get(step.node);
        if (!node) throw new Error(`unknown Node ${step.node}`);
        const parsed = node.inputSchema?.safeParse(step.input);
        if (parsed?.success === false) throw new Error(`${step.node} input: ${parsed.error.message}`);
        if (unresolved[index]) throw new Error(`unresolved variable in ${step.input.url}`);
      }
      const names = document.cases.map((collected) => collected.definition.name).join('; ');
      return [{ ...entry, title: redact(names || path), tags: [...new Set(document.cases.flatMap((collected) => collected.definition.tags ?? []))] }];
    } catch (error) {
      return [{ ...entry, error: clean(error) }];
    }
  }));
}
