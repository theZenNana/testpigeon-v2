import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { releases, runTags } from './run-tags.ts';
import type { Run } from './store.ts';

const run = (over: Partial<Run>): Run => ({ id: 'r', casePath: 'cases/01-a.yaml', title: 'r', status: 'passed', queuedAt: '2026-12-16T10:00:00.000Z', ...over });

test('the release comes from the run commit, or for an evaluation from where the checkout stood at its start', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'run-tags-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (date: string, ...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
    { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
  const commit = (date: string) => { git(date, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'c'); return git(date, 'rev-parse', 'HEAD'); };
  git('', 'init', '-q');
  const first = commit('2026-12-16T10:00:00Z');
  git('2026-12-16T10:00:00Z', 'tag', 'v0.1.0');
  const second = commit('2026-12-17T10:00:00Z');
  const { commitOf, releaseOf } = releases(repo);
  assert.equal(releaseOf(run({ commit: first })), `v0.1.0-0-g${first.slice(0, 7)}`);
  assert.equal(releaseOf(run({ commit: second })), `v0.1.0-1-g${second.slice(0, 7)}`);
  assert.equal(releaseOf(run({ commit: 'f'.repeat(40) })), 'ffffffffff');
  assert.equal(releaseOf(run({ commit: '--output=x' })), undefined);
  const evaluation = (startedAt: string) => commitOf(run({ casePath: 'cases/eval/a.yaml', startedAt }));
  assert.equal(evaluation('2026-12-16T12:00:00.000Z'), first);
  assert.equal(evaluation('2026-12-17T12:00:00.000Z'), second);
  assert.equal(evaluation('2026-12-15T12:00:00.000Z'), undefined, 'older than the reflog');
  assert.equal(commitOf(run({ startedAt: '2026-12-17T12:00:00.000Z' })), undefined, 'a browser run never takes the checkout commit');
});

test('runTags shows the release and the area, and says when an ended run has no release', () => {
  const tags = runTags(run({}), 'v0.34.0-52-g7c723e59', 'crm/contacts/creare').text;
  assert.match(tags, />v0\.34\.0 \+52</);
  assert.match(tags, /52 commituri după v0\.34\.0, commit 7c723e59/);
  assert.match(tags, />crm \/ contacts \/ creare</);
  assert.match(runTags(run({}), 'v0.35.0-0-g658d5f34', undefined).text, />v0\.35\.0</);
  assert.match(runTags(run({}), undefined, undefined).text, /release necunoscut/);
  assert.doesNotMatch(runTags(run({ status: 'queued' }), undefined, undefined).text, /release/);
});
