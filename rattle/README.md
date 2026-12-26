# Rattle in TestPigeon 2

Rattle decides, TypeScript observes and executes. Everything here is compiled with `proved = True`, with no axioms and no unconfined code. The console calls one binary, `tp2_core`, through `console/rattle.ts`. If the binary is missing, has another digest or replies wrongly, the call throws. There is no TypeScript fallback.

Everything starts from `rattle/run`.

## The kit

The tools, the transport and the sandbox come from `rattle-unicorn-kit` v2.2.0 and are not edited here.

| File | What it says |
|---|---|
| `unicorn.config.json` | the names and choices of this project: `binaryName`, `wireCrate`, `wirePath`, `header`, `transport`, `sandbox`, `consumerRoots`, `rattleRevision`, `legacyDomains`. `schemas/unicorn.config.schema.json` has every field |
| `unicorn.lock` | the kit commit and the digest of each of its files. `rattle/run kit-sync --check` refuses a file that was edited, added or removed; with `--kit <kit>` it also compares with the kit itself |

A new version of the kit comes only through `rattle/run kit-sync --kit <kit> --target <this directory>`.

`legacyDomains` lists the domains from before the kit: `01-calificare`, `02-queue`, `03-catalog` and `04-admit`. Their codecs and the router in `core/src/respond.rt` are written by hand, and lint rule L13 accepts that only for them. No domain is added to the list. A new one is generated:

1. `rattle/run scaffold domain --root <this directory> --id 05 --name <slug> --kind <n1|n2>` writes `rules/05-<slug>/`. Kind `n1` is a pure decision, `n2` a step of a state machine.
2. Describe the types and operations in its `schema.json`, then run `rattle/run gen-wire --out rules/05-<slug>/<slug>_wire rules/05-<slug>/schema.json`. It writes the codec, its proofs and `ts/codec.ts`.
3. Write the rules in `<slug>_model`, the only crate written by hand. `scaffold` puts `"model"` in `schema.json`, so `<slug>_dispatch` is generated too: after a change to the schema run `rattle/run gen-dispatch --root <this directory> --domain 05-<slug>`. `11-local` is made this way. Domains `05` to `10` split their rules across several crates, have no `"model"`, and keep a `<slug>_dispatch` written by hand.
4. Add the domain by hand to `core/src/respond.rt`, `core/specs/Lib.antt` and `core/BUILD.bazel`, next to the others. `rattle/run gen-dispatch` writes these three files only once `legacyDomains` is empty, and until then refuses to overwrite them.
5. In the console, `callOp(operations.<name>, input)` from `console/rattle-transport.ts` asks an operation of the generated `ts/codec.ts`.

## Layout

| Path | Contents |
|---|---|
| `core/` | the binary: `main.rt` reads and writes, `respond.rt` picks the domain and the operation, `proofs/Guarantee.antt` fixes the guarantee of the machine code |
| `rules/00-wire/` | the protocol: `lib.rt` and `codec.rt` are the kit's frame and field codecs with their round-trip lemmas, `cell.rt` has the helpers that only the legacy domains use |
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
| `rules/05-http/` | domain 5, ops 1-25 (`http_model`, `http_access`, `http_dispatch`, generated `http_wire`): HTTP gateway, LAN/local gates, session tokens, cookies, forms, ranges, page routing |
| `rules/06-redact/` | domain 6, ops 1-12 (`redact_text`, `redact_model`, `redact_evidence`, `redact_screen`, `redact_dispatch`, generated `redact_wire`): secret redaction (URLs, key=value, quoted values, control chars), path shortening, review opinions, screen capture policy |
| `rules/07-result/` | domain 7, ops 1-25 (`result_model`, `result_batch`, `result_views`, `result_dispatch`, generated `result_wire`): run outcomes, Playwright start/end, stage proofs, local media validation, batch status, DB & error summaries, health |
| `rules/08-supervise/` | domain 8, ops 1-22 (`supervise_model`, `supervise_stage`, `supervise_reply`, `supervise_dispatch`, generated `supervise_wire`): model routing, strict child/agent env, process sweeping, timeouts, stage refusal, Haiku/Opus/Gemini triage protocols |
| `rules/09-timeline/` | domain 9, ops 1-11 (`timeline_media`, `timeline_model`, `timeline_dispatch`, generated `timeline_wire`): artifact names/budgets, screenshot/frame ordering, step outcomes & seating, task placement, execution record validation |
| `rules/10-record/` | domain 10, ops 1-28 (`record_model`, `record_watch`, `record_project`, `record_dispatch`, generated `record_wire`): live recording session/finish rules, CLI options, validation polling, film completion, slow-page loading watch, UI catalog/step titles/actions |
| `rules/11-local/` | domain 11, ops 1-3 (`local_model`, generated `local_dispatch` and `local_wire`): cases that a pack declares in `cases/local/`, their name, time limit, tags and path, and how a run of one ends |
| `rules/NN-*/tests/` | reference vectors and mutations |
| `tests/oracle-runner` | which tests judge a binary, for `rattle/run oracle` and the pair mutations |
| `core/manifest.sha256` | digest of the binary the console accepts |
| `core/mutations.tsv` | what killed each mutation in the last run |
| `tools/`, `schemas/`, `templates/` | from the kit: linter, gate, mutations, oracle, PR boundary, generators and what they start from |
| `transports/`, `sandbox/` | from the kit: how a consumer starts the binary and talks to it |
| `conformance/` | from the kit: the contract of the transports, with its own small program |
| `bin/<sha256>/` | binaries installed by the gate, not tracked in Git |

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

## Remaining boundaries in TypeScript

All 11 business-logic domains (203 operations across 52 crates) are proved in Rattle (`proved = True`, zero axioms, zero unconfined code). What stays in TypeScript is I/O, storage, orchestration, and presentation:

- **I/O & infrastructure:** SQLite storage and `BEGIN IMMEDIATE` locks (`console/store.ts`), HTTP/LAN servers and HTML/CSS templates (`console/http.ts`, `console/views.ts`, `console/access.ts`, `console/lan.ts`), Playwright & Midscene SDK execution, Docker/process spawning, file reads, and YAML/JSON parsing.
- **Carry-through flags & display helpers:** SQL narrows rows before passing them to Rattle (verified by differential vectors); YAML parsing and node schema validation run before/after operations 49-50; Romanian case-insensitive search (`fold()`) runs in SQL/TS before operation 73; invitation titles and file tables are static lookup tables indexed by operation 38.
- **Adapter decoders:** decoders decide nothing, but throw on impossible replies or invalid JS inputs (`NaN`, non-safe integers, non-strings); all sensitive operations pass `cacheable: false` so unmasked text, URLs, headers, and stderr are never kept in the transport cache.

## Properties proved separately

In `tp2_qualify/specs/Properties.antt`:

- `complete_is_ordered` and `complete_state_is_ordered`: a complete case passed its stages in order.
- `bad_date_is_not_complete` and `bad_e2e_date_is_not_complete`: a missing or invalid date does not complete the case.
- `newer_failure_returns_to_large`: a newer failure at the large stage sends the case back to it.
- `stage_model_is_offered`: the model chosen for a stage is one of the offered ones.

`lemmas/Laws.antt` in each crate fixes the boundaries: 0.5 is already enough for Gemini, the value just below requires Opus, -0 is 0, operation 78 does not exist. Those of `02-queue` also say that a held target takes no run, a cancelled run never goes on, a second error of a reviewer stays, an evaluation is never too slow, every run is on one of the two tabs, a page lists at most 50 runs, and a history cut into lots counts and lists the same runs as the whole one. Those of `03-catalog` say that `..` is never in the path of a case, a ref never starts with `-`, a case that a person moved stays there, a step without a node never runs, and a recording without steps publishes nothing. Those of `04-admit` say that a program never chooses a mode, a case missing from the catalog never starts, a used request never queues again, a selection of everything leaves the archive out, and a case without a model stops its batch.

## Protocol

A frame has the `v2-14` header: `[length u32][number u64][domain u8][operation u8][payload]`, little-endian, and the length counts everything after it. A body has at most 8 MiB, so a payload has at most 8 MiB - 10 bytes. The payload of operations 1-77 is `[count u32][records]`. A string is prefixed by its u32 length, an optional field by a 0 or 1 flag, a list by its element count. A score, or the second of a video, travels as IEEE-754 bits. Durations and moments are signed 64-bit milliseconds.

The four legacy domains share one numbering, so the operation alone says the domain and `domainOf` in `console/rattle-transport.ts` fills it in. A generated domain numbers its own operations and always names itself.

| Domain | Operations |
|---|---|
| 0, the core | 0, `ping` |
| 1, `01-calificare` | 1-12 (legacy numbering) |
| 2, `02-queue` | 13-36 (legacy numbering) |
| 3, `03-catalog` | 37-58 (legacy numbering) |
| 4, `04-admit` | 59-77 (legacy numbering) |
| 5, `05-http` | 1-25 (`gen-wire`) |
| 6, `06-redact` | 1-12 (`gen-wire`, all `n2`) |
| 7, `07-result` | 1-25 (`gen-wire`) |
| 8, `08-supervise` | 1-22 (`gen-wire`) |
| 9, `09-timeline` | 1-11 (`gen-wire`) |
| 10, `10-record` | 1-28 (`gen-wire`) |
| 11, `11-local` | 1-3 (`gen-wire`) |

The program answers frames until input closes. It exits with 0 on a clean end, 1 on an interrupted read or write, and 2 on a refused request: over 8 MiB, an unknown domain, an operation that its domain does not have, a malformed record, trailing bytes. `core/specs/Lib.antt` states exactly what was read and written in each case, and the proof holds on the machine code.

`console/rattle-transport.ts` calls the kit's `SyncWorkerTransport` ([transports/sync-worker/README.md](transports/sync-worker/README.md)), which keeps one sandboxed program behind a Worker and answers synchronously, for calls made inside SQLite transactions. It reads the digest from `core/manifest.sha256`, runs only bytes with that digest, never through a symlink, and refuses a binary with a write bit. A crash, a wrong reply or a second without an answer throws, ends the program and lets the transaction roll back; nothing is sent twice. The errors are `InfraError`, `CodecError` and `DomainError`, each with a `code`.

What the console adds is small: the root, the domain of a legacy operation, one budget of a second for all the frames of a call, and a limit of 64 MiB for a call in each direction. `store.ts` starts the program before `BEGIN IMMEDIATE`. `rattle.ts` remembers the answer of each record under the digest of the binary, in two generations, deeply frozen; a field of another type and a number that is not a safe integer throw instead of converting.

Production always reads this directory. Only an offline run, under the test runner of Node or with `MSQA_OFFLINE=1`, may name another root in `UNICORN_ORACLE_ROOT`. That is how the gate judges a candidate before it is installed, and its binary passes the same checks.

A history over 4 MiB of request does not go in one frame. `askPage` cuts it into lots of at most 4 MiB. Operation 33 counts each lot, operation 35 takes those counts and says how many runs to skip and to list in each lot, and operation 36 lists them. TypeScript only adds the counters and turns a place in a lot into a place in the history. A shorter history takes one call, operation 33.

## Reference vectors and mutations

Every domain has reference vectors under `rules/NN-*/tests/vectors.jsonl` (14,452 vectors across all 11 domains) and proof/pair mutations under `rules/NN-*/tests/mutations/` (245 mutations total). Those of domains `01` to `10` were captured from the TypeScript rules they replaced, before their deletion. `11-local` replaced none, so its answers come from the second reading of the requirement in `rules/11-local/tests/generate.ts`. `console/rattle-vectors.test.ts` compares the compiled binary against every vector.

There are two kinds of mutation. A `*.diff` breaks a file in `src/` and must fail at proof time, with the name given in `# expect:`. A `*.pair.diff` breaks the code and the specification the same way, so the proof passes and only the vectors can stop it, with the name given in `# expect-oracle:`. Every rule file has at least one simple mutation.

The console, its tests, `scripts/install.ts` and `scripts/validate-cases.ts` need `rattle/bin/` and `bwrap`. On a fresh checkout run `rattle/run gate` first.

## Commands

```sh
rattle/run lint --skip-registry                           # rules L00-L13, for work in progress
rattle/run lint                                           # also compares the mutations and the manifest with the sources
rattle/run lint --self                                    # the linter checks itself
rattle/run kit-sync --check [--kit <kit>]                 # the files of the kit are the ones in unicorn.lock
rattle/run dev //rules/00-wire:tp2_wire.dev --only word   # proof of one function
rattle/run test                                           # native tests on the proved machine code
rattle/run build                                          # the proved, O3 //core:tp2_core
rattle/run oracle [--domain <directory>]                  # vectors and protocol tests on the built binary, in bwrap
rattle/run conformance                                    # the contract of the transports
rattle/run mutate                                         # all mutations, then core/mutations.tsv
rattle/run gate                                           # full gate in 9 steps, the only command that installs
rattle/run gate --allow-dirty                             # same checks on uncommitted work, installs nothing
rattle/run gate --cold                                    # same as gate, with proofs rerun and named from the Bazel log
rattle/run scaffold, gen-wire, gen-dispatch               # a new domain, its codec and the router
rattle/run check-pr --base=<ref> [--head=<ref>] [--mode=auto|promise|impl]
rattle/run shutdown                                       # stops the Bazel server of this checkout
```

The gate needs a clean Git tree. It lints, compares the kit with its lock, checks the Rattle checkout and the build graph, builds with all proofs, runs the native tests, then copies the candidate into a private read-only directory. The mutations, the oracle and the conformance suite judge that copy. Only then does it install `bin/<sha256>/tp2_core` and replace `core/manifest.sha256`. Commit the manifest and `core/mutations.tsv` after it: `rattle/run lint` in CI refuses sources that do not match them. Under `--cold` it also requires, from Bazel's execution log, that every proof ran now, in `linux-sandbox`.

Do not call Bazel directly. `rattle/tools/b` runs one command at a time for each output base and reads no other bazelrc than the one it writes. The mutation workers `w0..w3` have their own copies of the sources and their own servers, which end after a minute without work.

## One PR, one kind of change

`rattle/run check-pr --base=<ref>` judges the committed `--head` tree, never the working tree, and picks the mode from the changed files. The judge is the one of the base:

- **Logic** (`promise`): touches `specs/`, `lemmas/`, `tests/`, a `schema.json` or a `BUILD.bazel`. The domains with changed logic are exactly those with changed tests, nothing from the console is included, and no question `(rule, input)` of `vectors.jsonl` goes away. The check prints each vector with another answer, without refusing it; the PR explains them.
- **Implementation** (`impl`): console, function bodies and proofs. Signatures, contracts, crate attributes, `src/lib.rt`, `proofs/Impls.antt` and reference tests stay.

A change that needs both goes in two PRs, `promise` first. Neither mode accepts symlinks, submodules, deleted reference tests, or changes to the files of the kit, `core/src/main.rt`, `unicorn.config.json`, `.gitattributes`, `package.json`, `scripts/check-pr.test.ts` and `.github/`. The maintainer integrates those by hand. The check does not protect `console/rattle-transport.ts` and `console/rattle*.test.ts`: they start no program themselves, so a reviewer has to look at them. Whether the check is required for merge depends on repository settings, not on these files.

## Setting up a new machine

The tools find what they need through the environment. Nothing about one machine is written in the repository.

| Variable | What it names | Without it |
|---|---|---|
| `BAZEL` | the Bazel binary, of the version in `.bazelversion` | `bazel` in `PATH` |
| `UNICORN_RATTLE_DIR` | a clean Rattle checkout at `rattleRevision`, with `build/rattle` built | `~/.cache/rattle/rattle` |
| `UNICORN_REPO_CACHE` | the external repositories. Bazel downloads nothing, so fill it once | `~/.cache/unicorn-cache/testpigeon-v2/repos` |
| `UNICORN_DISK_CACHE` | finished builds and proofs | `~/.cache/unicorn-cache/testpigeon-v2/disk` |

The gate refuses a Rattle checkout with any changed or untracked file.

## Probe B6, removed from the tree

Commit `733abbb` contains `rules/06-sonda`: redaction of two secret shapes, URL and `key=value`, proved in 18 total functions. The laws `no_credentials_left`, `every_value_is_redacted` and `pairs_kept` hold. Order matters: URL then `key=value` leaves traces in 6,809 of 1,000,000 generated cases, while URL, `key=value`, URL leaves none. The crate was not linked into `core`, so L05 refused it. It is to be picked up from Git in slice 6.

## Conventions

- Above every rule, a comment in English says when it applies and what it yields. The rules of `01-calificare` still have theirs in Romanian.
- In `rules/`, each equation of a public `ensures` has `result` alone on one side, or read through one function of `specs/`, and a call of `specs/` without `result` on the other (L07). A function that writes instead of returning says the same about `out.new`.
- If a proof fails, fix the code or the proof. Do not weaken `ensures` and do not add `requires`.
- `# expect:` names the proof: `has goals` next to the function name, or the equality with `expected type.*◌≡◌`. A bare `expected type` is refused.
- A crate has a single `#[test]`, for the link with the machine code. The rest is proof, vectors and mutations.
