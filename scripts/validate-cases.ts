// Offline check, no browser, no model, no test instance: every YAML case of the pack parses, names registered Nodes
// and passes their input schemas, and every local case the pack declares is accepted.
//   pnpm validate
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { collectWorkflowDocument } from '@midscene/test';
import { discoverTestFiles } from '@midscene/test/config';
import { localCases } from '../console/local-cases';
import { loadPack, PACK } from '../console/pack';
import { askPaths, askUnresolved } from '../console/rattle';
import { areas, isArea } from '../console/run-tags';

// The cases of the pack, through the pack's own Midscene project; loadPack refuses a .env at the root of the checkout.
const root = PACK;
const { default: project } = await loadPack();
const nodes = new Map((project.nodes ?? []).map((node) => [node.name, node]));
const execution = project.projects?.[0];
assert.ok(execution, `${PACK}/midscene.config.ts declares no execution project`);

const tagged = areas();
let steps = 0;
// Every file the run selects, in subfolders too (cases/e2e/, cases/eval/).
for (const absolutePath of discoverTestFiles(root, execution.files).sort()) {
  const sourcePath = relative(root, absolutePath).split(sep).join('/');
  assert.ok(askPaths([sourcePath])[0].place !== 'outside' && realpathSync(absolutePath) === join(realpathSync(root), sourcePath), 'unsafe case path');
  assert.ok(isArea(tagged[sourcePath] ?? ''), `${sourcePath}: add its pack/cube/action to the pack's areas.json`);
  const document = collectWorkflowDocument(
    { projectId: execution.name, projectName: execution.name, sourcePath, absolutePath },
    { resolveNode: (name) => nodes.get(name), variables: execution.variables, env: {} },
  );
  const all = [
    ...Object.values(document.lifecycle).flat(),
    ...document.cases.flatMap((collected) => collected.definition.steps),
  ];
  const unresolved = askUnresolved(all.map((step) => step.input));
  for (const [index, step] of all.entries()) {
    const node = nodes.get(step.node);
    assert.ok(node, `${sourcePath}: unknown Node ${step.node}`);
    const parsed = node.inputSchema?.safeParse(step.input);
    assert.ok(parsed === undefined || parsed.success, `${sourcePath}: ${step.node} input: ${parsed?.success === false ? parsed.error.message : ''}`);
    assert.ok(!unresolved[index], `${sourcePath}: unresolved variable in ${step.input.url}`);
  }
  steps += all.length;
  if (!process.argv.includes('--quiet')) console.log(`ok ${sourcePath}: ${document.cases.length} case(s), ${all.length} steps`);
}

// The import above has already refused a local case that rattle/rules/11-local does not accept.
if (!process.argv.includes('--quiet')) for (const { path, title } of localCases()) console.log(`ok ${path}: ${title}`);
console.log(`ok ${steps} steps valid`);
