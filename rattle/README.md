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

Încă nicio regulă Midscene. Bucata 0 are doar operația de probă `ping`.

| Operație | Cod | Cerere și răspuns | Unde |
|---|---|---|---|
| `ping` | 0 | `<i64> <0\|1> <octeți>:<text>\n`, repetat identic | `src/tp2_wire/src/lib.rt` |

## Protocolul

Cererea și răspunsul au antetul `TP2 1 <op> <n>\n`, apoi exact `n` înregistrări. Numerele sunt zecimale, flagurile `0` sau `1`, iar textul are lungimea în octeți în față. Programul iese cu 0 la răspuns complet, 1 la eroare de citire sau scriere și 2 la cerere refuzată.

`src/tp2_wire/lemmas/` demonstrează două lucruri despre specificație:

- `decode_encode`: ce s-a scris se citește la loc.
- `decode_whole`: o cerere bună urmată de orice octeți e refuzată. De aici rezultă și că un început al unei cereri bune e refuzat.

## Comenzi

```sh
rattle/b run //src/tp2_wire:tp2_wire.dev -- --threads 4 --only natural   # o funcție, sub o secundă
rattle/b build //src/tp2_core:tp2_core_dev                               # verdict fără -O3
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
