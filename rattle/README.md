# Rattle în testpigeon2

Rattle decide, TypeScript observă și execută. Tot ce e aici se compilează cu `proved = True`, fără axiome și fără cod neconfinat. Consola cheamă un singur binar, `tp2_core`, prin `console/rattle.ts`. Dacă binarul lipsește, are alt digest sau răspunde greșit, apelul aruncă eroare. Nu există variantă de rezervă în TypeScript.

Totul pornește din `rattle/run`.

## Unde e fiecare lucru

| Cale | Ce conține |
|---|---|
| `core/` | binarul: `main.rt` citește și scrie, `respond.rt` alege operația, `Guarantee.antt` fixează garanția codului mașină |
| `rules/00-wire/` | protocolul: numere little-endian, texte, câmpuri opționale, liste, și leme dus-întors |
| `rules/01-calificare/tp2_model/` | modele, decizii, dovezi, verdicte |
| `rules/01-calificare/tp2_qualify/` | etape, lansare, card: doar reguli, fără octeți |
| `rules/01-calificare/tp2_qualify_wire/` | operațiile 1-12: citește înregistrările, cheamă regulile, scrie răspunsurile |
| `rules/NN-*/tests/` | vectorii de referință și mutațiile |
| `core/manifest.sha256` | digestul binarului pe care îl acceptă consola |
| `core/mutations.tsv` | ce a omorât fiecare mutație la ultima rulare |
| `tools/` | linterul, poarta, mutațiile, oracolul, granița PR-urilor |
| `bin/` | binarul instalat de poartă, neurmărit în git |

Într-un crate, `src/` e codul, `specs/` e promisiunea, `lemmas/` sunt legile demonstrate despre promisiune, iar `proofs/` leagă codul de ea. `specs/` scriu valorile (praguri, nume de modele), nu le iau din cod: altfel o greșeală în cod ar schimba și promisiunea. Un `src/` are sub 800 de linii, iar 1.000 e limita: peste ea, crate-ul se împarte.

## Indexul regulilor

| Regulă | Operație | Fișier | Cine o cheamă din `console/` |
|---|---|---|---|
| `ping`, repetă octeții | 0 | `core/src/respond.rt` | testele |
| Ce fel de model e un nume | 1 | `tp2_model/src/names.rt` | `models.ts` |
| Ce modele poate rula un caz și cu care rulează | 2 | `tp2_model/src/offer.rt` | `models.ts` |
| Decizia Gemini salvată mai ține | 3 | `tp2_model/src/decision.rt` | `stage-proof.ts` |
| Ce nu se potrivește într-o dovadă de etapă | 4 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Raportul are doar verificări Opus | 5 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Ultimul verdict al fiecărui model și starea verificării | 6 | `tp2_model/src/review.rt` | `store.ts` |
| Etapa următoare, cardul și modelele unui caz | 7 | `tp2_qualify/src/stages.rt`, `card.rt` | `store.ts`, `scenario-page.ts`, `models.ts`, `http.ts` |
| De ce nu poate intra o rulare în coadă | 8 | `tp2_qualify/src/launch.rt` | `store.ts`, `http.ts` |
| Ce rulează după o etapă dintr-un lanț | 9 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Două rulări active pe același caz se ciocnesc | 10 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Etapa de model a pasului următor | 11 | `tp2_qualify/src/stages.rt` | `store.ts` |
| O rulare fără etapă ia modelul salvat | 12 | `tp2_qualify/src/launch.rt` | `store.ts` |

Câmpurile fiecărei cereri sunt în encoderul cu același cod din `console/rattle.ts` și în `tp2_qualify_wire/specs/Read.antt`. Textele refuzurilor, HTML-ul, SQL-ul și citirea fișierelor rămân în TypeScript.

### Tranzitoriu: ce mai decide TypeScript, și până când

- `GEMINI_THRESHOLD` din `console/models.ts`, folosit de `nodes/triage.ts`: scorul se compară cu 0,5 când se cere verdictul Opus. Rattle verifică apoi decizia salvată cu același prag. Trece în Rattle la bucata 8 (B8).
- Flagurile `invitation` și `archived` ale operației 7, și verificarea unei rulări de invitație din `store.ts`: trec la bucata 3 (B3). Până atunci regula le crede pe cuvânt.
- `e2eReady` din `console/mcp-client.ts:101`: clientul MCP vede doar catalogul primit prin HTTP, deci recalculează din `playwright` și `next` ce spune deja operația 7. Trece la bucata 4 (B4). Consola însăși, `http.ts` inclus, ia `e2eReady` din Rattle.

### Proprietăți demonstrate separat

În `tp2_qualify/specs/Properties.antt`:

- `complete_is_ordered` și `complete_state_is_ordered`: un caz complet are etapele trecute în ordine.
- `bad_date_is_not_complete` și `bad_e2e_date_is_not_complete`: o dată lipsă sau greșită nu completează cazul.
- `newer_failure_returns_to_large`: un eșec mai nou la etapa mare trimite cazul înapoi la ea.
- `stage_model_is_offered`: modelul ales pentru o etapă e unul dintre cele oferite.

`lemmas/Laws.antt` din fiecare crate fixează marginile: 0,5 e deja la Gemini, valoarea de dinainte cere Opus, -0 e 0, operația 13 nu există.

## Protocolul

Un cadru e `[lungime u32][număr u64][operație u8][date]`, little-endian, iar lungimea numără tot ce urmează după ea. Datele unei operații 1-12 sunt `[câte u32][înregistrări]`. Un text are lungimea u32 în față, un câmp opțional un flag 0 sau 1, o listă numărul de elemente. Scorul trece ca biți IEEE-754.

Programul răspunde la cadre până se închide intrarea. Iese cu 0 la sfârșit curat, cu 1 la o citire sau scriere întreruptă, cu 2 la o cerere refuzată: peste 8 MiB, operație necunoscută, înregistrare greșită, octeți în plus. `core/specs/Lib.antt` spune exact ce s-a citit și s-a scris în fiecare caz, iar dovada ține pe codul mașină.

Consola pornește câte un proces pe apel, fiindcă apelurile din tranzacții SQLite sunt sincrone. Un apel are cel mult o secundă cu tot cu a doua încercare. Un câmp de alt tip decât cel așteptat aruncă eroare și nu e convertit. Răspunsurile ținute minte au digestul binarului în cheie.

## Testele de referință

`rules/01-calificare/tests/vectors.jsonl` are 2711 răspunsuri date de regulile vechi din TypeScript, prin `generate.ts`, înainte să fie șterse. Nu se regenerează din codul de acum. `console/rattle-vectors.test.ts` le compară cu binarul.

Mutațiile sunt de două feluri. Un `*.diff` strică un fișier din `src/` și trebuie să pice la dovadă, cu numele din `# expect:`. Un `*.pair.diff` strică la fel codul și specificația, deci trece dovada: doar vectorii îl pot opri. Fiecare fișier de regulă are cel puțin o mutație simplă.

Consola și testele ei au nevoie de `rattle/bin/` și de `bwrap`. Pe un checkout nou rulezi întâi `rattle/run gate`.

## Comenzi

```sh
rattle/run lint                                       # regulile L01-L12
rattle/run dev //rules/00-wire:tp2_wire.dev --only word   # o funcție, sub o secundă
rattle/run oracle                                     # vectorii pe binarul din surse
rattle/run mutate                                     # toate mutațiile
rattle/run gate                                       # poarta completă, singura care instalează
rattle/run gate --cold                                # la fel, cu dovezile refăcute, numite din jurnalul Bazel
rattle/run shutdown                                   # oprește serverul Bazel
```

Poarta copiază candidatul într-un director privat, fără drept de scriere, și îl compară cu verdictul. Mutațiile, vectorii și testele de protocol trec pe copia aceea. Abia apoi o instalează în `bin/` și scrie `core/manifest.sha256`.

Nu chema Bazel direct. `rattle/tools/b` ține un singur server și scrie timpii în `~/.cache/testpigeon2-metrics/runs.jsonl`.

## Un PR, un singur fel de schimbare

`rattle/run check-pr --base=<ref>` alege modul după fișiere:

- **Logică** (`promise`): atinge `specs/`, `lemmas/` sau `tests/`. Domeniile cu logică schimbată sunt exact cele cu teste schimbate, și nimic din consolă nu intră.
- **Implementare** (`impl`): consola, corpul funcțiilor și demonstrațiile. Semnăturile, contractele și testele de referință rămân. La fel `src/lib.rt` din `rules/`, `console/rattle.test.ts` și `console/rattle-vectors.test.ts`, care compară binarul cu vectorii.

Niciun mod nu primește teste de referință șterse, vectori mai puțini, sau schimbări în `tools/`, `core/src/main.rt`, `.bazelrc` și `.github/`. Pe acelea le integrează maintainer-ul, de mână. În CI judecătorul vine din ramura de bază. Dacă verificarea e obligatorie la merge ține de setările depozitului, nu de fișierele de aici.

## Pe o mașină nouă

`tools/user.bazelrc` nu e urmărit în git. Îl scrii cu căile mașinii:

```
common --override_module=rattle=<checkoutul Rattle>
build --disk_cache=<un director doar pentru testpigeon2>
build --jobs=2
build --local_resources=cpu=4
build --local_resources=memory=16000
```

Bazel nu descarcă nimic, deci `~/.cache/testpigeon2-bazel/cache/repos` se populează o dată. Nu pune `user.bazelrc` în checkoutul Rattle: poarta îl refuză.

## Sonda B6, scoasă din arbore

Commitul `733abbb` are `rules/06-sonda`: redactarea a două forme de secrete, URL și `cheie=valoare`, demonstrată în 18 funcții totale. Legile `no_credentials_left`, `every_value_is_redacted` și `pairs_kept` țin. Ordinea contează: URL apoi `cheie=valoare` lasă urme în 6 809 din 1 000 000 de cazuri generate, iar URL, `cheie=valoare`, URL în niciunul. Crate-ul nu era legat în `core`, deci L05 îl refuza. Se reia la bucata 6, din git.

## Convenții

- Deasupra fiecărei reguli scrii în română când se aplică și ce rezultă.
- Dacă o dovadă pică, repari codul sau dovada. Nu slăbi `ensures` și nu adăuga `requires`.
- `# expect:` numește dovada: `has goals` lângă numele funcției, sau egalitatea cu `expected type.*◌≡◌`. Un `expected type` singur e refuzat.
- Un crate are un singur `#[test]`, pentru legătura cu codul mașină. Restul e dovadă, vectori și mutații.
