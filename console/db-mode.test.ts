// Offline: a real runTestProject run of the app.db* nodes with MSQA_VERIFY_DB=false, read back through readResult.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runTestProject } from '@midscene/test/config';
import { readResult } from './result.ts';

const CONFIG = `
import { defineTestProject } from ${JSON.stringify(import.meta.resolve('@midscene/test/config'))};
import { createAppNodes, io } from ${JSON.stringify(new URL('../packs/app/nodes/app.ts', import.meta.url).href)};
export const docker = { calls: 0 };
io.composeExec = async () => {
  docker.calls++;
  throw new Error('db-mode test refuses Docker');
};
export default defineTestProject({
  projects: [{
    name: 'db-mode',
    fileSetup: { name: 'fake-page', setup: () => ({ startedAt: new Date(), page: {} }) },
    files: { include: ['cases/**/*.yaml'] },
  }],
  nodes: createAppNodes(),
});
`;

const CASE = `
cases:
  - name: DB checks off
    steps:
      - app.dbRowExists: { cube: crm/organizations, match: { name: Org } }
      - app.dbRowAbsent: { cube: crm/contacts, match: { email: gone@example.test } }
      - app.dbFieldEmpty: { cube: crm/contacts, match: { email: c@example.test }, field: organizationId }
`;

test('with MSQA_VERIFY_DB=false the app.db* nodes pass as skipped through a real run, without Docker', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'msqa-db-mode-'));
  const saved = { MSQA_VERIFY_DB: process.env.MSQA_VERIFY_DB, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const runDir = join(dir, 'run');
  process.env.MSQA_VERIFY_DB = 'false';
  process.env.MIDSCENE_RUN_DIR = runDir;
  // .mjs: Midscene imports it natively, so this test reads the same module's Docker counter.
  const configPath = join(dir, 'db-mode.config.mjs');
  writeFileSync(configPath, CONFIG);
  mkdirSync(join(dir, 'cases'));
  writeFileSync(join(dir, 'cases/db-mode.yaml'), CASE);

  const result = await runTestProject({ cwd: dir, configPath, testPath: 'cases/db-mode.yaml' });

  const summaries = result.cases.flatMap((item) => item.run?.steps ?? []).map((step) => String((step.output as { summary?: unknown } | undefined)?.summary));
  assert.equal(summaries.length, 3);
  for (const summary of summaries) assert.match(summary, /^SKIPPED DB/);
  const { docker } = (await import(pathToFileURL(configPath).href)) as { docker: { calls: number } };
  assert.equal(docker.calls, 0);
  const run = readResult(result.summaryPath, runDir);
  assert.equal(run.status, 'passed');
  assert.deepEqual(run.steps?.map((step) => [step.name, step.status]), [
    ['app.dbRowExists', 'skipped'],
    ['app.dbRowAbsent', 'skipped'],
    ['app.dbFieldEmpty', 'skipped'],
  ]);
});
