// What a reviewer would check by hand on a PR of a Rattle project, for one commit against its base, as Markdown or JSON.
// The first word of the verdict is `blocked` or `acceptable`. A check that cannot be done here is `unknown`, never `pass`:
// what is left for a person is listed under it.
//   review-pack.sh [--base=<ref>] [--head=<ref>] [--mode=auto|promise|impl] [--json]
//                  [--emit-review-log=<reviews.jsonl> --project=<name> --slice=<name> [--round=<n>] [--pr=<n>]]
// Without --base only the tree of --head is checked. It exits with 1 when blocked, and with 2 when it cannot judge.
// The judge of the lint and of the PR boundary is the one of this kit. The scripts of a project whose files unicorn.lock pins
// are the kit's; for others, checks 2, 7, 8 and 13 look for the forms that the gates went wrong in.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { boundaryOf, extract, gitDirHere, judge, type Mode, type Verdict } from './check-pr.ts';
import { withoutShellComments, withoutTsComments } from './lint/lexer.ts';
import { codeAround, encodersOf, projectOf, transportOf, walk } from './lint/repo.ts';
import { isTestFile } from './lint/rules.ts';
import { appendJsonl, kitVersion, review } from './review-log.ts';

type Status = 'pass' | 'fail' | 'unknown';
type Finding = { file: string | null; line: number | null; msg: string };
type Check = { id: number; title: string; cause: string; status: Status; findings: Finding[] };
export type Pack = {
  verdict: 'blocked' | 'acceptable';
  head_commit: string; base_commit: string; merge_base: string; mode: Mode; files: number;
  kit_version: string | null; kit_manifest_sha256: string; kit_manifest_source: string;
  checks: Check[]; notes: string[]; by_hand: string[];
};

// ---- The checks, by the numbers of the P0 findings that they come from. 0 is what the judge refuses besides them.

const CHECKS: [title: string, cause: string][] = [
  ['Other rules of the lint and of the PR boundary', 'pr-boundary'],
  ['Bazel reads only the controlled bazelrc', 'lint-bypass'],
  ['Only exit code 1 of grep means clean', 'lint-bypass'],
  ['Contracts, attributes and Guarantee.antt are read whole and stay', 'lint-bypass'],
  ['No question (rule, input) of the vectors is lost', 'pr-boundary'],
  ['The transport is protected and isolated', 'pr-boundary'],
  ['No link, submodule or nested bin/', 'lint-bypass'],
  ['The judge reads the whole --head commit', 'pr-boundary'],
  ['The gate wants a clean tree, and --cold a proof that everything ran', 'oracle-infra'],
  ['package.json, the workflows and the tests of the judge are protected', 'pr-boundary'],
  ['Each mutation names the proof that fails', 'oracle-infra'],
  ['The cache is frozen and has two generations', 'cache'],
  ['Numbers are checked before they are packed', 'codec'],
  ['The binary is installed under its digest, and the manifest changes in one step', 'toctou'],
  ['The rules start before a SQLite write lock', 'toctou'],
];

/** Which check a refusal of the judge belongs to; the first that fits. */
const BELONGS: [number, RegExp][] = [
  [1, /^L0[12] (?:\.bazelrc|tools\/(?:env\.sh|b|gate\.sh)|(?:.*\/)?\w+\.bazelrc):/],
  [4, /\blost \d+ of \d+ questions|\bhas two answers\b|cannot be read as vectors|a reference test is gone/],
  [6, /symbolic link|is a submodule|directory for artifacts|artifact of a build without proofs/],
  [12, /^L11 .*(?:String\(\)|isSafeInteger)/],
  [5, /^L11 |other files start the binary/],
  [10, /^L10 /],
  [7, /in the commit, but not in its archive|\/check-pr\.(?:sh|ts)$/],
  [9, /changes only by the maintainer's hand/],
  [3, /^L0[0-7] |\/tools\/lint/],
];

/** `L05 core/a.rt:3 why`, or a path anywhere in the text. */
function toFinding(refusal: string): Finding {
  const placed = /^(L\d\d) (\S+):(\d+) (.*)$/s.exec(refusal);
  // The lint counts from rattle/, and everything here from the repository.
  if (placed) return { file: placed[2].startsWith('../') ? placed[2].slice(3) : placed[2].replace(/^(?!rattle\/)/, 'rattle/'), line: Number(placed[3]), msg: `${placed[1]} ${placed[4]}` };
  return { file: /(?:^|\s)((?:[\w.@-]+\/)+[\w.@-]+|package\.json|\.gitattributes)(?=\s|$)/.exec(refusal)?.[1] ?? null, line: null, msg: refusal };
}

const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length;
type Add = (file: string, msg: string, line?: number) => void;
/** What a check of text says: nothing found is a pass, and a file that is not there is unknown. */
type Look = { status: Status; findings: Finding[] };
function look(work: (add: Add) => void | 'unknown'): Look {
  const findings: Finding[] = [];
  const isUnknown = work((file, msg, line) => void findings.push({ file, line: line ?? null, msg })) === 'unknown';
  return { findings, status: findings.length ? 'fail' : isUnknown ? 'unknown' : 'pass' };
}

/** The scripts of a project, without their comments. */
type Scripts = ReadonlyMap<string, string>;

/** Check 2. `if grep` takes 2, a file that cannot be read, for 1, nothing found. */
export const lookAtGrep = (scripts: Scripts) => look((add) => {
  if (!scripts.size) return 'unknown';
  for (const [path, script] of scripts) {
    // A `|` in a pattern is no pipe.
    const text = script.replace(/'[^'\n]*'|"(?:\\.|[^"\\\n])*"/g, (it) => '_'.repeat(it.length));
    for (const { index } of text.matchAll(/\bif\s+(?:\([^)\n]*)?grep\b[^\n|]*?(?:;\s*|\n\s*)then\b(?:(?!\bfi\b|\belse\b)[\s\S]){0,200}?\b(?:fail|refuse|exit\s+[1-9])/g)) add(path, 'an `if grep` that fails on a match takes an unreadable file for a clean one', lineOf(text, index));
    for (const { index } of text.matchAll(/(?:^|[;\n])[ \t]*grep\b[^\n|]*&&\s*(?:\{\s*)?(?:echo\b[^\n]*;\s*)?(?:fail|refuse|exit)\b/g)) add(path, '`grep && fail` takes an unreadable file for a clean one', lineOf(text, index));
    for (const { index } of text.matchAll(/!\s*grep\b[^\n|]*\|\|\s*(?:fail|refuse|exit)\b/g)) add(path, '`! grep || fail` takes an unreadable file for a clean one', lineOf(text, index));
  }
});

/** Check 7. A judge from before the kit has to read the commit, whole. */
export const lookAtJudge = (scripts: Scripts) => look((add) => {
  const path = 'rattle/tools/check-pr.sh';
  const text = scripts.get(path);
  if (!text) return 'unknown';
  if (/^exec node .*check-pr\.ts" "\$@"$/m.test(text)) return;
  if (!/\bgit\b[^\n]*\barchive\b[^\n|]*\bhead\b[^\n|\w/]*\|/i.test(text)) add(path, 'no `git archive "$head"` of the whole commit, so the working tree is judged');
  if (!/merge-base/.test(text)) add(path, 'compares with the base as it is now, not with where the PR left it');
});

const COLD = ['RattleTheorem', 'RattleVerdict', 'RattleContracts', 'RattleTyping', 'RattleTake'];
/** Check 8. */
export const lookAtGate = (scripts: Scripts) => look((add) => {
  const path = 'rattle/tools/gate.sh';
  const text = scripts.get(path);
  if (!text) return 'unknown';
  if (!text.includes('--untracked-files=all')) add(path, 'no --untracked-files=all, so a new file that Git does not know enters the build');
  if (!/--cold\b/.test(text)) add(path, 'no --cold');
  for (const step of COLD) if (!text.includes(step)) add(path, `--cold does not look for ${step} in the execution log`);
});

/** Check 13. */
export const lookAtInstall = (scripts: Scripts) => look((add) => {
  const path = 'rattle/tools/gate.sh';
  const text = scripts.get(path);
  if (!text) return 'unknown';
  if (!/\bbin\/\$\{?sha\b/i.test(text)) add(path, 'the binary is not installed under its digest, so an old manifest names a new binary');
  if (!/\b0?5[05][05]\b/.test(text)) add(path, 'the installed binary can be written to');
  if (!/\bnoclobber\b|\bO_EXCL\b|flag:\s*["']wx["']/.test(text)) add(path, 'the new manifest is not opened exclusively, so it can be written through a link');
  if (!/\bmv\s+-\w*T\w*\s[^\n]*core\/manifest\.sha256|\bos\.rename\(|\brenameSync\(/.test(text)) add(path, 'the manifest does not change by one rename');
  for (const { index } of text.matchAll(/>\s*["']?core\/manifest\.sha256\b(?!\.)/g)) add(path, 'the manifest is written in place, so a reader can see half of it', lineOf(text, index));
});

/** Check 11: the maps that the code next to the transport keeps between calls. */
export const lookAtCache = (code: ReadonlyMap<string, string>) => look((add) => {
  for (const [path, raw] of code) {
    const text = withoutTsComments(raw);
    const kept = [...text.matchAll(/(?:^[ \t]*let\s+|^(?:export\s+)?const\s+|^[ \t]+(?:(?:private|readonly|static)\s+)*(?=#|\w+[^\n=(]*=\s*new Map))(#?\w+)\s*(?::[^=\n]+)?=\s*new Map\b/gm)]
      .filter(([, name]) => new RegExp(`(?<![\\w#])${name}\\.set\\(`).test(text));
    if (!kept.length) continue;
    const [{ index }] = kept;
    if (!/\bObject\.freeze\b/.test(text)) add(path, 'the cache gives out answers that a caller can change', lineOf(text, index));
    // The young generation becomes the old one, and only then is there a new young one.
    if (!/(?:(#?\w+)\s*=\s*(?:this\.)?(#?\w+);\s*(?:this\.)?\2\s*=\s*new Map\b)|\]\s*=\s*\[\s*(?:this\.)?#?\w+\s*,\s*new Map\b/.test(text)) add(path, 'the cache has no second generation, so it forgets everything at once or never', lineOf(text, index));
    for (const [, name] of kept) for (const it of text.matchAll(new RegExp(`(?<![\\w#])${name}\\.clear\\(`, 'g'))) add(path, 'the cache is emptied at once', lineOf(text, it.index));
  }
});

/** Check 14: only where a transaction may ask the rules. */
export const lookAtLocks = (code: ReadonlyMap<string, string>, near: readonly string[]) => look((add) => {
  for (const [path, raw] of code) {
    if (isTestFile(path) || !/begin\s+immediate/i.test(raw) || !near.some((it) => new RegExp(`/${it.split('/').at(-1)!.replace(/\.\w+$/, '')}(?:\\.\\w+)?['"]`).test(raw))) continue;
    const text = withoutTsComments(raw);
    if (!/\bwarm\w*\s*\(/i.test(text)) add(path, 'takes the write lock without starting the rules first', lineOf(text, text.search(/begin\s+immediate/i)));
    for (const { 0: inside, index } of text.matchAll(/begin\s+immediate[\s\S]*?(?:\bcommit\b|\brollback\b|$)/gi)) {
      if (/\bwarm\w*\s*\(/i.test(inside)) add(path, 'starts the rules while it holds the write lock', lineOf(text, index));
    }
  }
});

// ---- The pack

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
/** The digest of the kit that ran: of its manifest, or of the lock in a project. */
function kitDigest(): [digest: string, source: string] {
  const kit = join(import.meta.dirname, '..');
  for (const name of ['MANIFEST.sha256', 'unicorn.lock']) if (existsSync(join(kit, name))) return [sha256(readFileSync(join(kit, name))), name];
  // The kit before its first release has no manifest.
  const files = walk(kit, 'tools').map(({ path }) => path).toSorted();
  return [sha256(files.map((path) => `${sha256(readFileSync(join(kit, path)))}  ${path}\n`).join('')), 'tools/'];
}

export function reviewPack(gitDir: string, base: string, head: string, mode: Mode | 'auto' = 'auto'): Pack {
  const verdict: Verdict = judge(gitDir, base, head, mode);
  const checks: Check[] = CHECKS.map(([title, cause], id) => ({ id, title, cause, status: 'pass', findings: [] }));
  const notes = [...verdict.notes];
  const byHand: string[] = [];
  const work = mkdtempSync(join(tmpdir(), 'review-pack-'));
  try {
    const [was, is] = [join(work, 'base'), join(work, 'head')];
    extract(gitDir, verdict.from, was);
    extract(gitDir, verdict.head, is);
    const { transport } = boundaryOf(was);
    for (const refusal of verdict.refusals) {
      const isTransport = transport.some((path) => refusal === `${path} changes only by the maintainer's hand`);
      const check = checks[isTransport ? 5 : BELONGS.find(([, form]) => form.test(refusal))?.[0] ?? 0];
      check.status = 'fail';
      check.findings.push(toFinding(refusal));
    }
    const root = join(is, 'rattle');
    const scripts = new Map(walk(is, 'rattle/tools').filter(({ path, isLink }) => !isLink && /\.sh$|\/b$/.test(path)).map(({ path }) => [path, withoutShellComments(readFileSync(join(is, path), 'utf8'))]));
    const code = codeAround(root);
    const starts = transportOf(code);
    const near = [...starts, ...encodersOf(code, starts)];
    const put = (id: number, { status, findings }: Look) => {
      checks[id].findings.push(...findings);
      if (checks[id].status === 'pass') checks[id].status = status;
    };
    const pinned = existsSync(join(is, 'rattle/unicorn.lock')) && projectOf(root).hasConfig;
    if (!pinned) {
      put(2, lookAtGrep(scripts));
      put(7, lookAtJudge(scripts));
      put(8, lookAtGate(scripts));
      put(13, lookAtInstall(scripts));
    } else if (verdict.refusals.some((it) => it.startsWith('L13 '))) {
      for (const id of [2, 7, 8, 13]) put(id, { status: 'unknown', findings: [] });
    }
    put(11, near.length ? lookAtCache(new Map(near.map((path) => [path, code.get(path)!]))) : { status: pinned ? 'pass' : 'unknown', findings: [] });
    put(14, near.length || !pinned ? lookAtLocks(code, near) : { status: 'unknown', findings: [] });
    const count = (tree: string) => near.reduce((sum, path) => sum + (existsSync(join(tree, path)) ? readFileSync(join(tree, path), 'utf8').split('isSafeInteger').length - 1 : 0), 0);
    if (count(is) < count(was)) put(12, { status: 'fail', findings: [{ file: near[0], line: null, msg: `${count(was) - count(is)} checks with Number.isSafeInteger are gone` }] });
    // Only a person can tell a fallback from the handling of an error, so these do not block.
    for (const [path, text] of code) {
      if (isTestFile(path) || near.includes(path) || (existsSync(join(was, path)) && readFileSync(join(was, path), 'utf8') === text)) continue;
      if (near.some((it) => text.includes(`/${it.split('/').at(-1)}`)) && /\bcatch\b[^{]*\{[^}]*\breturn\b/.test(withoutTsComments(text))) byHand.push(`${path} catches an error and returns: is it a rule in TypeScript, for when Rattle fails?`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  for (const { id, title, status } of checks) if (status === 'unknown') byHand.push(`Check ${id}, ${title}: its files are not here`);
  if (verdict.mode === 'promise') byHand.push('Read the specifications: that they say what the rule should be is not checked here');
  byHand.push('Run the gate on this commit: nothing here was built or proved');
  const [digest, source] = kitDigest();
  return {
    verdict: checks.some(({ status }) => status === 'fail') ? 'blocked' : 'acceptable',
    head_commit: verdict.head, base_commit: verdict.base, merge_base: verdict.from, mode: verdict.mode, files: verdict.files,
    kit_version: kitVersion(), kit_manifest_sha256: digest, kit_manifest_source: source, checks, notes, by_hand: byHand,
  };
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').replace(/`/g, "'");
export function toMarkdown(pack: Pack): string {
  const place = ({ file, line }: Finding) => (file ? `\`${file}${line ? `:${line}` : ''}\` ` : '');
  const failed = pack.checks.filter(({ status }) => status === 'fail');
  return [
    `# ${pack.verdict}`, '',
    `- head_commit: \`${pack.head_commit}\``, `- base_commit: \`${pack.base_commit}\``, `- merge_base: \`${pack.merge_base}\``,
    `- kit_version: \`${pack.kit_version}\``, `- kit_manifest_sha256: \`${pack.kit_manifest_sha256}\` (${pack.kit_manifest_source})`,
    `- mode: ${pack.mode}, ${pack.files} files changed`, '',
    '| Check | Result | Findings |', '| --- | --- | --- |',
    ...pack.checks.map(({ id, title, status, findings }) => `| ${id}. ${title} | ${status} | ${findings.length} |`),
    ...failed.flatMap(({ id, title, cause, findings }) => ['', `## ${id}. ${title} (${cause})`, '', ...findings.map((it) => `- ${place(it)}${oneLine(it.msg)}`)]),
    ...(pack.notes.length ? ['', '## Vectors and notes', '', ...pack.notes.map((it) => `- ${oneLine(it)}`)] : []),
    '', '## By hand', '', ...pack.by_hand.map((it) => `- ${oneLine(it)}`), '',
  ].join('\n');
}

/** One row for each finding, then one for the round. All are valid before the first is written. */
function emit(pack: Pack, file: string, common: Record<string, unknown>) {
  const shared = { ...common, head: pack.head_commit, reviewer: 'review-pack', kit: pack.kit_version, caught_by: 'review-pack' };
  const rows = pack.checks.filter(({ status }) => status === 'fail').flatMap(({ cause, findings, title }) =>
    findings.map(({ file: at, line, msg }) => review({ ...shared, verdict: 'finding', cause, file: at, line, note: `${title}: ${msg}` })));
  rows.push(review({ ...shared, caught_by: null, verdict: pack.verdict }));
  appendJsonl(file, rows);
}

function main(): number {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' }, head: { type: 'string', default: 'HEAD' }, mode: { type: 'string', default: 'auto' }, json: { type: 'boolean' },
      'emit-review-log': { type: 'string' }, project: { type: 'string' }, slice: { type: 'string' }, round: { type: 'string', default: '1' }, pr: { type: 'string' },
    },
  });
  if (!['auto', 'promise', 'impl'].includes(values.mode)) throw new Error(`unknown mode: ${values.mode}`);
  const log = values['emit-review-log'];
  if (log !== undefined && !(log && values.project && values.slice)) throw new Error('--emit-review-log needs a file, --project and --slice');
  const pack = reviewPack(gitDirHere(), values.base ?? values.head, values.head, values.mode as Mode | 'auto');
  if (log) emit(pack, log, { project: values.project, slice: values.slice, round: values.round, pr: values.pr });
  console.log(values.json ? JSON.stringify(pack, null, 2) : toMarkdown(pack));
  return pack.verdict === 'blocked' ? 1 : 0;
}

if (import.meta.main) {
  // As in check-pr.ts.
  process.removeAllListeners('warning');
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`review-pack: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
