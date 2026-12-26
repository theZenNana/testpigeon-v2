// Writes vectors.jsonl. The rules of this domain replace no older TypeScript, so the answers come from a second reading of the
// requirement, below: regular expressions and JavaScript strings, with nothing taken from the Rattle code or its specification.
// The vectors are the reference and never follow the code. To repeat them:
//   node rattle/rules/11-local/tests/generate.ts > vectors.jsonl
type Case = { slug: string; timeout_ms: number | null; tags: string[] };
type Run = { is_aborted: boolean; is_timed_out: boolean; is_clean: boolean; has_error: boolean; step_count: number; any_step_failed: boolean };

const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const RESERVED = ['Arhivă', 'Chat', 'Negrupate'];
const value = (tag: string, start: string) => tag.slice(start.length).replace(/^[ \t]+|[ \t]+$/g, '');

function tagFlaw(tag: string, before: string[]): string | undefined {
  if (Buffer.byteLength(tag) > 64 || /^[\t-\r ]*$/.test(tag)) return 'BadTag';
  if (tag.startsWith('grup:') && value(tag, 'grup:') === '') return 'BadTag';
  if (!tag.startsWith('zona:')) return undefined;
  if (value(tag, 'zona:') === '') return 'BadTag';
  if (before.some((it) => it.startsWith('zona:'))) return 'DuplicateZone';
  return RESERVED.includes(value(tag, 'zona:')) ? 'ReservedZone' : undefined;
}

function check({ slug, timeout_ms, tags }: Case) {
  const rejected = (why: string) => ({ tag: 'Rejected', value: why });
  if (!SLUG.test(slug)) return rejected('BadSlug');
  const ms = timeout_ms ?? 120_000;
  if (ms < 1_000 || ms > 300_000) return rejected('BadTimeout');
  const flaw = tags.map((tag, at) => tagFlaw(tag, tags.slice(0, at))).find((it) => it !== undefined);
  if (flaw) return rejected(flaw);
  const hasZone = tags.some((it) => it.startsWith('zona:'));
  return { tag: 'Accepted', value: { timeout_ms: ms, tags: hasZone ? tags : ['zona:Local', ...tags] } };
}

function verdict(it: Run): string {
  if (it.is_aborted) return 'Interrupted';
  if (it.is_timed_out || !it.is_clean) return 'Error';
  return it.has_error || it.step_count === 0 || it.any_step_failed ? 'Failed' : 'Passed';
}

const seen = new Set<string>();
function write(rule: string, input: unknown, expected: unknown): void {
  const question = JSON.stringify([rule, input]);
  if (!seen.has(question)) console.log(JSON.stringify({ rule, input, expected }));
  seen.add(question);
}
function local(more: Partial<Case>): void {
  const it = { slug: 'smoke', timeout_ms: null, tags: [], ...more };
  write('validate_local_case', it, check(it));
}

// The neighbours of a-z, 0-9 and `-` in ASCII, the lengths around 100, and characters of more than one byte.
const SLUGS = [
  'a', '0', 'z9', 'smoke', 'sign-in-2', 'a-', 'a--b', 'x'.repeat(99), 'x'.repeat(100), 'x'.repeat(101), '', '-', '-a', 'A', 'aB', 'a_b',
  'a.b', 'a/b', '..', ' a', 'a ', 'a\n', 'a\0', 'a\x60', 'a{', 'a:', 'a,', '\x60', '{', 'ă', 'é'.repeat(50), '-' + 'x'.repeat(99),
];
for (const slug of SLUGS) local({ slug });

for (const timeout_ms of [null, 0, 1, 999, 1_000, 1_001, 119_999, 120_000, 120_001, 299_999, 300_000, 300_001, 4_294_967_295]) local({ timeout_ms });

const VALUES = [
  '', ' ', '\t', ' \t ', '\n', '\u00a0', 'Local', ' Local ', '\tLocal\t', 'a b', ' a b ', 'Arhivă', ' Arhivă\t', 'Arhiva', 'arhivă', 'Arhiv',
  'Arhivă2', 'Chat', '\tChat ', 'chat', 'Chat!', 'Cha', 'Chat\n', 'Negrupate', ' Negrupate', 'negrupate', 'Negrupat', ':', 'zona:Chat',
  'x'.repeat(58), 'x'.repeat(59), 'x'.repeat(60), ' ' + 'x'.repeat(58), ' ' + 'x'.repeat(59),
];
for (const start of ['zona:', 'grup:']) for (const it of VALUES) local({ tags: [start + it] });

const TAGS = [
  '', ' ', '\t', '\n', '\v', '\f', '\r', ' \t\r\n', '\x08', '\x0e', '\x1f', '!', ' a', 'a ', 'smoke', 'x'.repeat(63), 'x'.repeat(64),
  'x'.repeat(65), 'ă'.repeat(32), 'ă'.repeat(32) + 'x', ' '.repeat(64), ' '.repeat(65), '\u00a0', 'zona', 'grup', 'zon:a', 'Zona:',
  'Zona:Chat', ' zona:Chat', 'Grup:', ' grup:', 'zona :', 'zone:', 'group:', 'Chat', 'Arhivă',
];
for (const tag of TAGS) local({ tags: [tag] });

// Several tags: they keep their order, one of them may name a zone, and the first flaw is the answer.
const LISTS = [
  ['a', 'b'], ['b', 'a'], ['a', 'a'], ['zona:X', 'a'], ['a', 'zona:X'], ['a', 'zona:X', 'grup:G', 'b'], ['grup:G', 'grup:H'],
  ['grup:G', 'grup:G'], ['zona:Local', 'a'], ['zona:X', 'zona:Y'], ['zona:X', 'zona:X'], ['zona:X', 'a', 'zona:Y'], ['zona:X', 'zona:Chat'],
  ['zona:Chat', 'zona:X'], ['zona:Chat', 'zona:Chat'], ['zona:X', 'zona:'], ['zona:', 'zona:X'], ['zona:', 'zona:'],
  ['zona:X', 'zona:Y', 'zona:Z'], ['zona:X', 'zona:Y', ''], ['zona:X', '', 'zona:Y'], ['', 'zona:Chat'], ['zona:Chat', ''], ['a', ''],
  ['', 'a'], ['a', 'x'.repeat(65), 'zona:Chat'], ['grup:', 'zona:Chat'], ['zona:Chat', 'grup:'], ['grup:Chat', 'zona:X'],
];
for (const tags of LISTS) local({ tags });
local({ tags: Array.from({ length: 200 }, (_, at) => 't' + at) });
// The most tags that the schema takes: the added zone makes one more, and the reply still fits.
local({ tags: Array.from({ length: 4096 }, () => 'a') });

// The name comes before the limit, and the limit before the tags.
for (const slug of ['a', '-']) for (const timeout_ms of [5_000, 5]) for (const tags of [['zona:X'], ['']]) local({ slug, timeout_ms, tags });

const PATHS = [
  '', 'cases', 'cases/', 'cases/local', 'cases/local/', 'cases/local/a', 'cases/local/a.', 'cases/local/a.t', 'cases/local/a.tsx',
  'cases/local/a.TS', 'cases/local/a.js', 'cases/local/a.yaml', 'cases/local/a.ts ', 'cases/local/a.ts\n', 'cases/local/a.ts.ts',
  'cases/local/a.d.ts', 'cases/local/a..ts', 'cases/local/ts', 'cases/local/b/a.ts', 'cases/local//a.ts', 'cases/local/../a.ts',
  'cases/local/./a.ts', '/cases/local/a.ts', './cases/local/a.ts', 'cases/a.ts', 'cases/Local/a.ts', 'cases/locala/a.ts', 'case/local/a.ts',
  'cases/e2e/a.ts', 'packs/demo/cases/local/a.ts', 'cases\\local\\a.ts', 'cases/local/a.ts/', 'cases/local/a.ts/b.ts',
];
for (const path of [...SLUGS.map((slug) => 'cases/local/' + slug + '.ts'), ...PATHS]) {
  write('is_local_case_path', path, /^cases\/local\/[a-z0-9][a-z0-9-]{0,99}\.ts$/.test(path));
}

const BOTH = [false, true];
for (const is_aborted of BOTH) for (const is_timed_out of BOTH) for (const is_clean of BOTH) for (const has_error of BOTH) {
  for (const any_step_failed of BOTH) for (const step_count of [0, 1, 2, 4_294_967_295]) {
    const it = { is_aborted, is_timed_out, is_clean, has_error, step_count, any_step_failed };
    write('local_case_verdict', it, verdict(it));
  }
}
