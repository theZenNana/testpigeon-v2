# <img src="console/mark.svg" width="40" height="40" alt=""> TestPigeon 2

TestPigeon 2 runs browser scenarios from a local web console and keeps steps, screenshots, video and verdicts in SQLite. Browser automation uses [Midscene.js](https://github.com/web-infra-dev/midscene) and Playwright. The UI is in Romanian.

The qualification decisions (which stage runs next, which models a case can use, whether a run may be queued) are written in Rattle and compiled with `proved = True`. TypeScript reads, validates, encodes and executes. See [rattle/README.md](rattle/README.md).

## Requirements

- Linux x86-64 with Bubblewrap (`bwrap`) and unprivileged user namespaces.
- Node.js 24 or newer and pnpm 10.
- Chromium for Playwright.
- To build the Rattle program: the [Rattle toolchain](#rattle-program), `jq`, `python3` and binutils (`readelf`).

## Quick start

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec playwright install chromium
rattle/run gate                        # proves, tests and installs rattle/bin/<sha256>/tp2_core
pnpm check
MSQA_PACK="$PWD/packs/demo" pnpm console
```

Open <http://127.0.0.1:7419/cases> and press **Rulează** (run) on the demo case. The result appears under **Rulări** (runs). The guide page is at <http://127.0.0.1:7419/guide>.

`rattle/run gate` comes first because `rattle/bin/` is not tracked in Git, and the console and its tests fail without it.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MSQA_PORT` | `7419` | Console port on `127.0.0.1`. Reports are served on `127.0.0.2`, same port. |
| `MSQA_DIR` | `~/.local/share/testpigeon2` | State directory with the SQLite history, run media and reports. |
| `MSQA_PACK` | | Directory of the scenario pack. |
| `MSQA_LAN` | off | `1` opens the LAN gateway on port `7418`. |
| `MSQA_OFFLINE` | off | `1` skips model discovery and site configuration. Used by tests. |

One console coordinates one state directory. A second start on the same directory fails on the lock. Give every console its own `MSQA_DIR` and `MSQA_PORT`.

## Scenario packs

Scenarios live in a pack, separate from the engine. The standalone demo pack is `packs/demo`. A pack is a directory with:

- `midscene.config.ts`, the Midscene project. It is the only pack file the engine imports.
- `cases/`, the YAML scenarios. Case paths in the history are relative to the pack.
- `nodes/`, optional pack-specific steps and their tests.
- `areas.json` and `categories.json`, optional grouping in the console.

A pack may also export `localTests` from `midscene.config.ts`: scenarios written in TypeScript, listed as `cases/local/<slug>.ts` and run with Playwright on the local target, without a model.

```ts
import type { PackLocalCase } from '../../console/pack.ts';

export const localTests: PackLocalCase[] = [{
  slug: 'welcome',
  title: 'The welcome page greets the visitor',
  tags: ['zona:Local', 'grup:Pages'], // optional
  timeoutMs: 60_000, // optional, 1000 to 300000, default 120000
  revision: '1', // optional, change it when code that run calls changes
  async run(page, step) {
    await step('The greeting is shown', async () => {
      await page.setContent('<h1>Welcome</h1>');
      await page.getByRole('heading', { name: 'Welcome' }).waitFor();
    });
  },
}];
```

Each run is a separate process with its own browser. It passes only with at least one step, every step passed, a screenshot of each and the film. The console reads the pack once, so restart it after changing a local case.

Point `MSQA_PACK` at another directory to use your own pack. Pack code runs as the current user, so load only packs you trust. A `.env` file in the pack or at the repository root stops runs.

## Stages

A case directly under `cases/` is validated when its current YAML has passed these stages in order:

1. **Large model.** Midscene on a model from the large class.
2. **Small model.** Midscene on a model from the small class, started after stage 1 finished.
3. **E2E.** Plain Playwright Test, only for deterministic cases (no AI actions), started after stage 2 finished.

Editing the YAML restarts the stages. Cases in subdirectories have no stages. AI reviews of failed runs never change the test verdict.

## MCP

`pnpm mcp` starts a stdio MCP server that talks to the running console on `MSQA_PORT`. It lists eligible cases (`midscene_cases`), queues runs (`midscene_run`), reports progress (`midscene_status`) and reads or annotates case reviews (`midscene_case_review`, `midscene_case_correction`). Rules are changed only in the console.

## Rattle program

The console starts one program, `rattle/bin/<sha256>/tp2_core`, inside `bwrap` with no network and no environment. It checks the binary's SHA-256 against `rattle/core/manifest.sha256`. A missing binary, a wrong digest or a bad reply raises an error. There is no TypeScript fallback.

`rattle/run gate` is the only command that installs the binary. It expects:

- a clean Rattle checkout at revision `3237c1496bb7566637d2bacf51c67d8c984d4e56` in `UNICORN_RATTLE_DIR`, with `build/rattle` built;
- Bazel, of the version in `rattle/.bazelversion`, in `BAZEL`;
- the external repositories in `UNICORN_REPO_CACHE` (see [rattle/README.md](rattle/README.md#setting-up-a-new-machine)).

The gate checks both binaries and the revision by digest.

## Checks

```sh
pnpm check          # lint, types, case validation, offline tests
rattle/run gate     # proofs, native tests, mutations, oracle, install
git diff --check
```

`pnpm test` runs real scenarios from the pack and may write to the application under test. Run it only on purpose.

## Contributing

See [AGENTS.md](AGENTS.md).
