# Rattle în testpigeon2

Rattle decide, TypeScript observă și execută. Toate țintele au `proved = True`. Consola cheamă un singur binar, `tp2_core`, prin `console/rattle.ts`. Dacă binarul lipsește, are alt digest sau răspunde greșit, apelul aruncă eroare. Nu există variantă de rezervă în TypeScript.

## Unde e fiecare lucru

| Cale | Ce conține |
|---|---|
| `rules/NN-subiect/<crate>/` | regulile de decizie, cu contractul și demonstrația lor |
| `tests/NN-subiect/` | vectorii de referință ai regulilor |
| `tests/mutations/*.diff` | stricăciuni pe care demonstrațiile trebuie să le respingă |
| `src/tp2_wire/` | protocolul de lot: citire, scriere, leme |
| `src/tp2_core/` | `respond` alege operația; `main` citește și scrie |
| `bin/` | binarul livrat și `manifest.json`, scrise de `gate.sh`, neurmărite în git |

## Indexul regulilor

`rules/01-calificare/` are două crate-uri: `tp2_model` (modele, decizii, dovezi, verdicte) și `tp2_qualify` (etape, lansare, card).

| Regulă | Cod | Fișier | Cine o cheamă din `console/` |
|---|---|---|---|
| `ping`, operația de probă | 0 | `src/tp2_wire/src/lib.rt` | testele |
| Ce fel de model e un nume | 1 | `tp2_model/src/names.rt` | `models.ts` |
| Ce modele poate rula un caz și cu care rulează | 2 | `tp2_model/src/offer.rt` | `models.ts` |
| Decizia Gemini salvată mai ține | 3 | `tp2_model/src/decision.rt` | `stage-proof.ts` |
| Ce nu se potrivește într-o dovadă de etapă | 4 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Raportul are doar verificări Opus | 5 | `tp2_model/src/proof.rt` | `stage-proof.ts` |
| Ultimul verdict al fiecărui model și starea verificării | 6 | `tp2_model/src/review.rt` | `store.ts` |
| Etapa următoare, cardul și modelele unui caz | 7 | `tp2_qualify/src/stages.rt`, `card.rt` | `store.ts`, `scenario-page.ts` |
| De ce nu poate intra o rulare în coadă | 8 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Ce rulează după o etapă dintr-un lanț | 9 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Două rulări active pe același caz se ciocnesc | 10 | `tp2_qualify/src/launch.rt` | `store.ts` |
| Etapa de model a pasului următor | 11 | `tp2_qualify/src/stages.rt` | `store.ts` |

Câmpurile fiecărei cereri sunt în encoderul cu același cod din `console/rattle.ts` și în decoderul din `src/tp2_core/src/read.rt`. Textele refuzurilor, HTML-ul, SQL-ul și citirea fișierelor rămân în TypeScript.

### Proprietăți demonstrate separat

Sunt în `tp2_qualify/specs/Properties.antt`:

- `complete_is_ordered` și `complete_state_is_ordered`: un caz complet are etapele trecute în ordine.
- `bad_date_is_not_complete` și `bad_e2e_date_is_not_complete`: o dată lipsă sau greșită nu completează cazul.
- `newer_failure_returns_to_large`: un eșec mai nou la etapa mare trimite cazul înapoi la ea.
- `stage_model_is_offered`: modelul ales pentru o etapă e unul dintre cele oferite.

### Tranzitoriu, până la bucata 3

Regula 7 primește de la TypeScript flagurile `invitation` și `archived`. Până când arhiva și invitațiile trec în Rattle, regula le crede pe cuvânt.

## Testele de referință

`tests/01-calificare/vectors.jsonl` are 2711 răspunsuri scrise de `generate.ts` cu regulile vechi din TypeScript, înainte să fie șterse. Nu se regenerează din codul de acum. `console/rattle-vectors.test.ts` le compară cu binarul, iar `gate.sh` rulează și testul acesta.

Consola și testele ei au nevoie de `rattle/bin/` și de `bwrap`. Pe un checkout nou rulezi întâi `rattle/gate.sh`.

## Protocolul

Cererea și răspunsul au antetul `TP2 1 <op> <n>\n`, apoi exact `n` înregistrări. Numerele sunt zecimale, flagurile `0` sau `1`, iar textul are lungimea în octeți în față. Programul iese cu 0 la răspuns complet, 1 la eroare de citire sau scriere și 2 la cerere refuzată.

La regulile 1-11 fiecare câmp se termină cu un spațiu, un câmp opțional începe cu `0` sau `1`, iar o listă începe cu lungimea ei. O singură înregistrare greșită refuză tot lotul. `console/rattle.ts` trimite o pagină sau un lot într-un singur apel și ține minte răspunsurile cât trăiește procesul, deci după schimbarea binarului repornești consola. Un apel are cel mult o secundă, împărțită în două încercări de câte 500 ms: a doua pornește doar dacă prima a depășit timpul.

`src/tp2_wire/lemmas/` demonstrează două lucruri despre specificație:

- `decode_encode`: ce s-a scris se citește la loc.
- `decode_whole`: o cerere bună urmată de orice octeți e refuzată. De aici rezultă și că un început al unei cereri bune e refuzat.

## Comenzi

```sh
rattle/b run //src/tp2_wire:tp2_wire.dev -- --threads 4 --only natural   # o funcție, sub o secundă
rattle/b run //src/tp2_core:tp2_core.dev -- --threads 4                   # respond, read, answer
rattle/b build //src/tp2_core:tp2_core.quick                               # verdict fără -O3
rattle/gate.sh                                                           # poarta completă, instalează binarul
rattle/mutate.sh                                                         # mutațiile trebuie să pice
rattle/b shutdown                                                        # oprește serverul Bazel
git show main:rattle/check-pr.sh | bash -s main                          # separarea regulă / integrare
```

Nu chema Bazel direct. `rattle/b` ține un singur server și scrie timpii în `~/.cache/testpigeon2-metrics/runs.jsonl`. `TP2_SLICE` și `TP2_KIND` etichetează rândul.

`bwrap` nu pornește într-un sandbox imbricat. Acolo `TP2_SKIP_BWRAP=1 rattle/gate.sh --skip-bwrap` verifică restul, dar nu instalează binarul.

## Pe o mașină nouă

`user.bazelrc` nu e urmărit în git. Îl scrii cu căile mașinii:

```
common --override_module=rattle=<checkoutul Rattle>
build --disk_cache=<un director doar pentru testpigeon2>
build --jobs=2
build --local_resources=cpu=4
build --local_resources=memory=16000
```

Bazel nu descarcă nimic, deci `~/.cache/testpigeon2-bazel/cache/repos` se populează o dată. Nu pune `user.bazelrc` în checkoutul Rattle.

## Convenții

- `pub mod Lemmas` stă pe prima linie din `specs/Lib.antt`.
- Deasupra fiecărei reguli scrii în română când se aplică și ce rezultă.
- Dacă o dovadă pică, repari codul sau dovada. Nu slăbi `ensures` și nu adăuga `requires`.
- Orice regulă nouă aduce o mutație. Prima linie a diff-ului e `expect: <funcția a cărei dovadă pică>`.
- Un PR schimbă ori regula cu testele ei, ori integrarea. O reparație doar în `proofs/` sau `lemmas/` poate merge singură.
