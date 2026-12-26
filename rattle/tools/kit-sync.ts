// Copies the files owned by the kit into a project and checks that they stay untouched.
//   kit-sync --kit <kit> --target <project/rattle>              writes the files and unicorn.lock
//   kit-sync --check [--target <project/rattle>] [--kit <kit>]  0 only on an exact match, otherwise the list of differences
// The dispatcher (respond.rt, specs/Lib.antt, BUILD.bazel) belongs to the project: its template is written once, only when absent.
// Its two mutations are replaced only while they are the ones of the first kit, which do not fit a generated router.
// Without --kit, --check trusts unicorn.lock: a file (content or executable bit) and its lock line changed together are caught only against the kit.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { denormalizeContent, loadConfig, normalizeContent, type UnicornConfig } from './config.ts';

export const LOCK_FILE = 'unicorn.lock';

/** Kit files that carry the crate names. The project gets them with binaryName and wireCrate from its config. */
const RENDERED = [
  'core/proofs/Events.antt',
  'core/proofs/Guarantee.antt',
  'core/proofs/Invariants.antt',
  'core/proofs/Lib.antt',
  'core/src/main.rt',
  'core/tests/mutations/bad-exit-code.diff',
  'core/tests/mutations/drop-never-panics.diff',
  'run',
];

/** Kit files copied byte for byte. TREES adds whole directories, copied the same way. */
const VERBATIM = ['.bazelrc', '.bazelversion', 'schemas/unicorn.config.schema.json', 'tools/config.ts', 'tools/kit-sync.sh', 'tools/kit-sync.ts'];
// A new tool under tools/ needs no entry here. templates/ goes along because scaffold reads its skeletons from the project.
const TREES = ['conformance/', 'sandbox/', 'templates/', 'tools/', 'transports/'];

/** Directories that belong only to the kit: any additional file in them is refused. */
const CLOSED = ['core/proofs/', 'schemas/', ...TREES];

/** These stay in the kit. */
const KIT_ONLY = /^(?:tools\/(?:tests\/|manifest\.sh$)|sandbox\/docker-seccomp\/)/;

/** Dispatcher templates, owned by the project once written. They are not in the lock. */
const SEEDS = [
  'core/BUILD.bazel',
  'core/mutations.tsv',
  'core/specs/Lib.antt',
  'core/src/respond.rt',
  'core/tests/mutations/core-domain.diff',
  'core/tests/mutations/ping-unknown-op.diff',
];

/** The router mutations of the kit from before gen-dispatch, by SHA-256. */
const BEFORE_DISPATCH: Readonly<Record<string, string>> = {
  'core/tests/mutations/core-domain.diff': '4698191a52b3ad05008a302edd504c8f36be12f6f8bd93f415342265c207bdd1',
  'core/tests/mutations/ping-unknown-op.diff': '945fb4e28f6f815b0caf79487f478ca5fc5ab39663d15411a83014e5184176e7',
};

type Entry = { normalizedSha256: string; renderedSha256: string; executable: boolean };
type Lock = { kitVersion: string; kitCommit: string | null; normalizedHashAlgorithm: 'sha256'; files: Record<string, Entry> };
type Rendered = { bytes: Buffer; entry: Entry };

const REQUIRED = [...RENDERED, ...VERBATIM];
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const isExecutable = (path: string) => (lstatSync(path).mode & 0o100) !== 0;
const owned = (path: string) =>
  REQUIRED.includes(path) ||
  (TREES.some((dir) => path.startsWith(dir)) && !KIT_ONLY.test(path) && path.split('/').every((part) => !['', '.', '..'].includes(part)));

function fail(title: string, lines: string[]): never {
  throw new Error([title, ...lines.map((line) => `  ${line}`)].join('\n'));
}

/** The files under a directory. Symlinks are not followed: one is listed as a path, then `regular` refuses it. */
function walk(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((item) =>
    item.isDirectory() ? walk(root, `${dir}${item.name}/`) : [`${dir}${item.name}`],
  );
}

/** The content, or why it cannot be read. No component of the path may be a symlink. */
export function regular(root: string, path: string): Buffer | string {
  const parts = path.split('/');
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) return 'symlink';
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return 'not a regular file';
  }
  return readFileSync(at);
}

function source(kit: string, path: string): Buffer {
  const found = regular(kit, path);
  return typeof found === 'string' ? fail('incomplete kit:', [`${path}: ${found}`]) : found;
}

// GIT_DIR from the environment (a PR judge sets it) would send the command to another repository.
function git(kit: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return spawnSync('git', ['-C', kit, ...args], { encoding: 'utf8', env });
}

/** The kit commit, only when the copied files are exactly the ones in it. Otherwise null. */
function commitOf(kit: string, paths: string[]): string | null {
  const top = git(kit, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(kit)) return null;
  const head = git(kit, ['rev-parse', '--verify', 'HEAD']);
  const status = git(kit, ['status', '--porcelain', '--untracked-files=all', '--', 'VERSION', ...paths]);
  return head.status === 0 && status.status === 0 && status.stdout === '' ? head.stdout.trim() : null;
}

function render(kit: string, path: string, config: UnicornConfig): Rendered {
  const bytes = source(kit, path);
  const executable = isExecutable(join(kit, path));
  const normalizedSha256 = sha256(bytes);
  if (!RENDERED.includes(path) && !SEEDS.includes(path)) return { bytes, entry: { normalizedSha256, renderedSha256: normalizedSha256, executable } };
  const out = Buffer.from(denormalizeContent(bytes.toString('utf8'), config));
  // A poorly chosen name (`main`, `specs`) would merge with another word in the file, and the neutral form could not be rebuilt.
  if (sha256(normalizeContent(out.toString('utf8'), config)) !== normalizedSha256) {
    fail('binaryName or wireCrate collides with a name used in the kit:', [path]);
  }
  return { bytes: out, entry: { normalizedSha256, renderedSha256: sha256(out), executable } };
}

function renderAll(kit: string, config: UnicornConfig): Map<string, Rendered> {
  const version = source(kit, 'VERSION').toString('utf8').trim();
  if (version !== config.kit) fail('different kit version:', [`the config asks for ${config.kit}, the kit is ${version}`]);
  const trees = TREES.flatMap((dir) => walk(kit, dir)).filter((path) => !KIT_ONLY.test(path));
  const paths = [...new Set([...REQUIRED, ...trees])].sort();
  return new Map(paths.map((path) => [path, render(kit, path, config)]));
}

const serialize = (lock: Lock) => `${JSON.stringify(lock, null, 2)}\n`;

/** With `allowLegacy`, also a lock written before `executable` existed: no entry has it, and it reads as undefined. */
function readLock(target: string, allowLegacy = false): Lock {
  const bytes = regular(target, LOCK_FILE);
  if (typeof bytes === 'string') fail(`${LOCK_FILE}:`, [bytes]);
  const raw = JSON.parse(bytes.toString('utf8')) as Lock;
  const files = Object.entries(raw?.files ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const hex = /^[0-9a-f]{64}$/;
  const isLegacy = allowLegacy && files.every(([, entry]) => entry?.executable === undefined);
  const sound =
    typeof raw?.kitVersion === 'string' &&
    (raw.kitCommit === null || /^[0-9a-f]{40}$/.test(raw.kitCommit)) &&
    files.every(([, entry]) => hex.test(entry?.normalizedSha256) && hex.test(entry?.renderedSha256) && (isLegacy || typeof entry?.executable === 'boolean'));
  if (!sound) fail(`${LOCK_FILE}:`, ['malformed']);
  const lock: Lock = {
    kitVersion: raw.kitVersion,
    kitCommit: raw.kitCommit,
    normalizedHashAlgorithm: 'sha256',
    files: Object.fromEntries(files.map(([path, { normalizedSha256, renderedSha256, executable }]) => [path, { normalizedSha256, renderedSha256, executable }])),
  };
  // Rebuilt from the values read: an additional field, a repeated key or another order gives other bytes.
  if (serialize(lock) !== bytes.toString('utf8')) fail(`${LOCK_FILE}:`, ['not written by kit-sync']);
  return lock;
}

/** Every difference between the project, its lock, its config and, when given, the kit. An empty list is an exact match. */
export function check(target: string, kit?: string): string[] {
  let config: UnicornConfig;
  let lock: Lock;
  try {
    config = loadConfig(target);
    lock = readLock(target);
  } catch (error) {
    return [(error as Error).message];
  }
  const found: string[] = [];
  if (lock.kitVersion !== config.kit) found.push(`${LOCK_FILE}: kitVersion ${lock.kitVersion}, the config asks for ${config.kit}`);
  for (const path of REQUIRED) if (!Object.hasOwn(lock.files, path)) found.push(`${path}: missing from ${LOCK_FILE}`);
  for (const [path, entry] of Object.entries(lock.files)) {
    if (!owned(path)) {
      found.push(`${path}: in ${LOCK_FILE}, but not a kit file`);
      continue;
    }
    const bytes = regular(target, path);
    if (typeof bytes === 'string') {
      found.push(`${path}: ${bytes}`);
      continue;
    }
    if (sha256(bytes) !== entry.renderedSha256) found.push(`${path}: content differs from ${LOCK_FILE}`);
    const neutral = RENDERED.includes(path) ? normalizeContent(bytes.toString('utf8'), config) : bytes;
    if (sha256(neutral) !== entry.normalizedSha256) found.push(`${path}: neutral form differs from ${LOCK_FILE}`);
    if (isExecutable(join(target, path)) !== entry.executable) found.push(`${path}: executable bit differs from ${LOCK_FILE}`);
  }
  for (const path of CLOSED.flatMap((dir) => walk(target, dir))) {
    if (!Object.hasOwn(lock.files, path)) found.push(`${path}: unexpected, not from the kit`);
  }
  if (kit !== undefined) found.push(...against(kit, config, lock));
  return found;
}

function against(kit: string, config: UnicornConfig, lock: Lock): string[] {
  let files: Map<string, Rendered>;
  try {
    files = renderAll(kit, config);
  } catch (error) {
    return [(error as Error).message];
  }
  const found: string[] = [];
  for (const path of new Set([...files.keys(), ...Object.keys(lock.files)])) {
    const want = files.get(path);
    const have = Object.hasOwn(lock.files, path) ? lock.files[path] : undefined;
    if (!want) found.push(`${path}: no longer in the kit`);
    else if (!have) found.push(`${path}: in the kit, but missing from ${LOCK_FILE}`);
    else if (have.normalizedSha256 !== want.entry.normalizedSha256 || have.renderedSha256 !== want.entry.renderedSha256 || have.executable !== want.entry.executable) {
      found.push(`${path}: ${LOCK_FILE} differs from the kit`);
    }
  }
  if (lock.kitCommit !== null && git(kit, ['diff', '--quiet', lock.kitCommit, '--', 'VERSION', ...files.keys()]).status !== 0) {
    found.push(`${LOCK_FILE}: kitCommit ${lock.kitCommit} does not have the files of this kit`);
  }
  return found;
}

// A sibling file first, then a single `rename`: an interruption never leaves half a file.
function place(target: string, path: string, bytes: Buffer | string, executable: boolean): void {
  const to = join(target, path);
  const next = `${to}.next.${process.pid}`;
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(next, bytes, { flag: 'wx' });
  chmodSync(next, executable ? 0o755 : 0o644);
  renameSync(next, to);
}

/** Why a mutation does not apply, asked with the flags of mutate.sh, or undefined when it does. */
function misfit(target: string, diff: Buffer): string | undefined {
  const { status, stdout, error } = spawnSync('patch', ['--dry-run', '-f', '-s', '-F0', '-p1', '-d', target], { input: diff, encoding: 'utf8' });
  return status === 0 ? undefined : (error?.message ?? stdout.trim().split('\n')[0]);
}

/** Writes the kit files and returns what it did, with a `warning: ` for what the project has to repair. Refuses before the first write if anything would be a guess. */
export function sync(kit: string, target: string): string[] {
  if (realpathSync(kit) === realpathSync(target)) fail('the kit and the project are the same directory:', [target]);
  const config = loadConfig(target);
  const files = renderAll(kit, config);
  // Only the paths and digests of the old lock are used, to know what may be deleted. The new one is written whole.
  const old = existsSync(join(target, LOCK_FILE)) ? readLock(target, true).files : {};

  const refused: string[] = [];
  const stale: string[] = [];
  for (const path of CLOSED.flatMap((dir) => walk(target, dir))) {
    if (files.has(path)) continue;
    const bytes = regular(target, path);
    // A file dropped from the kit is deleted only if it is exactly the one we wrote.
    // sandbox/docker-seccomp/ was copied too before 2.0.0.
    if ((owned(path) || path.startsWith('sandbox/docker-seccomp/')) && Object.hasOwn(old, path) && typeof bytes !== 'string' && sha256(bytes) === old[path].renderedSha256) stale.push(path);
    else refused.push(`${path}: not from the kit; move or delete it`);
  }
  // The templates only make sense together, so a project with a dispatcher gets none of them.
  const seeds = regular(target, 'core/src/respond.rt') === 'missing' ? SEEDS : [];
  for (const path of seeds) {
    if (regular(target, path) !== 'missing') refused.push(`${path}: exists without core/src/respond.rt`);
  }
  if (seeds.length > 0 && config.header !== 'v2-14') refused.push('core/src/respond.rt: the template is only for v2-14; legacy-13 needs its existing dispatcher');
  for (const path of files.keys()) {
    const at = regular(target, path);
    if (typeof at === 'string' && at !== 'missing') refused.push(`${path}: ${at}`);
  }
  if (refused.length > 0) fail('nothing written:', refused);

  const done: string[] = [];
  const put = (path: string, { bytes, entry: { executable } }: Rendered) => {
    const at = regular(target, path);
    if (typeof at !== 'string' && at.equals(bytes) && isExecutable(join(target, path)) === executable) return;
    place(target, path, bytes, executable);
    done.push(`${typeof at === 'string' ? 'new' : 'replaced'} ${path}`);
  };
  for (const [path, file] of files) put(path, file);
  // respond.rt goes last: if we stop before it, the next run still sees a project without a dispatcher and names what is left.
  for (const path of seeds.toSorted((a, b) => Number(a.endsWith('respond.rt')) - Number(b.endsWith('respond.rt')))) put(path, render(kit, path, config));
  const router = regular(target, 'core/src/respond.rt');
  const isGenerated = typeof router !== 'string' && router.includes('GENERATED BY unicorn gen-dispatch');
  // Upgrading core/proofs/Events.antt to v2.2+ requires OwesAtMostLast in core/specs/Lib.antt.
  const coreSpec = regular(target, 'core/specs/Lib.antt');
  if (typeof coreSpec !== 'string' && !coreSpec.includes('OwesAtMostLast')) {
    if (isGenerated) {
      const regen = spawnSync(process.execPath, [join(target, 'tools/gen-dispatch.ts'), '--root', target], { encoding: 'utf8' });
      if (regen.status === 0) done.push('regenerated core/ router via gen-dispatch');
      else done.push(`warning: core/specs/Lib.antt is missing OwesAtMostLast required by core/proofs/Events.antt (gen-dispatch failed: ${(regen.stderr || regen.stdout).trim().split('\n')[0]}). Run node tools/gen-dispatch.ts --root ${target}`);
    } else {
      done.push('warning: core/specs/Lib.antt is missing OwesAtMostLast required by core/proofs/Events.antt; add OwesAtMostLast to Serving in core/specs/Lib.antt');
    }
  }
  // The condition of the gate: without legacyDomains a v2-14 router has to be generated, even if it is not yet.
  const isRouted = isGenerated || (config.header === 'v2-14' && !config.legacyDomains?.length);
  for (const [path, first] of Object.entries(BEFORE_DISPATCH)) {
    const diff = regular(target, path);
    if (typeof diff === 'string') continue;
    if (sha256(diff) === first) {
      if (isRouted) put(path, render(kit, path, config));
      continue;
    }
    const why = isGenerated ? misfit(target, diff) : undefined;
    if (why !== undefined) {
      done.push(`warning: ${path}: does not apply to the generated core/src/respond.rt (${why}). Rewrite it against that file or copy the one of the kit, then run mutate`);
    }
  }
  for (const path of stale) {
    rmSync(join(target, path));
    done.push(`deleted ${path}`);
  }
  const lock: Lock = {
    kitVersion: config.kit,
    kitCommit: commitOf(kit, [...files.keys()]),
    normalizedHashAlgorithm: 'sha256',
    files: Object.fromEntries([...files].map(([path, { entry }]) => [path, entry])),
  };
  place(target, LOCK_FILE, serialize(lock), false);
  const left = check(target, kit);
  if (left.length > 0) fail('written, but it does not match:', left);
  return done;
}

function main(): void {
  const { values } = parseArgs({ options: { check: { type: 'boolean' }, kit: { type: 'string' }, target: { type: 'string' } } });
  const kit = values.kit === undefined ? undefined : resolve(values.kit);
  if (values.check) {
    const target = resolve(values.target ?? join(import.meta.dirname, '..'));
    const found = check(target, kit);
    if (found.length > 0) fail(`kit-sync: FAIL, ${found.length} differences`, found);
    console.log(`kit-sync: PASS, ${Object.keys(readLock(target).files).length} files, 0 differences`);
    return;
  }
  if (kit === undefined || values.target === undefined) fail('Usage:', ['kit-sync --kit <kit> --target <rattle/>', 'kit-sync --check [--target <rattle/>] [--kit <kit>]']);
  const target = resolve(values.target);
  for (const line of sync(kit, target)) (line.startsWith('warning: ') ? console.error : console.log)(line);
  console.log(`kit-sync: wrote ${LOCK_FILE}${readLock(target).kitCommit === null ? ', without kitCommit: the kit is not a clean commit' : ''}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
