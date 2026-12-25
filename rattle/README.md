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
| `rules/02-queue/tp2_queue/` | the queue: admission, recordings, claims, the end of a run, batches, archiving |
| `rules/02-queue/tp2_notes/` | what people and models write: saved choices, notes, corrections, reviews |
| `rules/02-queue/tp2_history/` | the history: tabs, zones, slow runs, counters, pages |
| `rules/02-queue/tp2_queue_wire/` | operations 13-27, and the batches of 13-36 |
| `rules/02-queue/tp2_history_wire/` | operations 28-36: reads the records, calls the rules, writes the replies |
| `rules/03-catalog/tp2_paths/` | names and paths: cases, areas, invitations, site, releases, installer |
| `rules/03-catalog/tp2_plan/` | the catalog: zones and groups, Playwright plan, recordings |
| `rules/03-catalog/tp2_forms/` | the forms of the cases page: moves, corrections, marks |
| `rules/03-catalog/tp2_paths_wire/` | operations 37-45: reads the records, calls the rules, writes the replies |
| `rules/03-catalog/tp2_catalog_wire/` | operations 46-58, and the batches of 37-58 |
| `rules/04-admit/tp2_admit/` | the fields every form shares, and a launch: its form, each case, all the cases together; also why a case is not exported |
| `rules/04-admit/tp2_actions/` | the runs of a launch against the store, then the other forms: reruns, unblocking, archiving, cancelling, reviews, settings, the rule of a case |
| `rules/04-admit/tp2_select/` | the MCP client: pages of cases, selection, the start of a batch |
| `rules/04-admit/tp2_select_wire/` | operations 71-77: reads the records, calls the rules, writes the replies |
| `rules/04-admit/tp2_actions_wire/` | operations 63-70: reads the records, calls the rules, writes the replies |
| `rules/04-admit/tp2_admit_wire/` | operations 59-62, and the batches of 59-77 |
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
| Two active runs on the same case collide | 10 | `tp2_qualify/src/launch.rt` | none; operation 14 applies the rule |
| Model stage of the next step | 11 | `tp2_qualify/src/stages.rt` | `store.ts` |
| A run without a stage takes the saved model | 12 | `tp2_qualify/src/launch.rt` | none; operation 14 applies the rule |
| What a status word says: ended, finished, failed, answered | 13 | `tp2_queue/src/status.rt` | `store.ts`, `scenarios.ts` |
| Who reviews a case's new runs, and the first run of a batch that stays out | 14 | `tp2_queue/src/admission.rt` | `store.ts` |
| Why a recording does not start | 15 | `tp2_queue/src/recording.rt` | `store.ts` |
| Which run a free target takes | 16 | `tp2_queue/src/claim.rt` | `store.ts` |
| What the end of a run changes | 17 | `tp2_queue/src/ending.rt` | `store.ts` |
| The runs of a batch and what cancelling does to each | 18 | `tp2_queue/src/batches.rt` | `store.ts` |
| Which blocks a form lifts | 19 | `tp2_queue/src/claim.rt` | `store.ts` |
| Which runs can be archived, one by one and all together | 20 | `tp2_queue/src/batches.rt` | `store.ts` |
| Why saved choices of models and reviewers are refused | 21 | `tp2_notes/src/choices.rt` | `store.ts` |
| Why a note on a run is refused | 22 | `tp2_notes/src/notes.rt` | `store.ts` |
| Whether a request for reviews holds, and which reviews are due | 23 | `tp2_notes/src/requests.rt` | `store.ts` |
| Why the end of a review is refused | 24 | `tp2_notes/src/notes.rt` | `store.ts` |
| The one retry of a mandatory reviewer | 25 | `tp2_notes/src/requests.rt` | `store.ts` |
| Why a correction is refused | 26 | `tp2_notes/src/notes.rt` | `scenarios.ts` |
| Whether a trace id is a UUID | 27 | `tp2_model/src/names.rt` | `reviews.ts` |
| How long a broken run took | 28 | `tp2_queue/src/schedule.rt` | `scheduler.ts` |
| When to index again, and the local target | 29 | `tp2_queue/src/schedule.rt` | `scheduler.ts` |
| Which tab a link opens and which cases it shows | 30 | `tp2_history/src/place.rt` | `store.ts` |
| Whether a zone fits the filter | 31 | `tp2_history/src/place.rt` | `store.ts`, `views.ts` |
| Whether a run is too slow | 32 | `tp2_history/src/slow.rt` | `store.ts`, `views.ts` |
| The counters, pages and runs of the history | 33 | `tp2_history/src/page.rt` | `store.ts` |
| In which totals a run counts | 34 | `tp2_history/src/place.rt` | `store.ts` |
| The pages of a long history, and what each lot of it puts on the page | 35 | `tp2_history/src/lots.rt` | `store.ts` |
| Which runs of one lot are on the page | 36 | `tp2_history/src/page.rt` | `store.ts` |
| What a text is as the path of a case, and whether it is an area | 37 | `tp2_paths/src/identifiers.rt` | `catalog.ts`, `categories.ts`, `playwright-plan.ts`, `result.ts`, `run-tags.ts`, `scripts/validate-cases.ts` |
| Which local scenario a path is, with its pages and its group | 38 | `tp2_paths/src/invitations.rt` | `invitations.ts`, `categories.ts` |
| Whether the site configuration holds | 39 | `tp2_paths/src/site.rt` | `site.ts` |
| The short form of a commit | 40 | `tp2_paths/src/releases.rt` | `run-tags.ts` |
| The parts of a name given by `git describe` | 41 | `tp2_paths/src/releases.rt` | `run-tags.ts` |
| The commit a checkout was on at a moment | 42 | `tp2_paths/src/releases.rt` | `run-tags.ts` |
| The options of the installer | 43 | `tp2_paths/src/install.rt` | `scripts/install.ts` |
| Why a Git ref is refused | 44 | `tp2_paths/src/install.rt` | `scripts/install.ts` |
| The folder of a release | 45 | `tp2_paths/src/install.rt` | `scripts/install.ts` |
| Zone and group of a case, and whether it is archived | 46 | `tp2_plan/src/placement.rt` | `categories.ts` |
| The order of two zones | 47 | `tp2_plan/src/order.rt` | `categories.ts` |
| The order of two groups | 48 | `tp2_plan/src/order.rt` | `categories.ts` |
| Whether a YAML file is a Playwright plan | 49 | `tp2_plan/src/plan.rt` | `playwright-plan.ts` |
| Which node a step names and how its input is written | 50 | `tp2_plan/src/plan.rt` | `playwright-plan.ts` |
| Why no spec file is written | 51 | `tp2_plan/src/plan.rt` | `playwright-plan.ts` |
| Whether an address still holds a `${` | 52 | `tp2_plan/src/variables.rt` | `catalog.ts`, `scripts/validate-cases.ts` |
| Why the names of a recording are refused | 53 | `tp2_plan/src/recording.rt` | `record-create.ts` |
| Why a recording is not published | 54 | `tp2_plan/src/recording.rt` | `record-create.ts` |
| Whether cases may be moved, and to which place | 55 | `tp2_forms/src/forms.rt` | `http.ts` |
| Who sends a correction | 56 | `tp2_forms/src/forms.rt` | `http.ts` |
| Why the form of a correction is refused | 57 | `tp2_forms/src/forms.rt` | `http.ts` |
| Whether a case may be marked, and the page to go back to | 58 | `tp2_forms/src/forms.rt` | `http.ts` |
| Why a launch form is refused, and how its cases run | 59 | `tp2_admit/src/form.rt` | `http.ts` |
| Why a case of the form does not start, or its stage and models | 60 | `tp2_admit/src/case.rt` | `http.ts` |
| Why the cases of the form do not start together, and whether they check the database | 61 | `tp2_admit/src/lot.rt` | `http.ts` |
| Whether the form was already sent, and what stops the queue | 62 | `tp2_actions/src/queue.rt` | `http.ts` |
| Whether a run can be started again from its page | 63 | `tp2_actions/src/actions.rt` | `http.ts` |
| Why the Playwright test of a case is not exported | 64 | `tp2_admit/src/case.rt` | `http.ts` |
| Why the form that lifts a block is refused | 65 | `tp2_actions/src/actions.rt` | `http.ts` |
| Whether the key of the archive form holds | 66 | `tp2_actions/src/actions.rt` | `http.ts` |
| Whether the cancel form names one batch | 67 | `tp2_actions/src/actions.rt` | `http.ts` |
| Why a request for reviews is refused, and the page to go back to | 68 | `tp2_actions/src/actions.rt` | `http.ts` |
| Why the settings are refused, and what they save | 69 | `tp2_actions/src/settings.rt` | `http.ts` |
| Why the rule of a case is refused, and what it saves | 70 | `tp2_actions/src/settings.rt` | `http.ts` |
| Why a page of the catalog or of a batch is not asked for | 71 | `tp2_select/src/batch.rt` | `mcp-client.ts` |
| Why a batch is refused before the console is asked | 72 | `tp2_select/src/batch.rt` | `mcp-client.ts` |
| The cases of one page of the catalog | 73 | `tp2_select/src/listing.rt` | `mcp-client.ts` |
| Which cases a selection starts | 74 | `tp2_select/src/selection.rt` | `mcp-client.ts` |
| The model a batch is sent with | 75 | `tp2_select/src/batch.rt` | `mcp-client.ts` |
| The model a saved batch reports | 76 | `tp2_select/src/batch.rt` | `mcp-client.ts` |
| What an HTTP status of the console means | 77 | `tp2_select/src/batch.rt` | `mcp-client.ts` |

The fields of each request are in the encoder with the same op code in `console/rattle.ts` and in `specs/Read.antt` of the crate that reads it: `tp2_qualify_wire`, `tp2_queue_wire`, `tp2_history_wire`, `tp2_paths_wire`, `tp2_catalog_wire`, `tp2_admit_wire`, `tp2_actions_wire` or `tp2_select_wire`. Refusal texts, HTML, SQL and file reading stay in TypeScript.

## Transitional: what TypeScript still decides, and until when

- `GEMINI_THRESHOLD` in `console/models.ts`, used by `nodes/triage.ts`: the score is compared with 0.5 when the Opus verdict is requested. Rattle then checks the saved decision with the same threshold. Moves to Rattle in slice 8 (B8).
- The `invitation` and `archived` flags of operation 7, and the `invitation` flag of operations 14 and 26, are answers of operations 38 and 46. TypeScript only carries them from one call to the next, and the rules that receive them do not check them again. No slice is planned for this.
- What a scenario of `invitations.ts` reports, `result()` with its checkpoints: moves in slice 7 (B7). Its titles, its test files and the names of its workers are tables in TypeScript, picked by the answer of operation 38.
- YAML is parsed in TypeScript. Operations 49 and 50 receive an outline: the keys, the number of cases and the text of every string. The schema of each node is checked in TypeScript after operation 50. No slice is planned for them.
- The free text search of `listCases` in `console/mcp-client.ts`: Rattle has no Romanian lower case, so TypeScript says which cases hold the text and operation 73 receives a flag for each. No slice is planned for it.
- The `archived` and `useless` flags of operation 60 and the `valid` and `saved` flags of operation 70 come from the store, from operation 46 and from the YAML check. The rules that receive them do not check them again. No slice is planned for this.
- Three choices of `startBatch` in `console/mcp-client.ts`. `!info.target` refuses the batch when the console has no test target, before operations 74 and 75. `playwright ? []` gives operation 75 no cases for `engine: playwright`, which runs without a model, so it answers `auto`. `verifyDb ?? true` is the adapter's default: the form it posts always says whether the database is checked, and operation 59 reads that as a choice. No slice is planned for them.
- `!way.every || !answer.flaw` in `submit` of `console/http.ts`: with `playwrightAll=1` TypeScript leaves out the cases to which operation 60 gave a flaw, and operation 61 receives only the ready ones. Cases named in the form all go to operation 61 with their flaws, and it refuses them. No slice is planned for it.
- `askQuestion` in `console/rattle.ts` sends an offset that is not a safe integer (a fraction, `NaN`, 2^53 or more) to operation 71 as a missing one, `None`, because the protocol cannot carry it. The refusal itself comes from Rattle, which accepts no missing offset. No slice is planned for it.

The decoders decide nothing, but they refuse a reply that the rules cannot give. In `console/rattle.ts`, operations 69 and 70 throw when a form is accepted without a choice of reviewers, and operation 73 throws when a place is outside the catalog it was asked about. `console/rattle-replies.test.ts` hands them such replies.

- SQL still holds the storage, the `BEGIN IMMEDIATE` locks and the indexes. It narrows the rows a rule reads by status, target, model, case and archive; a test in `console/rattle-vectors.test.ts` compares the narrowed claims and batches with the rules on every row. The free text search (`q`, with the Romanian `fold()`) and the model and target filters of the history stay in SQL and are covered by the `listRuns` vectors.
- Five queries in `store.ts` change a row directly by its status: a run saves its end only while it is `running` (`finishRunning`), the oldest queued review is claimed, a running review ends, and after a restart running runs and running reviews are interrupted. The unique index `runs_target_busy` also refuses a second busy run on a target. The `queue`, `finishReview` and `beginRecording` vectors cover them. No slice is planned for them.
- Three small checks around the calls. `isStaged` in `enqueue` picks the runs whose case history is read before operation 14. `finishReview` asks operation 25 about a retry only when the review ended with `error`. `scheduler.ts` asks the store for 20 finished runs at a time, the same number as `LOT` in `tp2_queue/src/schedule.rt`, which operation 29 compares with; change both together. No slice is planned for them.
- `views.ts` compares the chosen zone with the name of the archive to pick the list it shows. Which case is in the archive is the answer of operation 46. No slice is planned for it.

## Properties proved separately

In `tp2_qualify/specs/Properties.antt`:

- `complete_is_ordered` and `complete_state_is_ordered`: a complete case passed its stages in order.
- `bad_date_is_not_complete` and `bad_e2e_date_is_not_complete`: a missing or invalid date does not complete the case.
- `newer_failure_returns_to_large`: a newer failure at the large stage sends the case back to it.
- `stage_model_is_offered`: the model chosen for a stage is one of the offered ones.

`lemmas/Laws.antt` in each crate fixes the boundaries: 0.5 is already enough for Gemini, the value just below requires Opus, -0 is 0, operation 78 does not exist. Those of `02-queue` also say that a held target takes no run, a cancelled run never goes on, a second error of a reviewer stays, an evaluation is never too slow, every run is on one of the two tabs, a page lists at most 50 runs, and a history cut into lots counts and lists the same runs as the whole one. Those of `03-catalog` say that `..` is never in the path of a case, a ref never starts with `-`, a case that a person moved stays there, a step without a node never runs, and a recording without steps publishes nothing. Those of `04-admit` say that a program never chooses a mode, a case missing from the catalog never starts, a used request never queues again, a selection of everything leaves the archive out, and a case without a model stops its batch.

## Protocol

A frame is `[length u32][number u64][operation u8][payload]`, little-endian, and the length counts everything after it. The payload of operations 1-77 is `[count u32][records]`. A string is prefixed by its u32 length, an optional field by a 0 or 1 flag, a list by its element count. A score, or the second of a video, travels as IEEE-754 bits. Durations and moments are signed 64-bit milliseconds.

The program answers frames until input closes. It exits with 0 on a clean end, 1 on an interrupted read or write, and 2 on a refused request: over 8 MiB, unknown operation, malformed record, trailing bytes. `core/specs/Lib.antt` states exactly what was read and written in each case, and the proof holds on the machine code.

The console keeps a persistent `bwrap` child inside a dedicated Worker thread (`console/rattle-transport.ts` and `console/rattle-worker.ts`), exposing a synchronous API via `SharedArrayBuffer` and `Atomics.wait` for calls made inside SQLite transactions. The Worker verifies the binary SHA-256 against `core/manifest.sha256` (refusing symlinks), blocks re-entrant calls, enforces the 8 MiB frame limit and 64 MiB batch limit, tears down the entire process group on timeout (1 second budget) or crash so SQLite transactions roll back cleanly, and unrefs itself for clean process exit. Pre-warming runs before `BEGIN IMMEDIATE`. Cached replies are deeply frozen across two generations and keyed by the binary digest; unexpected field types and non-safe integers throw instead of converting.

Two counters tell replies apart. The number in the frame (`req_id`) is one counter for the whole console process: it grows by one with each frame and does not restart with a new program, so a late reply never carries the number of a later request. A reply with another number or operation throws. The generation counts the programs. Each one gets its own Worker and its own pair of `SharedArrayBuffer`s, one for control and one for the frame, so an old Worker cannot write into the memory of the new one. The Worker stamps its generation in the control memory, and the main thread refuses a reply with another stamp.

A history over 4 MiB of request does not go in one frame. `askPage` cuts it into lots of at most 4 MiB. Operation 33 counts each lot, operation 35 takes those counts and says how many runs to skip and to list in each lot, and operation 36 lists them. TypeScript only adds the counters and turns a place in a lot into a place in the history. A shorter history takes one call, operation 33.

## Reference vectors and mutations

`rules/01-calificare/tests/vectors.jsonl` holds 2711 answers given by the old TypeScript rules, produced by `generate.ts` before they were deleted. `rules/02-queue/tests/vectors.jsonl` holds another 2148, from the console at commit `e736e80`, and `rules/03-catalog/tests/vectors.jsonl` another 2429, from commit `bb5bbe6`, and `rules/04-admit/tests/vectors.jsonl` another 3001, from commit `f2fef83`. No file is regenerated from the current code. `console/rattle-vectors.test.ts` compares them with the binary. The `replay.ts` of `02-queue`, `03-catalog` and `04-admit` plays an input on the console, the same way for the generator and for the test.

There are two kinds of mutation. A `*.diff` breaks a file in `src/` and must fail at proof time, with the name given in `# expect:`. A `*.pair.diff` breaks the code and the specification the same way, so the proof passes and only the vectors can stop it. Every rule file has at least one simple mutation.

The console, its tests, `scripts/install.ts` and `scripts/validate-cases.ts` need `rattle/bin/` and `bwrap`. On a fresh checkout run `rattle/run gate` first.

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
rattle/run shutdown                                       # stops the Bazel server of the default output base
```

The gate generates its own controlled bazelrc (`--nosystem_rc --nohome_rc --noworkspace_rc`). Before it starts Bazel for the first time, it checks the revision and the files of the Rattle checkout and the digests of both binaries. Before it builds, it checks that the build graph takes nothing from `pachete/` in that checkout and only `build/rattle` from its `build/`, the two directories that are not compared with Git. It then copies the candidate into a private read-only directory, and compares it with the verdict. Parallel mutation workers (`w0..w3` on isolated CoW copies, leaving the live working tree untouched), reference vectors, and protocol tests run against that copy. Only then does the gate install content-addressed into `bin/<sha>/tp2_core` (plus `bin/tp2_core`) and replace `core/manifest.sha256`, written first under a new name with an exclusive open. Under `--cold`, the gate requires a clean Git tree and asserts from Bazel's execution log that `RattleContracts`, `RattleTyping`, `RattleTheorem`, and `RattleVerdict` (including test harnesses) ran in `linux-sandbox` with `cacheHit=false` and zero `RattleTake` actions.

Do not call Bazel directly. `rattle/tools/b` runs one command at a time for each output base, and Bazel keeps one server for each. The gate, the build and the tests share the server of the default output base. The mutation workers `w0..w3` each have their own, in `~/.cache/testpigeon2-mutate/w0..w3/base`, next to their copies of the tree; those servers end after a minute without work. A `mutate` that fails waits for all four workers. One that is interrupted ends their process groups, Bazel clients included. `rattle/run shutdown` stops only the default server. `tools/b` logs timings to `~/.cache/testpigeon2-metrics/runs.jsonl` (override cache paths with `TP2_CACHE_DIR`, `TP2_BAZEL_ROOT`, `TP2_DISK_CACHE`, `TP2_REPO_CACHE`).

## One PR, one kind of change

`rattle/run check-pr --base=<ref>` judges the committed `--head` tree via `git archive` (never the dirty working tree) and picks the mode from the changed files:

- **Logic** (`promise`): touches `specs/`, `lemmas/` or `tests/`. The domains with changed logic are exactly those with changed tests, nothing from the console is included, and canonical `(rule, input)` identities in `vectors.jsonl` cannot shrink relative to `git merge-base`. The check prints each vector that is new or has another `expected`, without refusing it; the PR explains them.
- **Implementation** (`impl`): console, function bodies and proofs. Signatures, contracts, crate attributes (`#![total]`, `#![never_panics]`), and reference tests stay. So do `src/lib.rt` and `proofs/Impls.antt` under `rules/`, `console/rattle-transport.ts`, `console/rattle-worker.ts`, every `console/rattle*.test.ts`, new ones included, `package.json`, and `scripts/check-pr.test.ts`.

A change that needs both goes in two PRs, `promise` first. Neither mode accepts symlinks, submodules, `.gitattributes` changes, deleted reference tests, dropped vector identities, or changes in `tools/`, `core/src/main.rt`, `core/manifest.sha256`, `.bazelrc` and `.github/`. The maintainer integrates those by hand, and takes the manifest from a run of the gate. In CI the judge comes from the base branch. Whether the check is required for merge depends on repository settings, not on these files.

## Setting up a new machine

The gate expects the Rattle checkout in `~/.cache/rattle-dovezi/rattle` and Bazel at `~/.cache/rattle-dovezi-rust/bazel` (or `BAZEL`). It verifies the revision and both binaries by digest; the pinned values are in `tools/gate.sh`.

`tools/user.bazelrc` is not tracked in Git. Write it with only the allowed machine paths and job count:

```
common --override_module=rattle=<Rattle checkout>
build --disk_cache=<a directory used only by testpigeon2>
build --jobs=4
```

Bazel downloads nothing, so `~/.cache/testpigeon2-bazel/cache/repos` has to be populated once. Do not put a `user.bazelrc` in the Rattle checkout: the gate refuses it.

## Probe B6, removed from the tree

Commit `733abbb` contains `rules/06-sonda`: redaction of two secret shapes, URL and `key=value`, proved in 18 total functions. The laws `no_credentials_left`, `every_value_is_redacted` and `pairs_kept` hold. Order matters: URL then `key=value` leaves traces in 6,809 of 1,000,000 generated cases, while URL, `key=value`, URL leaves none. The crate was not linked into `core`, so L05 refused it. It is to be picked up from Git in slice 6.

## Conventions

- Above every rule, a comment in English says when it applies and what it yields. The rules of `01-calificare`, `run`, `tools/lint.ts` and `tools/oracle.sh` still have theirs in Romanian.
- In `rules/`, each equation of a public `ensures` has `result` alone on one side, or read through one function of `specs/`, and a call of `specs/` without `result` on the other (L07). A function that writes instead of returning says the same about `out.new`.
- If a proof fails, fix the code or the proof. Do not weaken `ensures` and do not add `requires`.
- `# expect:` names the proof: `has goals` next to the function name, or the equality with `expected type.*◌≡◌`. A bare `expected type` is refused.
- A crate has a single `#[test]`, for the link with the machine code. The rest is proof, vectors and mutations.
