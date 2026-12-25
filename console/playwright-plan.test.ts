// Playwright plan parser, spec generator and the catalog's root-case naming, offline: fixtures only (temp dir), no browser, no instance.
//   MSQA_OFFLINE=1 pnpm exec tsx --test console/playwright-plan.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalog } from './catalog.ts';
import { CASE_PATH, playwrightPlan, playwrightSpec } from './playwright-plan.ts';

const HASH = 'a'.repeat(64);

const VALID = `# Source: fixture
beforeAll:
  - app.pairLogin: {}
cases:
  - name: Fixture case
    tags: [settings, live]
    steps:
      - app.browser:
          action: route
          path: /settings/accounts
      - javascript: document.title
      - gotoUrl: \${baseUrl}/cubes/crm%2Fquotes/new
      - gotoUrl:
          url: \${baseUrl}/cubes/crm%2Fquotes/new
          waitUntil: load
      - app.apiKeyLifecycle:
          name: E2E QA Key \${qaId}
          $:
            timeout: 300000
      - app.dbRowExists:
          cube: crm/organizations
          match:
            name: E2E QA Org \${qaId}
      - app.session:
          action: assert
          state: authenticated
          role: admin
      - app.reload: {}
afterAll:
  - recordToReport:
      title: fixture finished
      options:
        content: Pass or fail is in the step results above.
`;

// One case with the given steps, in flow style so each fixture stays on one line.
const oneCase = (...steps: string[]) => `cases:\n  - name: Fixture\n    steps:\n${steps.map((step) => `      ${step}\n`).join('')}`;

test('a valid root case becomes its title and the steps in run order, with their phase', () => {
  assert.deepEqual(playwrightPlan('cases/99-fixture.yaml', VALID), {
    title: 'Fixture case',
    steps: [
      { node: 'app.pairLogin', input: {}, phase: 'beforeAll' },
      { node: 'app.browser', input: { action: 'route', path: '/settings/accounts' }, phase: 'case' },
      { node: 'javascript', input: { script: 'document.title' }, phase: 'case' },
      { node: 'gotoUrl', input: { url: '${baseUrl}/cubes/crm%2Fquotes/new' }, phase: 'case' },
      { node: 'gotoUrl', input: { url: '${baseUrl}/cubes/crm%2Fquotes/new', waitUntil: 'load' }, phase: 'case' },
      { node: 'app.apiKeyLifecycle', input: { name: 'E2E QA Key ${qaId}' }, phase: 'case' },
      { node: 'app.dbRowExists', input: { cube: 'crm/organizations', match: { name: 'E2E QA Org ${qaId}' } }, phase: 'case' },
      { node: 'app.session', input: { action: 'assert', state: 'authenticated', role: 'admin' }, phase: 'case' },
      { node: 'app.reload', input: {}, phase: 'case' },
      { node: 'recordToReport', input: { title: 'fixture finished', options: { content: 'Pass or fail is in the step results above.' } }, phase: 'afterAll' },
    ],
  });
});

test('beforeAll and afterAll are optional', () => {
  assert.deepEqual(playwrightPlan('cases/99-fixture.yaml', oneCase('- app.reload: {}')), {
    title: 'Fixture',
    steps: [{ node: 'app.reload', input: {}, phase: 'case' }],
  });
});

for (const [label, path, source] of [
  ['a case in a subdirectory', 'cases/e2e/99-fixture.yaml', VALID],
  ['a .yml file', 'cases/99-fixture.yml', VALID],
  ['a path that leaves cases/', 'cases/../99-fixture.yaml', VALID],
  ['a path with uppercase letters', 'cases/99-Fixture.yaml', VALID],
  ['YAML that does not parse', 'cases/99-fixture.yaml', 'cases: [\n'],
  ['a duplicate key', 'cases/99-fixture.yaml', `${oneCase('- app.reload: {}')}cases: []\n`],
  ['an unresolved YAML tag', 'cases/99-fixture.yaml', oneCase('- javascript: !secret document.title')],
  ['two YAML documents', 'cases/99-fixture.yaml', `${oneCase('- app.reload: {}')}---\n${oneCase('- app.reload: {}')}`],
  ['a beforeEach section', 'cases/99-fixture.yaml', `beforeEach:\n  - app.reload: {}\n${oneCase('- app.reload: {}')}`],
  ['two cases', 'cases/99-fixture.yaml', `${oneCase('- app.reload: {}')}  - name: Second\n    steps:\n      - app.reload: {}\n`],
  ['no case', 'cases/99-fixture.yaml', 'cases: []\n'],
  ['a case without steps', 'cases/99-fixture.yaml', 'cases:\n  - name: Fixture\n    steps: []\n'],
  ['a case without a name', 'cases/99-fixture.yaml', 'cases:\n  - steps:\n      - app.reload: {}\n'],
  ['a skipped case', 'cases/99-fixture.yaml', 'cases:\n  - name: Fixture\n    skip: true\n    steps:\n      - app.reload: {}\n'],
  ['a branches step', 'cases/99-fixture.yaml', oneCase('- branches: [{ steps: [] }]')],
  ['branches inside a step input', 'cases/99-fixture.yaml', oneCase('- app.browser: { action: route, path: /settings/accounts, branches: [] }')],
  ['an AI visual assert', 'cases/99-fixture.yaml', oneCase('- assert: the Accounts page is open')],
  ['an AI action', 'cases/99-fixture.yaml', oneCase('- act: click Save')],
  ['an unknown Node', 'cases/99-fixture.yaml', oneCase('- app.unknown: {}')],
  ['a step with two Nodes', 'cases/99-fixture.yaml', 'cases:\n  - name: Fixture\n    steps:\n      - app.reload: {}\n        javascript: "1"\n'],
  ['a key the Node does not take', 'cases/99-fixture.yaml', oneCase('- app.reload: { extra: 1 }')],
  ['a gotoUrl option the runner does not apply', 'cases/99-fixture.yaml', oneCase('- gotoUrl: { url: /, timeout: 1000 }')],
  ['a recordToReport screenshot', 'cases/99-fixture.yaml', oneCase('- recordToReport: { title: t, options: { content: c, screenshots: [] } }')],
  ['an input that fails the Node schema', 'cases/99-fixture.yaml', oneCase('- app.browser: { action: route, path: /nowhere }')],
  ['a step without input', 'cases/99-fixture.yaml', oneCase('- app.reload:')],
  ['a scalar on a Node that takes an object', 'cases/99-fixture.yaml', oneCase('- app.reload: now')],
  ['continue-on-error', 'cases/99-fixture.yaml', oneCase('- app.reload: { $: { continue-on-error: true } }')],
  ['a $ without timeout', 'cases/99-fixture.yaml', oneCase('- app.reload: { $: {} }')],
  ['another variable', 'cases/99-fixture.yaml', oneCase('- javascript: "\'${HOME}\'"')],
  ['an unterminated variable', 'cases/99-fixture.yaml', oneCase('- javascript: "\'${qaId\'"')],
  ['a variable in the case name', 'cases/99-fixture.yaml', 'cases:\n  - name: "Fixture ${user}"\n    steps:\n      - app.reload: {}\n'],
]) {
  test(`refuses ${label}`, () => {
    assert.equal(playwrightPlan(path, source), undefined);
  });
}

test('the catalog marks a root file outside CASE_PATH as an error, never as visual; subdirectories keep their rules', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'cases', 'e2e'), { recursive: true });
  const bad = ['cases/Smoke_login.yml', 'cases/99-fixture.yml', 'cases/99-Fixture.yaml'];
  for (const path of [...bad, 'cases/99-fixture.yaml', 'cases/e2e/Smoke_login.yml']) writeFileSync(join(dir, path), VALID);
  const entries = new Map(catalog(dir).map((entry) => [entry.path, entry]));
  for (const path of bad) {
    assert.equal(CASE_PATH.test(path), false, path);
    assert.match(entries.get(path)?.error ?? '', /cases\/<slug>\.yaml, cu slug din litere mici, cifre și cratime/, path);
    assert.equal(entries.get(path)?.playwright, undefined, path);
  }
  assert.equal(entries.get('cases/99-fixture.yaml')?.playwright, true);
  assert.doesNotMatch(entries.get('cases/e2e/Smoke_login.yml')?.error ?? '', /<slug>/);
  assert.equal(entries.get('cases/e2e/Smoke_login.yml')?.playwright, undefined);
});

test('the spec runs from the repository root through the runtime, with the path and hash as JSON', () => {
  assert.equal(playwrightSpec('cases/99-fixture.yaml', HASH), [
    "import { test } from \"playwright/test\";",
    "import { runPlaywright } from \"./console/playwright-runtime.ts\";",
    'test("cases/99-fixture.yaml", async () => {',
    '  test.setTimeout(900000);',
    `  await runPlaywright("cases/99-fixture.yaml", "${HASH}");`,
    '});',
    '',
  ].join('\n'));
});

test('a local spec imports both modules through absolute file URLs', () => {
  const spec = playwrightSpec('cases/99-fixture.yaml', HASH, true);
  const [testUrl, runtimeUrl] = [...spec.matchAll(/^import .* from (".*");$/gm)].map((match) => JSON.parse(match[1]!) as string);
  assert.ok(existsSync(fileURLToPath(testUrl!)), testUrl);
  assert.equal(runtimeUrl, new URL('./playwright-runtime.ts', import.meta.url).href);
  assert.match(spec, /await runPlaywright\("cases\/99-fixture\.yaml", "a{64}"\);/);
});

test('both specs are valid ES modules', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'playwright-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const local of [false, true]) {
    const file = join(dir, `${local}.spec.mjs`);
    writeFileSync(file, playwrightSpec('cases/99-fixture.yaml', HASH, local));
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
});

for (const [label, path, hash] of [
  ['a subdirectory path', 'cases/e2e/99-fixture.yaml', HASH],
  ['a path with a quote', 'cases/99-fixture".yaml', HASH],
  ['a short hash', 'cases/99-fixture.yaml', 'a'.repeat(63)],
  ['an uppercase hash', 'cases/99-fixture.yaml', 'A'.repeat(64)],
]) {
  test(`the spec refuses ${label}`, () => {
    assert.throws(() => playwrightSpec(path, hash));
  });
}
