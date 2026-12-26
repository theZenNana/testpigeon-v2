# TestPigeon 2

## Public repository hygiene

This repository is **PUBLIC**. Every commit and file is visible to anyone.

- Never commit personal names, personal emails, local user home paths (`/home/<user>`, `/Users/<user>`), private project or company names, private packs, real domains/IPs, credentials, API keys, or tokens.
- Keep `testpigeon2` 100% standalone. Only the generic `packs/demo` pack belongs in this repository.
- Write all documentation, code comments, and commit messages in English.
- Use the project git identity (`TestPigeon 2 <maintainers@example.invalid>`) for commits.
- Run `gitleaks git .` before pushing.

## Workflow

- Work on a branch. Every change reaches `main` through a pull request.
- Before a PR run:

```sh
pnpm check
rattle/run gate
git diff --check
```

- In the PR, say what was verified offline, what was simulated and what ran against a live application.
- The maintainer decides the merge. A version is tagged on the commit merged into `main`, after checks.
- Keep history, video, screenshots, credential files and SQLite databases out of Git.
- Keep personal names, local user paths and private hostnames out of the repository and commit messages.
- Do not add GitHub Actions workflows (`.github/workflows/`).

## Packs

- Scenarios and pack-specific steps live in a pack, `packs/demo` or the directory in `MSQA_PACK`, not in the engine.
- The engine (`console/`, `nodes/`, `scripts/`) imports a single pack file, `midscene.config.ts`, through `loadPack()`.
- `pnpm test` runs real scenarios and may write to the application under test. Run it only on request.
- Accept a case only with 100% of its steps passed and with evidence. A failure stays in the history as it happened; do not relabel it or promise that a rerun will pass.

## Rattle

Read [rattle/README.md](rattle/README.md) before touching `rattle/`.

- Decisions live in Rattle. TypeScript reads, validates, encodes and executes. There is no TypeScript fallback.
- Every target is `proved = True`. No axioms, no unproved builds, no unconfined code.
- When a proof or reference test fails, fix the implementation. Do not weaken `ensures`, add `requires`, delete tests or reduce vectors.
- Logic changes (`specs/`, `lemmas/`, `tests/`) happen only when the maintainer asks for them, in a PR separate from implementation changes. Check with `rattle/run check-pr --base=origin/main` on committed work.
- The files in `rattle/unicorn.lock` come from the kit and change only through `rattle/run kit-sync`. Those, `rattle/unicorn.config.json` and `.github/` are integrated by the maintainer.
- A new domain is generated from a `schema.json`, never written by hand: [rattle/README.md](rattle/README.md#the-kit).
- Do not call Bazel directly; use `rattle/run`.
