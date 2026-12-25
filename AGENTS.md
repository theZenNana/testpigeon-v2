# Midscene QA

Lucrăm pe ramuri separate. Fiecare schimbare intră în `main` prin pull request în depozitul Midscene.
Înainte de PR rulează `pnpm check` și verifică diferențele cu `git diff --check`.
`pnpm test` poate scrie pe instanța App. Rulează scenarii reale numai la cerere.

Menționează în PR ce ai verificat offline, ce ai simulat și ce ai rulat pe instanță.
Responsabilul proiectului decide merge-ul. Versiunea primește tag pe commitul integrat în `main`, după verificări.
Păstrează istoricul, filmele, capturile, fișierele de acces și baza SQLite în afara Git.
Scenariile, arhiva, zonele, categoriile și pașii `app.*` stau în pachet (`packs/app`, sau directorul din `MSQA_PACK`), nu în motor.
Motorul (`console/`, `nodes/`, `scripts/`) importă din pachet un singur fișier, `midscene.config.ts`, prin `loadPack()`.

Un caz nativ nou se creează la prima lui execuție, LIVE pe app-test, cu `scripts/record.ts` (vezi README).
Nu scrie YAML-ul de mână în avans. Acceptă cazul numai cu 100% din pași trecuți și cu dovezi.
Orice eșec rămâne în istoric așa cum s-a produs. Nu îl reetichetezi. Nu promite că reluările trec garantat.
