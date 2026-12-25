// Installs a stable copy of TestPigeon beside the development checkout: the tracked files of one commit, with their own
// node_modules, in <prefix>/releases/<version>-<commit>, and <prefix>/current pointing at it. It starts, stops and
// restarts nothing: a console uses the copy only when its working directory is <prefix>/current and it is restarted.
//   pnpm install:stable [--ref <tag|branch|commit>] [--prefix <dir>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { askInstallOptions, askRef, askReleaseId } from '../console/rattle.ts';

const USAGE = 'Folosire: pnpm install:stable [--ref <tag|ramură|commit>] [--prefix <director>]';
// Written last: a release without it stopped halfway and is installed again.
const MARKER = '.installed.json';

// Replaced by the offline test, which has no registry. --ignore-scripts: postinstall runs the checks of a development checkout.
export const io = {
  pnpm: (dir: string) => {
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: dir, stdio: 'inherit' });
  },
};

export type Options = { root: string; prefix: string; ref?: string };

export function parseOptions(args: string[], root: string): Options {
  const found = askInstallOptions(args);
  if (!found) throw new Error(USAGE);
  return {
    root, prefix: found.prefix === undefined ? join(homedir(), '.local/opt/testpigeon2') : resolve(args[found.prefix]),
    ...(found.ref !== undefined && { ref: args[found.ref] }),
  };
}

// Points `link` at `target` in one rename, so a reader never finds it missing. Refuses to replace anything but a link.
function point(link: string, target: string) {
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === false) throw new Error(`${link} există și nu e un link: nu îl înlocuiesc`);
  const next = `${link}.next`;
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, link);
}

/** Installs `ref` (the newest version tag when absent) and returns what it did; throws before `current` moves on any failure. */
export function install({ root, prefix, ref }: Options) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const wanted = ref ?? git('tag', '--list', 'v*', '--sort=-v:refname').split('\n')[0];
  const flaw = askRef(wanted);
  if (flaw) throw new Error(flaw === 'missing' ? 'Niciun tag de versiune v*: alege cu --ref ce instalezi' : USAGE);
  const commit = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${wanted}^{commit}`).trim();
  const { version } = JSON.parse(git('show', `${commit}:package.json`)) as { version?: unknown };
  const id = askReleaseId(version, commit);
  if (id === undefined) throw new Error(`package.json din ${wanted} nu are o versiune validă`);
  const release = join(prefix, 'releases', id);
  const fresh = !existsSync(join(release, MARKER));
  if (fresh) {
    rmSync(release, { recursive: true, force: true });
    mkdirSync(release, { recursive: true });
    // Tracked files only: no .git, no .env, no run directories, nothing uncommitted.
    execFileSync('tar', ['-x', '-C', release], { input: execFileSync('git', ['-C', root, 'archive', '--format=tar', commit], { maxBuffer: 256 * 1024 * 1024 }) });
    // Copy the verified content-addressed Rattle binary matching this release's manifest, so the installed copy starts cleanly.
    const manifestPath = join(release, 'rattle/core/manifest.sha256');
    if (existsSync(manifestPath)) {
      const [sha, name] = readFileSync(manifestPath, 'utf8').trim().split(/\s+/);
      if (!/^[0-9a-f]{64}$/.test(sha ?? '') || !/^[a-z0-9_.-]+$/i.test(name ?? '')) throw new Error('Invalid Rattle manifest in release');
      const srcBin = join(root, 'rattle/bin', sha, name);
      if (!existsSync(srcBin)) throw new Error(`Missing verified binary for ${sha.slice(0, 12)}: run rattle/run gate first`);
      if (createHash('sha256').update(readFileSync(srcBin)).digest('hex') !== sha) throw new Error(`Binary digest mismatch for ${sha.slice(0, 12)}`);
      const dstDir = join(release, 'rattle/bin', sha);
      mkdirSync(dstDir, { recursive: true, mode: 0o755 });
      copyFileSync(srcBin, join(dstDir, name));
      chmodSync(join(dstDir, name), 0o555);
      chmodSync(dstDir, 0o555);
    }
    io.pnpm(release);
    writeFileSync(join(release, MARKER), JSON.stringify({ ref: wanted, commit, version, installedAt: new Date().toISOString() }, null, 2) + '\n');
  }
  const previous = existsSync(join(prefix, 'current')) ? realpathSync(join(prefix, 'current')) : undefined;
  point(join(prefix, 'current'), join('releases', id));
  return { id, release, fresh, previous: previous === realpathSync(release) ? undefined : previous };
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const options = parseOptions(process.argv.slice(2), root);
  const done = install(options);
  const current = join(options.prefix, 'current');
  console.log(`${done.fresh ? 'Instalat' : 'Era deja instalat'}: ${done.release}`);
  console.log(`${current} arată spre ${done.id}.${done.previous ? ` Înainte: ${done.previous}.` : ''}`);
  console.log(`Nimic nu a fost pornit sau repornit. O consolă folosește copia când rulează din ${current} și e repornită.`);
}

// The offline test imports install; only the script itself installs.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
