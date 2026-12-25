// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit bb5bbe6. The vectors are the
// reference and never follow the new code. To repeat it, extract that commit, link node_modules, copy the installed binary,
// put `export` before `const CASE_PATH` in console/result.ts, then:
//   MSQA_OFFLINE=1 pnpm exec tsx rattle/rules/03-catalog/tests/generate.ts <extracted dir> > vectors.jsonl
import { join } from 'node:path';
import { rules, SOURCE_FILES, type Api } from './replay.ts';

const old = process.argv[2];
const from = (file: string) => import(join(old, file));
const [plans, tags, results, installs, ...others] = await Promise.all(['console/playwright-plan.ts', 'console/run-tags.ts', 'console/result.ts', 'scripts/install.ts',
  'console/automation-api.ts', 'console/catalog.ts', 'console/categories.ts', 'console/http.ts', 'console/invitations.ts', 'console/record-create.ts', 'console/site.ts', 'console/store.ts'].map(from));
const RULES = rules({
  ...Object.assign({}, ...others), ...plans, ...tags, ...installs, installIo: installs.io,
  isRootCase: (path) => plans.CASE_PATH.test(path), isCasePath: (path) => results.CASE_PATH.test(path), isArea: (text) => tags.AREA.test(text),
} as Api);

// A fixed seed: the same commit gives the same file.
let seed = 20261225;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
const chance = (p: number) => random() < p;
const some = <T>(items: readonly T[], p = 0.5) => items.filter(() => chance(p));
const mixed = <T>(items: readonly T[]) => items.map((item) => [random(), item] as const).sort(([a], [b]) => a - b).map(([, item]) => item);
async function write<K extends keyof typeof RULES>(rule: K, ...input: Parameters<(typeof RULES)[K]>) {
  // The rule sees what the test will read back: null stands for undefined in the arguments, but not inside them.
  const read = JSON.parse(JSON.stringify(input)) as unknown[];
  const expected = await (RULES[rule] as (...args: any[]) => unknown)(...read.map((it) => it ?? undefined));
  console.log(JSON.stringify({ rule, input, expected: expected ?? null }));
}

// ---- Paths and names
const NAMES = ['a', 'a-b', '-a', '0', '9z', 'A', 'a_b', 'a.b', 'ș', '', ' a', 'a ', 'a'.repeat(100), 'a'.repeat(101), '0' + '-'.repeat(99), 'a/b', '.a', '..', 'a..b', 'a\n', '`', '{', '/', ':', 'aZ', 'a@'];
const FOLDERS = ['cases/', 'cases/eval/', 'cases/e2e/', 'cases/local/', 'cases/x/y/', 'cases/x//', 'cases/./', 'cases/_x/', 'cases/-/', 'cases/ș/', 'case/', '/cases/', 'Cases/', ''];
for (const folder of FOLDERS) for (const name of folder === 'cases/' ? NAMES : some(NAMES, 0.4)) await write('path', folder + name + pick(['.yaml', '.yaml', '.yml']));
for (const name of NAMES) await write('path', `cases/${name}.yaml`);
for (const end of ['.yaml', '.yml', '.YAML', '.yaml\n', '.yaml ', 'yaml', '.yam', '.yaaml', '.ts', '', '.yaml.yaml', '.yaml/']) for (const name of ['a', '']) await write('path', `cases/${name}${end}`);
for (const path of ['', 'cases', 'cases/', 'cases/eval', 'cases/eval/', 'cases/eval/x', 'cases/evals/x', 'cases/EVAL/x', 'xcases/eval/a.yaml', 'cases/e2e/', 'cases/a/../b.yaml', 'cases/a/.b.yaml', 'cases/a.b/c.yaml', '\ufeffcases/a.yaml']) await write('path', path);
const LOCALS = ['shared', 'auto', 'multiple', 'cold', 'refused', 'client', 'admin', 'reader'];
for (const name of [...LOCALS, 'unknown', '', 'Admin', 'admins', 'shared ']) for (const start of ['cases/local/', 'cases/local/invitation-', 'cases/']) for (const end of ['.ts', '.yaml']) await write('path', start + name + end);
const PARTS = ['a', 'crm', 'a-b', '-', '', 'A', 'a1', 'ș', 'a b', '.', 'creare', '\n', 'x_y'];
for (const pack of PARTS) for (const cube of some(PARTS, 0.6)) await write('path', `${pack}/${cube}/${pick(PARTS)}`);
for (const area of ['a/b', 'a/b/c', 'a/b/c/d', 'a/b/', '/b/c', 'a//c', 'a/b/C ș!', 'a/b/c\n', 'a', '///']) await write('path', area);

// ---- The catalog of a folder
const STEP = '      - app.reload: {}\n';
const CASE = `cases:\n  - name: Fixture\n    tags: [demo, live, demo]\n    steps:\n${STEP}`;
const visit = (url: string) => `cases:\n  - name: Visit\n    steps:\n      - gotoUrl: ${JSON.stringify(url)}\n`;
await write('catalog', {});
await write('catalog', Object.fromEntries(['a.yaml', 'A.yaml', 'a.yml', '_x.yaml', 'a_b.yaml', 'ș.yaml', '0-9.yaml', '-a.yaml', 'e2e/A.yml', 'eval/b.yaml', 'x/y/Z_.yaml', `${'a'.repeat(100)}.yaml`, `${'a'.repeat(101)}.yaml`].map((name) => ['cases/' + name, CASE])));
await write('catalog', Object.fromEntries(['${baseUrl}/x', '${HOME}/x', '$${qaId}{', '/a${', '/a$', '/{a}', '$ {a}', '${qaId}'].map((url, at) => [`cases/${at}.yaml`, visit(url)])));
await write('catalog', Object.fromEntries(['${baseUrl}/x', '$${qaId}{'].map((url, at) => [`cases/e2e/${at}.yaml`, visit(url)])));
await write('catalog', { 'cases/visual.yaml': 'cases:\n  - name: V\n    steps:\n      - aiAssert: page\n', 'cases/bad.yaml': 'cases: [', 'cases/unknown.yaml': 'cases:\n  - name: V\n    steps:\n      - nope.nope: {}\n', 'cases/two.yaml': `${CASE}  - name: Second\n    steps:\n${STEP}`, 'cases/eval/bad.yaml': 'cases: [' });

// ---- Local scenarios
await write('invitations', []);
for (const file of SOURCE_FILES) await write('invitations', [file]);
await write('invitations', SOURCE_FILES);

// ---- The addresses of the site
const SITE = { testUrl: 'https://app.example', consoleHost: 'console.example', reportHost: 'report.example', lanIp: '192.0.2.1', litellm: 'http://127.0.0.1:4000', image: 'example/image:1' };
const SITES: Record<string, unknown[]> = {
  testUrl: ['https://app.example', 'https://app.example:8443', 'https://app.example:443', 'https://app.example:080', 'https://app.example/', 'http://app.example', 'https://App.example', 'https://app.example/x', 'https://app.example:', 'https://', 'https://-', 'https://.',
    'https://a..b', 'https://127.0.0.1', 'https://127.1', 'https://1', 'https://user@app.example', 'https://app.example?x', 'https://app_x.example', 'https://șir.example', 'https://app.example:99999', ' https://app.example', 'https://app.example\n', '', 'https:///', 7, null],
  consoleHost: ['console.example', 'report.example', 'localhost', '127.0.0.1', '-', '.', '', 'Console.example', 'a b', 'a:1', 'a/b', 'a\n', 'ș', 'a_b', null],
  reportHost: ['console.example', 'x', '', 'X', 'x:1'],
  lanIp: ['192.0.2.1', '0.0.0.0', '255.255.255.255', '256.1.1.1', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1.2.3.04', '1.2.3.', '.1.2.3', '1..2.3', '1.2.3.4 ', ' 1.2.3.4', '1.2.3.4\n', '::1', '', '1.2.3.a', '999.1.1.1', '1.2.3.1000', '00.0.0.0', '1.2.3.00', '199.249.250.99', '10.100.200.249',
    '1.2.3.260', '1.2.3.300', '-1.2.3.4', '+1.2.3.4', '1,2,3,4', '1.2.3.4/24', '1.2.3.0x1'],
  litellm: ['http://a', 'https://a:1/v1', 'ftp://a', 'ws://a', 'http://u@a', 'http://u:p@a', 'http://:p@a', 'http://a?x', 'http://a?', 'http://a#x', 'http://a#', 'http://a/?x=1#y', 'HTTP://A', 'a', '', 'http:a', 'file:///x', 'httpss://a', 'http://@a', 'http://:@a'],
  image: ['a', 'A', 'example/image:1', 'example/image@sha256:1', '-a', '.a', '_a', '9', 'a b', '', 'a:b/c_d-e.f', 'a\n', 'ș', 'aș', 'a'.repeat(300), 'K', '\u212a', 'a\u017f', 'Z9', '[', '`a', 'a{'],
};
await write('site', SITE);
await write('site', {});
for (const [name, values] of Object.entries(SITES)) for (const value of values) await write('site', { ...SITE, [name]: value });
for (let i = 0; i < 40; i++) await write('site', Object.fromEntries(Object.entries(SITES).map(([name, values]) => [name, chance(0.8) ? SITE[name as keyof typeof SITE] : pick(values.filter((it) => typeof it === 'string'))])));

// ---- Releases: the commit of a run or of the checkout then, the name git gives it, and how the page shows it
const COMMITS = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(7)];
const REFLOG = [[COMMITS[0], 1781600000], [COMMITS[1], 1781500000], [COMMITS[2], 1781500000], [COMMITS[0], 1781400000]].map(([commit, at]) => `${commit} HEAD@{${at}}`);
const at = (seconds: number) => new Date(seconds * 1000).toISOString();
const TIMES = [1781600000, 1781600000.5, 1781599999.999, 1781500000, 1781499999, 1781400000, 1781399999.999, 0, -5, 4102444800].map(at);
const evaluation = (startedAt: string | undefined, over = {}) => ({ casePath: 'cases/eval/a.yaml', startedAt, ...over });
const DESCRIBED = { [COMMITS[0]]: 'v0.1.0-0-gaaaaaaa\n', [COMMITS[1]]: 'v0.1.0-12-gbbbbbbb\n' };
for (const reflog of [REFLOG, [...REFLOG].reverse(), [], ['nonsense', REFLOG[1]], [REFLOG[0] + ' ', ' ' + REFLOG[1], REFLOG[2].toUpperCase(), REFLOG[3]], [`${COMMITS[0]} HEAD@{now}`, ' HEAD@{1}', `${COMMITS[1]} HEAD@{0}`]]) {
  await write('release', reflog.join('\n') + '\n', DESCRIBED, [...TIMES.map((time) => evaluation(time)), evaluation('soon'), evaluation(''), evaluation(undefined), evaluation(TIMES[0], { commit: 'f'.repeat(8) }), { startedAt: TIMES[0] }]);
}
await write('release', '', DESCRIBED, ['a'.repeat(40), 'b'.repeat(40), 'f'.repeat(40), 'f'.repeat(41), 'f'.repeat(7), 'f'.repeat(6), 'F'.repeat(40), 'g'.repeat(40), '0123456789abcdef', '--output=x', '', 'abcdef1\n', ' abcdef1', 'v1.0.0', 'ăbcdef12'].map((commit) => ({ commit })));
const LABELS = ['v0.34.0-52-g7c723e59', 'v0.35.0-0-g658d5f34', 'v1-00-gabc', 'v1-1-g', 'v1--gabc', 'v1-1-gABC', 'v1-1-habc', 'v1-1-gabcg', '-1-gabc', '--1-gabc', 'v1-1-gabc\n', 'a-b-c-3-gff', 'v1-1-gabc-2-gdef', 'a\nb-1-gabc', 'a\u2028b-1-gabc', 'a\u2029-1-gabc', 'a\r-1-gabc', '\u2027-1-gabc',
  '\u202a-1-ga', 'ș-1-g0', 'v1-x-gabc', 'v1-1x-gabc', 'v1 1-gabc', '7c723e5912', '', 'g', '-', '-g', '-g1', 'x-g1', '0-0-g0', '<b>-1-gabc', 'a-0-g1', 'a-٣-g1', 'a\u0085-1-gabc'];
for (const release of [undefined, ...LABELS]) for (const area of [undefined, 'crm/contacts/creare']) await write('runTags', pick(['passed', 'failed', 'queued', 'running', 'odd']), release, area);
for (const status of ['queued', 'running', 'passed', 'failed', 'error', 'interrupted', '']) for (const release of [undefined, 'x', 'v1-2-gabc']) await write('runTags', status, release, pick([undefined, 'a/b/c', 'a/b/<c>', '']));

// ---- The stable install
const OPTIONS = ['--ref', '--prefix', '--force', 'main', '/opt/x', '-x', '', '--ref=x', '--Ref', '-ref'];
for (const args of [[], ['--ref', 'main', '--prefix', '/opt/x'], ['--ref'], ['--prefix'], ['--ref', ''], ['--ref', 'a', '--ref', 'b'], ['--ref', '--prefix'], ['--prefix', '/a', '--prefix', '/b'], ['--ref', 'a', '--prefix'], ['--ref', 'a', ''], ['--force', 'x'], ['main'], ['--ref', '-x']]) await write('options', args);
for (let i = 0; i < 60; i++) await write('options', Array.from({ length: pick([1, 2, 2, 3, 4, 4, 6]) }, (_, n) => pick(n % 2 ? OPTIONS : OPTIONS.slice(0, chance(0.9) ? 2 : 10))));
const SHA = '0123456789abcdef0123456789abcdef01234567\n';
for (const version of ['1.2.3', '0.0.0', '10.20.30', '1.2', '1.2.3.4', '1.2.3-rc.1', '1.2.3-', '1.2.3-a_b', '1.2.3-a-b', '1.2.3-Z9.z', 'v1.2.3', '1.2.3 ', '1.2.3\n', '', '1..3', '.2.3', '1.2.', '../x', '1.2.3-../x', '1.2.3-ș', '1.2.3-:', '1.2.3-@', '01.002.3', 'a.b.c', '1.2.3-.', '٣.1.1', 7, null, ['1.2.3']]) await write('install', 'v1\n', SHA, version, undefined);
for (const [tag, ref] of [['v2\nv1\n', undefined], ['', undefined], ['\n', undefined], ['v1\n', '-x'], ['v1\n', '--output=x'], ['v1\n', '-'], ['v1\n', 'main'], ['v1\n', 'a-b'], ['-v\n', undefined], ['', 'main']] as const) await write('install', tag, SHA, '1.2.3', ref);

// ---- Places: the demo pack's zones, groups and rules
const TAGS = ['demo', 'settings', 'threads', 'messages', 'team', 'sidebar', 'pilot', 'visual', 'relations', 'live', 'Demo', 'zona', 'grup'];
const ZONES = ['Demo', 'Aplicație', 'Motor', 'Fluxuri', 'Chat', 'Negrupate', 'Arhivă', 'Nouă', 'constructor', 'chat'];
const GROUPS = ['chat', 'crm', 'erp', 'invoicing', 'payroll', 'roles', 'sales', 'Liste', 'Roluri', 'toString', '__proto__', 'X'];
const spaced = (text: string) => pick([text, text, text, ` ${text}`, `${text}\t`, `\u00a0${text}\u2003`, `\ufeff${text}\n`, `${text} b`, `${text}\u200b`]);
const PATHS = ['cases/a.yaml', 'cases/e2e/a.yaml', 'cases/eval/a.yaml', 'cases/x/a.yaml', 'cases/e2e', 'cases/eval/', 'cases/local/admin.ts', ''];
for (const path of PATHS) for (const tags of [[], ['zona:Z', 'grup:crm'], ['grup:crm'], ['zona:Fluxuri', 'grup:crm'], ['pilot', 'visual'], ['settings', 'sidebar']]) await write('placement', { path, tags });
for (const tag of ['zona:', 'zona: ', 'zona:\u00a0', 'zona:\u3000a\u3000', 'zona: a b ', 'Zona:x', ' zona:x', 'zona:\u0085', 'zona:\u180e', 'zona:zona:x', 'zona:\u2028ș\u2029']) for (const next of [[], ['zona:Two'], ['pilot']]) await write('placement', { path: PATHS[0], tags: [tag, ...next] });
for (const group of GROUPS) for (const zone of ['Fluxuri', 'Motor', 'constructor', '']) await write('placement', { path: pick(PATHS), tags: [`zona:${zone}`, `grup:${group}`] });
for (const placement of [{ zone: 'Nouă', group: 'crm' }, { zone: 'Fluxuri', group: '' }, { zone: '', group: 'G' }, { zone: ' ', group: ' ' }, { zone: 'Arhivă', group: 'crm' }]) for (const path of PATHS.slice(0, 3)) await write('placement', { path, tags: ['zona:Fluxuri', 'grup:crm'], placement });
for (let i = 0; i < 260; i++) {
  const tags = mixed([...some(TAGS, 0.2), ...(chance(0.4) ? [`zona:${spaced(pick(ZONES))}`] : []), ...(chance(0.4) ? [`grup:${spaced(pick(GROUPS))}`] : []), ...(chance(0.1) ? [pick(['zona:', 'grup:', 'zona:Motor', 'grup:crm'])] : [])]);
  await write('placement', { path: chance(0.7) ? PATHS[0] : pick(PATHS), tags, ...(chance(0.1) && { placement: { zone: pick([...ZONES, '']), group: pick(GROUPS) } }) });
}
for (const a of ZONES) for (const b of ZONES) await write('zoneOrder', a, b);
const LISTED = ['Liste', 'Formulare', 'Relații și ștergere', 'Roluri', 'Home', 'Setări', 'X', 'A', ''];
for (const zone of ZONES) for (let i = 0; i < 14; i++) await write('groupOrder', zone, pick(LISTED), pick(LISTED));
for (let i = 0; i < 40; i++) await write('groupOrder', 'Motor', pick(LISTED), pick(LISTED));
for (let i = 0; i < 30; i++) await write('zones', mixed(some([...ZONES, 'Altă', 'B'], 0.8)));
for (let i = 0; i < 40; i++) await write('groups', pick(ZONES), mixed(some([...LISTED, 'B', 'Lucru', 'Stocuri'], 0.8)));

// ---- Playwright plans, as JSON, which is YAML too
const ROOT = 'cases/99-fixture.yaml';
const reload = { 'app.reload': {} };
const one = (steps: unknown = [reload], over: object = {}) => ({ cases: [{ name: 'Fixture', steps, ...over }] });
const plan = (value: unknown, path = ROOT) => write('plan', path, typeof value === 'string' ? value : JSON.stringify(value));
for (const path of [ROOT, 'cases/e2e/a.yaml', 'cases/A.yaml', 'cases/a.yml', 'a.yaml', '']) await plan(one(), path);
for (const text of ['', 'cases: [', '[]', 'x', '7', 'null', '~', 'cases: []\ncases: []', 'a: &a [*a]', '---\ncases: []\n---\n', 'cases: !x []', '? [a]\n: b']) await plan(text);
for (const over of [{}, { extra: 1 }, { beforeAll: [] }, { beforeAll: [reload] }, { afterAll: [reload, reload] }, { beforeAll: null }, { afterAll: null }, { beforeAll: {} }, { afterAll: 'x' }, { beforeEach: [] }, { beforeAll: [{}] }, { afterAll: ['x'] }, { cases: null }, { cases: {} }, { cases: [] },
  { cases: [null] }, { cases: ['x'] }, { cases: [[]] }, { cases: [{}] }, { cases: [...one().cases, ...one().cases] }, { Cases: [] }]) await plan({ ...one(), ...over });
for (const over of [{ name: '' }, { name: ' \u00a0' }, { name: 7 }, { name: null }, { name: ' x ' }, { tags: [] }, { tags: ['a', 'b'] }, { tags: ['a', 7] }, { tags: [null] }, { tags: null }, { tags: 'a' }, { tags: {} }, { skip: true }, { steps: null }, { steps: {} }, { steps: 'x' }, { steps: [] }, { timeout: 1 }]) await plan(one([reload], over));
const DOLLARS = [{ timeout: 1 }, { timeout: 300000 }, { timeout: 0 }, { timeout: -0 }, { timeout: -1 }, { timeout: 1.5 }, { timeout: 0.5 }, { timeout: 1e300 }, { timeout: -1e300 }, { timeout: '5' }, { timeout: null }, { timeout: true }, { timeout: [1] }, {}, { timeout: 1, retry: 1 }, { 'continue-on-error': true }, null, [], 'x', 7];
for (const $ of DOLLARS) for (const [node, input] of [['app.reload', {}], ['gotoUrl', { url: '/' }], ['javascript', { script: '1' }]] as const) await plan(one([{ [node]: { ...input, $ } }]));
for (const text of ['{timeout: .inf}', '{timeout: .nan}', '{timeout: 0x10}', '{timeout: 9007199254740993}', '{timeout: -.inf}']) await plan(`cases:\n  - name: F\n    steps:\n      - app.reload: { $: ${text} }\n`);
const STEPS = [reload, {}, null, 'x', 7, [], [reload], { ...reload, javascript: '1' }, { javascript: 'x' }, { javascript: '' }, { javascript: 7 }, { javascript: null }, { javascript: { script: 'x' } }, { javascript: { script: 7 } }, { javascript: ['x'] }, { gotoUrl: '/' }, { gotoUrl: '' }, { gotoUrl: null },
  { gotoUrl: { url: '/', waitUntil: 'load' } }, { gotoUrl: { url: '/', waitUntil: 'odd' } }, { gotoUrl: { url: '/', timeout: 1 } }, { 'app.reload': null }, { 'app.reload': 'now' }, { 'app.reload': [] }, { 'app.reload': { extra: 1 } }, { 'app.unknown': {} }, { 'app.unknown': 'x' }, { $: {} }, { $: { timeout: 1 } },
  { recordToReport: { title: 't' } }, { recordToReport: { title: '' } }, { recordToReport: 'x' }, { recordToReport: { title: 't', options: { content: 'c' } } }, { recordToReport: { title: 't', options: { content: 'c', screenshots: [] } } }, { aiAssert: 'x' }];
for (const step of STEPS) await plan(one([step]));
for (let i = 0; i < 60; i++) await plan({ ...one([reload, ...some(STEPS, 0.04), pick(chance(0.5) ? STEPS : [reload])]), ...(chance(0.3) && { beforeAll: some(STEPS.slice(7), 0.06) }), ...(chance(0.3) && { afterAll: [reload] }) });
const VARIABLES = ['${qaId}', '${baseUrl}', '${qaId}${baseUrl}', '${HOME}', '${', '$', '{', '$ {', '${qaId', '${qaid}', '${ qaId }', '$${qaId}{', '${qa${qaId}Id}', '${base${qaId}Url}', '${qa${baseUrl}Id}', '$${qaId}{baseUrl}', '${${qaId}baseUrl}', '$${baseUrl}{', '$${baseUrl}{qaId}', '${qaId}x${qaId}y${', '$$${qaId}', 'ș${qaId}ț',
  '${base${base${qaId}Url}Url}', '${qaId}}', '$\\{x}', '${baseUrl}/a?b=${qaId}', '${baseUr}', '${baseUrll}', '${qaIdd}'];
for (const text of VARIABLES) {
  await plan(one([{ javascript: text }]));
  await plan(one([reload], { name: 'n ' + text, tags: [text] }));
}
for (const value of [{ [VARIABLES[3]]: 1 }, { a: [{ b: '${x}' }] }, { a: [[['${qaId}']]] }, { a: { '${qaId}': '${baseUrl}' } }, [1, null, true, '${x}']]) { await plan(one([{ recordToReport: { title: 't', options: value } }])); await plan({ ...one(), extra: value }); await plan(one([{ 'app.browser': value }])); }
const HASHES = ['a'.repeat(64), '0123456789abcdef'.repeat(4), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', 'a'.repeat(64) + '\n'];
for (const path of [ROOT, 'cases/a.yaml', 'cases/e2e/a.yaml', 'cases/A.yaml', 'cases/a.yml', 'cases/a".yaml', '', 'cases/a.yaml\n']) for (const hash of HASHES) await write('spec', path, hash);

// ---- Recordings
const TITLES = ['New case', '', ' ', '\u00a0\ufeff', ' x ', 'x'.repeat(120), 'x'.repeat(121), 'ș'.repeat(120), 'ș'.repeat(121), '😀'.repeat(60), '😀'.repeat(60) + 'x', ' '.repeat(119) + 'x', ' '.repeat(120) + 'x', 'a\nb', 'a\tb', 'a\u0000', 'a\u001f', 'a\u007f', 'a\u0080', 'a\u009f', 'a\u00a0b', 'a\u00adb', 'a\u200bb', 'a\u2028b',
  'a${b', '${', 'a$b', 'a{b}', '$ {', 'a$', '\n', '~', 'ÿ', 'Â\u00a1', 'я', '\u0400', '${qaId}'];
for (const slug of NAMES) await write('recording', slug, 'New case', ['passed'], 'web: 1\n', undefined);
for (const title of TITLES) await write('recording', 'a', title, ['passed'], 'web: 1\n', undefined);
await write('recording', 'A', '', undefined, '', undefined);
for (const steps of [undefined, [], ['passed'], ['passed', 'passed'], ['passed', 'failed'], ['failed', 'passed'], ['Passed'], ['notRun'], ['']]) for (const yaml of ['web: 1\n', '', ' \n\u00a0', ' x']) for (const over of [undefined, 'interrupted'] as const) await write('recording', 'a', 'New case', steps, yaml, over);

// ---- Forms
type Fields = Record<string, string | string[]>;
const form = (action: string, fields: Fields, client?: string) => write('form', action, Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one): [string, string] => [name, one])), client);
const LABELLED = ['Zonă', '', ' ', ' Vânzări ', 'z'.repeat(64), 'z'.repeat(65), 'ș'.repeat(64), 'ș'.repeat(65), '😀'.repeat(64), '😀'.repeat(65), ` ${'z'.repeat(64)} `, 'a\u0000b', 'a\nb', '\na\n', 'a\u007f', 'a\u009f', 'a\u00a0b', 'a\u0085', '\u0085', 'a\u200b', 'a\u2028b'];
for (const text of LABELLED) {
  await form('group', { casePath: 'cases/a.yaml', zone: text });
  await form('group', { casePath: 'cases/a.yaml', zone: 'Z', group: text });
}
const TWEAKS: Fields[] = [{}, { reset: '1' }, { zone: [] }, { zone: ['A', 'B'] }];
for (const casePath of [[], ['cases/a.yaml'], ['cases/a.yaml', 'cases/a.yaml'], ['cases/eval/e.yaml'], ['cases/eval/e.yaml', 'cases/eval/f.yaml'], ['cases/eval/e.yaml', 'cases/a.yaml'], ['cases/gone.yaml'], ['cases/a.yaml', 'cases/gone.yaml'], [''], ['cases/broken.yaml', 'cases/b.yaml']]) {
  for (const over of TWEAKS) await form('group', { casePath, zone: 'Z', group: 'G', ...over });
}
const RESETS: Fields[] = [{ reset: '1' }, { reset: '' }, { reset: 'yes' }, { reset: '0' }, { reset: ['1', '1'] }, { reset: ['1', '0'] }, { reset: '1', zone: '' }, { reset: '1', group: ['a', 'b'] }, { group: ['a', 'b'] }, { group: ['a', 'a'], zone: '' }, { zone: '', group: 'z'.repeat(65) }, { extra: ['a', 'b'] }, { reset: ' 1' }];
for (const over of RESETS) await form('group', { casePath: 'cases/b.yaml', zone: 'Z', ...over });
const SAME = { casePath: 'cases/a.yaml', hash: 'a'.repeat(64), author: 'QA', body: 'text' };
for (const client of [undefined, 'stdio', '', 'Stdio', 'stdio2', 'web']) await form('correction', SAME, client);
for (const name of ['casePath', 'hash', 'author', 'body', 'extra']) for (const value of [[], ['a', 'a'], [''], [' ']]) await form('correction', { ...SAME, [name]: value });
for (const [name, most] of [['author', 100], ['body', 1200]] as const) for (const text of ['x'.repeat(most), 'x'.repeat(most + 1), 'ș'.repeat(most), 'ș'.repeat(most + 1), '😀'.repeat(most / 2), '😀'.repeat(most / 2) + 'x', ` ${'x'.repeat(most)} `, '\u00a0', '\u200b', ' a ', 'a\nb']) await form('correction', { ...SAME, [name]: text });
for (const casePath of ['cases/a.yaml', 'cases/eval/e.yaml', 'cases/short.yaml', 'cases/broken.yaml', 'cases/gone.yaml', 'cases/eval/gone.yaml', '']) for (const hash of ['a'.repeat(64), 'a', 'A'.repeat(64), '', 'b'.repeat(64)]) for (const over of [{}, { author: '' }]) await form('correction', { ...SAME, casePath, hash, ...over });
await form('correction', {});
await form('correction', { ...SAME, casePath: ['cases/a.yaml', 'cases/a.yaml'], author: '' }, 'stdio');
for (const casePath of [[], ['cases/a.yaml'], ['cases/b.yaml'], ['cases/eval/e.yaml'], ['cases/gone.yaml'], [''], ['cases/a.yaml', 'cases/a.yaml']]) for (const status of [[], ['useless'], ['active'], ['odd'], ['active', 'active'], ['']]) for (const runId of [[], ['ra'], ['re'], ['x'], [''], ['ra', 'ra']]) if (chance(0.6)) await form('triage', { casePath, status, runId });
for (const casePath of ['cases/a.yaml', 'cases/b.yaml', 'cases/eval/e.yaml']) for (const status of ['useless', 'active']) for (const runId of [[], ['ra'], ['re']]) await form('triage', { casePath, status, runId });
