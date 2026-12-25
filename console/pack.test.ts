// MSQA_PACK names the scenario pack. A console process started on a pack outside the checkout reads that pack's cases,
// areas and categories, and nothing of packs/demo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// PACK is read once per process, so each pack gets a process of its own.
function read(pack: string) {
  const script = `
    const { catalog } = await import('./console/catalog.ts');
    const { BROWSER_GROUPS, placement } = await import('./console/categories.ts');
    const { areas } = await import('./console/run-tags.ts');
    console.log(JSON.stringify({
      cases: catalog().map((entry) => [entry.path, entry.title, entry.error ?? '', placement(entry)]), areas: areas(), zones: BROWSER_GROUPS,
    }));`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MSQA_OFFLINE: '1', MSQA_PACK: pack },
  });
  return JSON.parse(out.trim().split('\n').at(-1) ?? '');
}

test('MSQA_PACK moves the catalogue, the areas and the categories to another directory', (t) => {
  const pack = mkdtempSync(join(tmpdir(), 'pack-'));
  t.after(() => rmSync(pack, { recursive: true, force: true }));
  mkdirSync(join(pack, 'cases'));
  // The demo pack's project and Nodes, with cases/ beside this file.
  writeFileSync(join(pack, 'package.json'), '{ "type": "module" }\n');
  const demo = JSON.stringify(join(ROOT, 'packs/demo/midscene.config.ts'));
  writeFileSync(join(pack, 'midscene.config.ts'), `export * from ${demo};\nexport { default } from ${demo};\n`);
  writeFileSync(join(pack, 'cases/only-here.yaml'), 'cases:\n  - name: Only here\n    tags: [other]\n    steps:\n      - javascript: "true"\n');

  const bare = { zone: 'Negrupate', group: '' };
  assert.deepEqual(read(pack), { cases: [['cases/only-here.yaml', 'Only here', '', bare]], areas: {}, zones: {} });

  writeFileSync(join(pack, 'areas.json'), JSON.stringify({ 'cases/only-here.yaml': 'demo/page/open' }));
  writeFileSync(join(pack, 'categories.json'), JSON.stringify({
    zones: { Demo: ['Pagini'] }, groupNames: {}, zoneGroupNames: {}, rules: [{ tags: ['other'], zone: 'Demo', group: 'Pagini' }],
  }));
  assert.deepEqual(read(pack), {
    cases: [['cases/only-here.yaml', 'Only here', '', { zone: 'Demo', group: 'Pagini' }]],
    areas: { 'cases/only-here.yaml': 'demo/page/open' },
    zones: { Demo: ['Pagini'] },
  });
});

// pack.ts is left out: it names the demo project for its type alone.
test('the engine imports no pack file by path: what it needs comes through loadPack', () => {
  for (const dir of ['console', 'nodes', 'scripts'])
    for (const name of readdirSync(join(ROOT, dir)))
      if (/\.(ts|mjs)$/.test(name) && !name.includes('.test.') && name !== 'pack.ts')
        assert.doesNotMatch(readFileSync(join(ROOT, dir, name), 'utf8'), /(?:from|import\()\s*['"`][^'"`\n]*packs\//, `${dir}/${name}`);
});
