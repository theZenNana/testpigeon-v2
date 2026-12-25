// The two kinds of tags of a run: the app release it ran on, and its area as pack/cube/action.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEval } from './categories.ts';
import { html } from './html.ts';
import { PACK } from './pack.ts';
import type { Run } from './store.ts';

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url));
const COMMIT = /^[0-9a-f]{7,40}$/;

const AREAS = join(PACK, 'areas.json');
/** Case path to pack/cube/action, from the pack's areas.json; none without that file. A file of its own: a tag added in the
 * YAML would change its hash and restart its stages. */
export const areas = (): Record<string, string> => (existsSync(AREAS) ? JSON.parse(readFileSync(AREAS, 'utf8')) : {});
export const AREA = /^[a-z-]+\/[a-z-]+\/[^/]+$/;

/** Commits and releases read from the app checkout `repo`. A found answer is kept, a missing one is asked again. */
export function releases(repo = APP_DIR) {
  const kept = new Map<string, string>();
  const keep = (key: string, read: () => string | undefined) => {
    const value = kept.get(key) ?? read();
    if (value) kept.set(key, value);
    return value;
  };
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    } catch {
      return undefined;
    }
  };
  // The reflog, newest first. shortcut: git drops entries after 90 days; the scheduler saves the commit of every new evaluation.
  const headAt = (seconds: number) => git('reflog', 'show', '--date=unix', '--format=%H %gd', 'HEAD')?.split('\n')
    .map((line) => /^([0-9a-f]+) HEAD@\{(\d+)\}$/.exec(line)).find((entry) => entry && Number(entry[2]) <= seconds)?.[1];
  /** A browser run reports the instance's commit. An evaluation runs the checkout itself, so its commit is HEAD at its start. */
  const commitOf = ({ commit, casePath, startedAt }: Run) =>
    commit || !isEval(casePath) || !startedAt ? commit : keep(`at ${startedAt}`, () => headAt(Date.parse(startedAt) / 1000));
  /** v0.34.0-52-g7c723e59 is 52 commits after v0.34.0; a commit the checkout does not have stays a short hash. */
  const releaseOf = (run: Run) => {
    const commit = commitOf(run);
    if (!commit || !COMMIT.test(commit)) return undefined;
    return keep(commit, () => git('describe', '--tags', '--long', commit)) ?? commit.slice(0, 10);
  };
  return { commitOf, releaseOf };
}

export const runTags = (run: Run, release: string | undefined, area: string | undefined) => {
  const [, tag, after, commit] = /^(.+)-(\d+)-g([0-9a-f]+)$/.exec(release ?? '') ?? [];
  const ended = run.status !== 'queued' && run.status !== 'running';
  const label = tag ? (after === '0' ? tag : `${tag} +${after}`) : release;
  return html`<div class="run-tags">${label
    ? html`<span class="tag release" title="${tag ? `${after} commituri după ${tag}, commit ${commit}` : 'Commit fără release cunoscut'}">${label}</span>`
    : ended && html`<span class="tag" title="Rularea nu a salvat versiunea aplicației">release necunoscut</span>`}${area && html`<span class="tag" title="Pack / cub / acțiune">${area.split('/').join(' / ')}</span>`}</div>`;
};
