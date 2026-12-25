// The two kinds of tags of a run: the app release it ran on, and its area as pack/cube/action.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEval } from './categories.ts';
import { html } from './html.ts';
import { PACK } from './pack.ts';
import { askCommit, askHead, askLabels, askPaths } from './rattle.ts';
import type { Run } from './store.ts';

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url));

const AREAS = join(PACK, 'areas.json');
/** Case path to pack/cube/action, from the pack's areas.json; none without that file. A file of its own: a tag added in the
 * YAML would change its hash and restart its stages. */
export const areas = (): Record<string, string> => (existsSync(AREAS) ? JSON.parse(readFileSync(AREAS, 'utf8')) : {});
export const isArea = (text: string) => askPaths([text])[0].area;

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
  const headAt = (seconds: number) => {
    const entries = (git('reflog', 'show', '--date=unix', '--format=%H %gd', 'HEAD') ?? '').split('\n')
      .flatMap((line) => { const found = /^([0-9a-f]+) HEAD@\{(\d+)\}$/.exec(line); return found ? [{ commit: found[1], second: Number(found[2]) }] : []; });
    const at = askHead(entries.map(({ second }) => second), Number.isNaN(seconds) ? undefined : Math.floor(seconds));
    return at === undefined ? undefined : entries[at].commit;
  };
  /** A browser run reports the instance's commit. An evaluation runs the checkout itself, so its commit is HEAD at its start. */
  const commitOf = ({ commit, casePath, startedAt }: Run) =>
    commit || !isEval(casePath) || !startedAt ? commit : keep(`at ${startedAt}`, () => headAt(Date.parse(startedAt) / 1000));
  /** v0.34.0-52-g7c723e59 is 52 commits after v0.34.0; a commit the checkout does not have stays a short hash. */
  const releaseOf = (run: Run) => {
    const commit = commitOf(run);
    const short = commit && askCommit(commit);
    return short ? keep(commit, () => git('describe', '--tags', '--long', commit)) ?? short : undefined;
  };
  return { commitOf, releaseOf };
}

export const runTags = (run: Run, release: string | undefined, area: string | undefined) => {
  const [known] = askLabels(release ? [release] : []);
  const ended = run.status !== 'queued' && run.status !== 'running';
  const label = known ? (known.exact ? known.tag : `${known.tag} +${known.after}`) : release;
  return html`<div class="run-tags">${label
    ? html`<span class="tag release" title="${known ? `${known.after} commituri după ${known.tag}, commit ${known.commit}` : 'Commit fără release cunoscut'}">${label}</span>`
    : ended && html`<span class="tag" title="Rularea nu a salvat versiunea aplicației">release necunoscut</span>`}${area && html`<span class="tag" title="Pack / cub / acțiune">${area.split('/').join(' / ')}</span>`}</div>`;
};
