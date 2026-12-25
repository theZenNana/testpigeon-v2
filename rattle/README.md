# Rattle in TestPigeon 2

Rattle decides, TypeScript observes and executes. Everything here is compiled with `proved = True`, with no axioms and no unconfined code. The console calls one binary, `tp2_core`, through `console/rattle.ts`. If the binary is missing, has another digest or replies wrongly, the call throws. There is no TypeScript fallback.

Everything starts from `rattle/run`.

## Layout

| Path | Contents |
|---|---|
| `core/` | the binary: `main.rt` reads and writes, `respond.rt` picks the operation, `proofs/Guarantee.antt` fixes the guarantee of the machine code |
| `rules/00-wire/` | the protocol: little-endian numbers, strings, optional fields, lists, and round-trip lemmas |
| `rules/01-calificare/tp2_model/` | models, decisions, proofs, verdicts |
| `rules/01-calificare/tp2_qualify/` | stages, launch, card: rules only, no bytes |
| `rules/01-calificare/tp2_qualify_wire/` | operations 1-12: reads the records, calls the rules, writes the replies |
| `rules/NN-*/tests/` | reference vectors and mutations |
| `core/manifest.sha256` | digest of the binary the console accepts |
| `core/mutations.tsv` | what killed each mutation in the last run |
| `tools/` | linter, gate, mutations, oracle, PR boundary |
| `bin/` | binary installed by the gate, not tracked in Git |

In a crate, `src/` is the code, `specs/` is the promise, `lemmas/` holds the laws proved about the promise, and `proofs/` ties the code to it. `specs/` write the values (thresholds, model names) themselves and do not take them from the code; otherwise a mistake in the code would also change the promise. A `src/` stays under 800 lines. The limit is 1,000; above it the crate is split.

## Rule index

| Rule | Op | File | Callers in `console/` |
|---|---|---|---|
| `ping`, echoes the bytes | 0 | `core/src/respond.rt` | tests |
| What kind of model a name is | 1 | `tp2_model/src/names.rt` | `models.ts` |
| Which models a case may run and which one it runs with | 2 | `tp2_model/src/offer.rt` | `models.ts` |
| Whether the saved Gemini decision still holds | 3 | `tp2_model/src/decision.rt` | `stage-proof.ts` |
| What does not match in a stage proof | 4 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Whether the report has only Opus checks | 5 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Last verdict of each model and the review state | 6 | `tp2_model/src/review.rt` | `store.ts` |
| Next stage, card and models of a case | 7 | `tp2_qualify/src/stages.rt`, `card.rt` | `store.ts`, `scenario-page.ts`, `models.ts`, `http.ts` |
| Why a run cannot be queued | 8 | `tp2_qualify/src/launch.rt` | `store.ts`, `http.ts` |
| What runs after a stage of a chain | 9 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Two active runs on the same case collide | 10 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Model stage of the next step | 11 | `tp2_qualify/src/stages.rt` | `store.ts` |
| A run without a stage takes the saved model | 12 | `tp2_qualify/src/launch.rt` | `store.ts` |

The fields of each request are in the encoder with the same op code in `console/rattle.ts` and in `tp2_qualify_wire/specs/Read.antt`. Refusal texts, HTML, SQL and file reading stay in TypeScript.

## Transitional: what TypeScript still decides, and until when

- `GEMINI_THRESHOLD` in `console/models.ts`, used by `nodes/triage.ts`: the score is compared with 0.5 when the Opus verdict is requested. Rattle then checks the saved decision with the same threshold. Moves to Rattle in slice 8 (B8).
- The `invitation` and `archived` flags of operation 7, and the check of an invitation run in `store.ts`: move in slice 3 (B3). Until then the rule takes them on trust.
- `e2eReady` in `console/mcp-client.ts`: the MCP client only sees the catalog received over HTTP, so it recomputes from `playwright` and `next` what operation 7 already says. Moves in slice 4 (B4). The console itself, `http.ts` included, takes `e2eReady` from Rattle.

## Properties proved separately

In `tp2_qualify/specs/Properties.antt`:

- `complete_is_ordered` and `complete_state_is_ordered`: a complete case passed its stages in order.
- `bad_date_is_not_complete` and `bad_e2e_date_is_not_complete`: a missing or invalid date does not complete the case.
- `newer_failure_returns_to_large`: a newer failure at the large stage sends the case back to it.
- `stage_model_is_offered`: the model chosen for a stage is one of the offered ones.

`lemmas/Laws.antt` in each crate fixes the boundaries: 0.5 is already enough for Gemini, the value just below requires Opus, -0 is 0, operation 13 does not exist.

## Protocol

A frame is `[length u32][number u64][operation u8][payload]`, little-endian, and the length counts everything after it. The payload of operations 1-12 is `[count u32][records]`. A string is prefixed by its u32 length, an optional field by a 0 or 1 flag, a list by its element count. A score travels as IEEE-754 bits.

The program answers frames until input closes. It exits with 0 on a clean end, 1 on an interrupted read or write, and 2 on a refused request: over 8 MiB, unknown operation, malformed record, trailing bytes. `core/specs/Lib.antt` states exactly what was read and written in each case, and the proof holds on the machine code.

The console starts one process per call, because calls made inside SQLite transactions are synchronous. A call takes at most one second, including the second attempt. A field of a type other than the expected one throws and is not converted. Cached replies have the binary's digest in their key.

## Reference vectors and mutations

`rules/01-calificare/tests/vectors.jsonl` holds 2711 answers given by the old TypeScript rules, produced by `generate.ts` before they were deleted. They are not regenerated from the current code. `console/rattle-vectors.test.ts` compares them with the binary.

There are two kinds of mutation. A `*.diff` breaks a file in `src/` and must fail at proof time, with the name given in `# expect:`. A `*.pair.diff` breaks the code and the specification the same way, so the proof passes and only the vectors can stop it. Every rule file has at least one simple mutation.

The console and its tests need `rattle/bin/` and `bwrap`. On a fresh checkout run `rattle/run gate` first.

## Commands

```sh
rattle/run lint                                           # rules L01-L12
rattle/run lint --self                                    # the linter checks itself
rattle/run dev //rules/00-wire:tp2_wire.dev --only word   # proof of one function, under a second
rattle/run test                                           # native tests on the proved machine code
rattle/run build                                          # the proved, O3 //core:tp2_core
rattle/run oracle                                         # vectors and protocol tests on the built binary, in bwrap
rattle/run mutate                                         # all mutations, then core/mutations.tsv
rattle/run gate                                           # full gate in 7 steps, the only command that installs
rattle/run gate --cold                                    # same, with proofs rerun and named from the Bazel log
rattle/run check-pr --base=<ref> [--head=<ref>] [--mode=auto|promise|impl]
rattle/run shutdown                                       # stops the Bazel server
```

The gate copies the candidate into a private, read-only directory and compares it with the verdict. Mutations, vectors and protocol tests run against that copy. Only then does it install into `bin/` and write `core/manifest.sha256`.

Do not call Bazel directly. `rattle/tools/b` keeps a single server and logs timings to `~/.cache/testpigeon2-metrics/runs.jsonl`.

## One PR, one kind of change

`rattle/run check-pr --base=<ref>` judges commits and picks the mode from the changed files:

- **Logic** (`promise`): touches `specs/`, `lemmas/` or `tests/`. The domains with changed logic are exactly those with changed tests, and nothing from the console is included.
- **Implementation** (`impl`): console, function bodies and proofs. Signatures, contracts and reference tests stay. So do `src/lib.rt` under `rules/`, `console/rattle.test.ts` and `console/rattle-vectors.test.ts`, which compare the binary with the vectors.

A change that needs both goes in two PRs, `promise` first. Neither mode accepts deleted reference tests, fewer vectors, or changes in `tools/`, `core/src/main.rt`, `.bazelrc` and `.github/`. The maintainer integrates those by hand. In CI the judge comes from the base branch. Whether the check is required for merge depends on repository settings, not on these files.

## Setting up a new machine

The gate expects the Rattle checkout in `~/.cache/rattle-dovezi/rattle` and Bazel at `~/.cache/rattle-dovezi-rust/bazel` (or `BAZEL`). It verifies the revision and both binaries by digest; the pinned values are in `tools/gate.sh`.

`tools/user.bazelrc` is not tracked in Git. Write it with the machine's paths:

```
common --override_module=rattle=<Rattle checkout>
build --disk_cache=<a directory used only by testpigeon2>
build --jobs=2
build --local_resources=cpu=4
build --local_resources=memory=16000
```

Bazel downloads nothing, so `~/.cache/testpigeon2-bazel/cache/repos` has to be populated once. Do not put a `user.bazelrc` in the Rattle checkout: the gate refuses it.

## Probe B6, removed from the tree

Commit `733abbb` contains `rules/06-sonda`: redaction of two secret shapes, URL and `key=value`, proved in 18 total functions. The laws `no_credentials_left`, `every_value_is_redacted` and `pairs_kept` hold. Order matters: URL then `key=value` leaves traces in 6,809 of 1,000,000 generated cases, while URL, `key=value`, URL leaves none. The crate was not linked into `core`, so L05 refused it. It is to be picked up from Git in slice 6.

## Conventions

- Above every rule, a comment in Romanian says when it applies and what it yields.
- If a proof fails, fix the code or the proof. Do not weaken `ensures` and do not add `requires`.
- `# expect:` names the proof: `has goals` next to the function name, or the equality with `expected type.*◌≡◌`. A bare `expected type` is refused.
- A crate has a single `#[test]`, for the link with the machine code. The rest is proof, vectors and mutations.
