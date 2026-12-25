// The stable install, offline: a temporary Git repository stands for the checkout and io.pnpm is a fake, so no registry,
// no service and no directory outside the temporary one is touched.
//   node --import tsx --test scripts/install.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { install, io, parseOptions } from './install.ts';

const original = { ...io };
afterEach(() => Object.assign(io, original));

// A checkout with v1.2.3 and v1.3.0, an untracked .env, and the directories pnpm was asked to install in.
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'msqa-install-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'projects/qa/midscene');
  mkdirSync(root, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const version of ['1.2.3', '1.3.0']) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(root, 'tracked.txt'), version);
    git('add', 'package.json', 'tracked.txt');
    git('commit', '-q', '-m', version);
    git('tag', `v${version}`);
  }
  writeFileSync(join(root, '.env'), 'SECRET=1');
  const installs: string[] = [];
  io.pnpm = (dir) => {
    installs.push(dir);
  };
  return { root, prefix: join(base, 'opt'), installs, commit: (ref: string) => git('rev-parse', ref).slice(0, 10) };
}

test('installs the newest version tag: tracked files only, its own install, and current pointing at it', (t) => {
  const { root, prefix, installs, commit } = fixture(t);
  const done = install({ root, prefix });
  const id = `1.3.0-${commit('v1.3.0')}`;
  assert.deepEqual([done.id, done.fresh, done.previous, done.app], [id, true, undefined, undefined]);
  assert.equal(done.release, join(prefix, 'releases', id));
  assert.equal(readFileSync(join(done.release, 'tracked.txt'), 'utf8'), '1.3.0');
  assert.ok(!existsSync(join(done.release, '.env')) && !existsSync(join(done.release, '.git')), 'nothing untracked is copied');
  assert.deepEqual(installs, [done.release]);
  assert.equal(readlinkSync(join(prefix, 'current')), join('releases', id));
  const marker = JSON.parse(readFileSync(join(done.release, '.installed.json'), 'utf8'));
  assert.deepEqual([marker.ref, marker.version, marker.commit.slice(0, 10)], ['v1.3.0', '1.3.0', commit('v1.3.0')]);

  // Again: nothing is installed twice.
  assert.equal(install({ root, prefix }).fresh, false);
  assert.equal(installs.length, 1);
});

test('another ref moves current and keeps the release it leaves, for the way back', (t) => {
  const { root, prefix } = fixture(t);
  const first = install({ root, prefix });
  const older = install({ root, prefix, ref: 'v1.2.3' });
  assert.equal(older.previous, first.release);
  assert.equal(readFileSync(join(prefix, 'current', 'tracked.txt'), 'utf8'), '1.2.3');
  assert.ok(existsSync(join(first.release, '.installed.json')));
  assert.equal(install({ root, prefix, ref: 'v1.3.0' }).fresh, false);
  assert.equal(realpathSync(join(prefix, 'current')), first.release);
});

test('a failed install leaves current where it was, and the next run installs that release again from nothing', (t) => {
  const { root, prefix, installs } = fixture(t);
  const first = install({ root, prefix, ref: 'v1.2.3' });
  io.pnpm = (dir) => {
    writeFileSync(join(dir, 'half-installed'), '');
    throw new Error('registry unreachable');
  };
  assert.throws(() => install({ root, prefix }), /registry unreachable/);
  assert.equal(realpathSync(join(prefix, 'current')), first.release);
  io.pnpm = (dir) => {
    installs.push(dir);
  };
  const second = install({ root, prefix });
  assert.equal(second.fresh, true);
  assert.ok(!existsSync(join(second.release, 'half-installed')));
  assert.equal(realpathSync(join(prefix, 'current')), second.release);
});

test('the App checkout is linked where the copy looks for it; a bad one, an unknown ref or a real current stop before current moves', (t) => {
  const { root, prefix } = fixture(t);
  // No --app: the checkout beside the development one, ../app from the root.
  const beside = join(root, '../app');
  mkdirSync(beside);
  assert.equal(install({ root, prefix }).app, beside);
  assert.equal(realpathSync(join(prefix, 'releases', install({ root, prefix }).id, '../app')), beside);
  // An existing link stays unless --app names another.
  const other = join(root, '../../other');
  mkdirSync(other);
  assert.equal(install({ root, prefix, app: other }).app, other);
  assert.equal(install({ root, prefix }).app, other);

  const current = realpathSync(join(prefix, 'current'));
  assert.throws(() => install({ root, prefix, ref: 'v1.2.3', app: join(root, 'missing') }), /nu e un director/);
  assert.throws(() => install({ root, prefix, ref: 'v9.9.9' }));
  assert.throws(() => install({ root, prefix, ref: '--output=x' }), /Folosire/);
  assert.equal(realpathSync(join(prefix, 'current')), current);

  const real = join(root, '../real-prefix');
  mkdirSync(join(real, 'current'), { recursive: true });
  assert.throws(() => install({ root, prefix: real }), /nu e un link/);
});

test('options: each flag once with a value, paths made absolute, anything else is refused', () => {
  assert.deepEqual(parseOptions(['--ref', 'main', '--prefix', '/opt/x', '--app', '/src/app'], '/r'),
    { root: '/r', prefix: '/opt/x', ref: 'main', app: '/src/app' });
  assert.match(parseOptions([], '/r').prefix, /\/\.local\/opt\/testpigeon2$/);
  assert.throws(() => parseOptions(['--force', 'x'], '/r'), /Folosire/);
  assert.throws(() => parseOptions(['--ref'], '/r'), /Folosire/);
});
