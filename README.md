# <img src="console/mark.svg" width="40" height="40" alt=""> TestPigeon

![De la primul clic la verdict. Exemplu ilustrat de verificare a confirmării după salvare.](console/testpigeon.svg)

**Ce a văzut browserul când testul a picat?** TestPigeon adună pașii, capturile și filmul în aceeași rulare. Poți compara explicația AI cu ce s-a întâmplat pe ecran, apoi poți relua scenariul.

TestPigeon folosește [Midscene.js](https://github.com/web-infra-dev/midscene) pentru automatizarea vizuală în browser.

[Prima rulare](#prima-rulare) · [Ghid video](#ghid-video) · [Analiză AI](#verificarea-inițială-cu-gemini) · [Automatizare prin MCP](#rulări-prin-mcp)

## Prima rulare

1. După [configurarea locală](#configurația-locală) și [verificarea dependențelor](#verificarea-codului-după-actualizări), `pnpm console` pornește consola. Pagina [Ghid](http://127.0.0.1:7417/guide) folosește portul implicit.
2. În **Scenarii**, deschide un caz și verifică ținta. O rulare poate scrie date pe instanța de test.
3. În **Rulări**, deschide rezultatul. Verifică primul pas care a picat, apoi compară captura cu raportul și cu analiza AI, când există.

## Ghid video

În pachetul App, browserul înregistrează automat scenariile Midscene eligibile. Filmul devine disponibil după închiderea sesiunii. Evaluările fără browser și testul de creare și revocare a cheilor API nu se filmează.

- **Redare.** În [Ghid](http://127.0.0.1:7417/guide) vezi o filmare disponibilă și graficul ultimelor 20 de verdicte din browser. Fiecare semn din grafic deschide rularea lui.
- **Descărcare.** În [Rulări cu video](http://127.0.0.1:7417/runs?video=1), alege rularea, apoi sesiunea din Video și **Descarcă .webm**. Filmele rămân pe calculatorul care a rulat testele.
- **Scenariu nou.** [Înregistrarea live](#caz-nou-înregistrat-live) salvează pașii unui caz în YAML. Filmul arată execuția. Verifică orice date sensibile înainte de a distribui un fișier.

### Cum verifică AI-ul un scenariu

```mermaid
flowchart LR
  A[Scenariu] --> B[Model mare]
  B -->|Trece| C[Model mic]
  C -->|Determinist, trece| D[Playwright E2E]
  C -->|Vizual, trece| E[Validat]
  D -->|Trece| E
  B -->|Pică| F[Verifică dovezile]
  C -->|Pică| F
  D -->|Pică| F
  style A fill:#191739,color:#ffffff,stroke:#8b7fff
  style E fill:#64f5d6,color:#121633,stroke:#0c917b
  style F fill:#ffe4dd,color:#812e1c,stroke:#e87658
```

Aceste [etape](#etapele-unui-scenariu) se aplică scenariilor din rădăcina directorului `cases/`. Analiza AI păstrează verdictul testului. Poți revedea și încercările nereușite.

## Configurația locală

Copiază `site.example.json` în `~/.config/app-qa/midscene.json` și completează adresele și imaginea Docker pentru instanța de test. Păstrează cheile separat. Dacă fișierul lipsește, consola folosește adresele de exemplu.

`pnpm check` folosește configurația de exemplu. Verificarea și instalarea au nevoie de checkout-ul App în `../../app` față de rădăcina Midscene, cu dependențele instalate, și de Chromium pentru Playwright.

## Pachetul de scenarii

Scenariile stau într-un pachet, separat de motor. Un pachet e un director cu:

- `midscene.config.ts`, proiectul Midscene al pachetului: pașii lui, pregătirile `setup` și `fileSetup`, `blockExternal` și lista `playwrightNodes`, din care motorul ia pașii pentru rularea Playwright și pentru înregistrare. E singurul fișier al pachetului pe care motorul îl importă. Tot prin el pachetul App dă motorului ținta pilot, a doua sesiune de browser, garda cazurilor portate și instanțele de probă. Midscene ia directorul acestui fișier ca rădăcină pentru `cases/`.
- `nodes/`, cu pașii pachetului și testele lor. Pachetul App are aici pașii `app.*`; în `nodes/` din motor rămân clienții de model, triajul și politica de încărcare.
- `cases/`, cu scenariile YAML.
- `areas.json`, cu zona `pack/cub/acțiune` a fiecărui caz. Consola merge și fără el, cu rulări fără etichetă de zonă. `pnpm validate` cere zona fiecărui caz.
- `categories.json`, cu zonele, grupurile lor, numele grupurilor și regulile pe etichete. Opțional: fără el rămân Chat, Negrupate, Arhivă și zonele din etichetele `zona:`.
- `arhiva-inactiva/`, cu cazurile scoase din uz.

Consola, `pnpm validate`, `pnpm test`, `./run-pilot.sh` și `scripts/record.ts` iau pachetul din `MSQA_PACK`. Fără variabilă folosesc `packs/app`, pachetul App din acest checkout. `packs/app/port-app.mjs` scrie mereu în `packs/app`.

```sh
MSQA_PACK=/cale/către/alt-pachet pnpm console
```

Căile din acest document și din istoric (`cases/<slug>.yaml`, `cases/e2e/...`) sunt relative la pachet.

Până când motorul primește un pachet demonstrativ, un pachet din afara checkout-ului are nevoie de două fișiere:

- `package.json` cu `{ "type": "module" }`. Fără el, Playwright încarcă proiectul ca CommonJS și se oprește la `import.meta`.
- `midscene.config.ts` care reexportă tot proiectul App, cu calea lui absolută:

```ts
export * from '/cale/către/motor/packs/app/midscene.config.ts';
export { default } from '/cale/către/motor/packs/app/midscene.config.ts';
```

Un `.env` în pachet oprește rulările, ca și cel din rădăcina checkout-ului.

## Portal local și Admin local

În Scenarii, categoria **Portal local**, grupul **Invitații**, butonul **Rulează 4** pornește cele patru
teste Playwright din App. Fiecare rulare primește profil Chromium, firmă și baze SQLite noi.
Un caz păstrează deliberat sesiunea expeditorului în același profil. Celelalte acoperă alegerea
contului greșit, apartenența la două firme și o primă pornire care întoarce 503.

Tot în **Portal local**, **Acces** verifică refuzul, limba și revenirea în portal.
**Clienți** verifică formularul public, adresa invalidă și portalul oprit.
În **Admin local**, **Roluri** deschide aceeași firmă, setările și jurnalul ca administrator
și ca cititor. Sesiunile de administrare folosesc date fictive.

Butonul **Rulează Portal și Admin** pornește toate scenariile locale din ambele categorii.
În **Rulări**, filtrul `target=portal-local` include ambele categorii. Fiecare pas are
o captură. Dacă testul deschide mai multe taburi, selectorul **Alege filmul** le arată separat.

Portalul, poarta de acces, serverul App și chatul rulează local. WorkOS, serviciul de email și
pornirea Fly sunt simulate. Verificarea numără trimiterile cerute de portal. Livrarea externă și
eventualele mesaje proprii ale WorkOS rămân neverificate. Rulările nu folosesc modele sau instanța comună.

Categoria apare dacă există `~/.config/app-qa/invitations.json`, cu două căi absolute, fără chei.

```json
{"app":"/cale/app","infra":"/cale/app-infra"}
```

În App sunt necesare dependențele, Chromium, OpenSSL și `pnpm --filter @app/web build`.
După schimbarea codului web, reconstruiește aplicația înaintea testului. Intrările locale sunt
`apps/e2e/tests/invitation/run.ts` și `apps/e2e/tests/invitation/frontends.ts`. Consola verifică
ordinea pașilor, închiderea procesului și existența capturilor și filmării. Nu salvează răspunsurile de autentificare.

Proba integrării folosește un istoric temporar și apasă butonul grupului în Chromium.

```sh
MSQA_INVITATION_E2E=1 pnpm exec tsx --test --test-name-pattern 'local portal group' console/http.test.ts
```

## Conectare locală

Cu `MSQA_LAN=1`, salvează [Deschide Midscene](http://127.0.0.1:7418/connect?open=1) în favorite pe calculatorul care rulează consola. Adresa rămâne aceeași după restart.

Pentru alt calculator, [generează un link](http://127.0.0.1:7418/connect) pe calculatorul gazdă. Oricine are linkul poate conecta mai multe browsere în primele 5 minute. După conectare poți salva direct pagina Rulări. Redeschiderea unui link expirat într-un browser conectat păstrează sesiunea.

Fiecare profil primește un cookie pentru 365 de zile. Ștergerea cookie-ului încheie accesul în profilul respectiv. La limita de 100 de sesiuni, consola refuză sesiunile noi. Butonul local de deconectare anulează toate sesiunile și linkurile generate, după confirmare.

În directorul privat de stare, `access.sqlite` păstrează amprentele SHA-256 și termenele de expirare. Sesiunile versiunilor mai vechi existau doar în memorie, deci prima actualizare cere reconectarea.

## Scenarii pilot

Două scenarii pilot Midscene Test (`@midscene/test` 1.20.1, `@midscene/web` 1.20.1, Playwright 1.62.1) pe instanța de test `https://app-test.example.test`. Folderul e separat de repo-ul app și nu schimbă nimic în cod.

## Verificarea codului după actualizări

`pnpm install` și `pnpm up` cu scripturile activate rulează prin `postinstall` comanda `pnpm check`.
Aceeași comandă verifică manual o actualizare de cod sau o schimbare în depozitul vecin App.
Rulează Oxlint cu pluginul din `../../app`, TypeScript, validarea YAML și testele offline din
`console`, `nodes` și `scripts`. Sunt necesare checkout-ul App cu dependențele instalate,
Node 26 folosit aici și Chromium pentru Playwright. Verificarea refuză un fișier local `.env`.
Unele teste pornesc Chromium pe pagini locale. Comanda `pnpm test` pornește scenarii reale și rămâne separată.

## Modele

- Testele native din browser, cele din afara `cases/e2e/` și `cases/eval/`, rulează cu modelele LiteLLM pe care
  gateway-ul le listează la pornirea consolei. Consola păstrează doar GLM 5.3 Flash și familiile GPT-5.x și GPT-6.
  Dacă gateway-ul nu răspunde, lista LiteLLM rămâne goală și testele native nu au model LiteLLM.
- Cazurile aflate direct în `cases/` rulează pe etape, fiecare cu clasa ei de modele (vezi „Etapele unui scenariu”).
  La etapa Mare, Gemini Decision 2 verifică implicit scenariile deterministe active când este configurat.
  Celelalte cazuri native păstrează modelul ales ca până acum.
- Cazurile din `cases/e2e/` acceptă și modelele Claude configurate în agent-run.
- Cazurile din `cases/eval/` rulează mereu cu Claude Haiku 5.5, fără verificare.
- Verificatorii sunt modelele Claude și Codex din `~/.config/agent-run2/models.yaml` pe care
  `runners/<runner>.yaml` le permite. Claude primește pașii și capturile, Codex doar textul. Filmul rămâne local.
- Consola cere ca agent-run să raporteze exact runnerul și modelul cerute. Asta nu e o dovadă a identității
  modelului: releul Neon nu oferă una.

## Reguli de model și verificare

- În `/settings` alegi modelul global al testelor din browser și verificatorii globali: ON cu unul sau mai mulți
  verificatori, ori OFF. Modelul global trebuie să poată rula testele native. Un caz e2e care nu îl acceptă nu
  rulează până nu îi alegi un model propriu. La un caz pe etape, modelul ales contează doar ca preferință în clasa
  etapei.
- În `/cases` schimbi regula unui scenariu sau a mai multor cazuri selectate. Modelul poate fi propriu sau moștenit.
  Verificarea poate fi ON cu verificatori proprii, OFF explicit (fără verificare chiar dacă regula globală e ON) sau
  moștenită din `/settings`. La selecție multiplă poți păstra verificatorii fiecărui caz. Consola salvează toată
  selecția sau nimic.
- La punerea în coadă, consola salvează pe fiecare rulare modelul și verificatorii. O schimbare ulterioară de regulă
  afectează doar rulările noi. Dacă un verificator ales nu mai e disponibil, consola refuză punerea în coadă.
- Verificarea pornește doar după o rulare `failed` sau `error`. Fiecare verificator răspunde separat prin
  `agent-run`. După prima eroare tehnică a unui verificator obligatoriu, consola mai încearcă o dată.
- „Validată de AI” cere confirmarea tuturor verificatorilor obligatorii. Un răspuns lipsă, contestat sau neclar
  lasă rularea „De verificat”. Verdictul testului nu se schimbă.

## Etapele unui scenariu

Un caz aflat direct în `cases/` e validat abia când versiunea lui curentă a trecut toate etapele, în ordine:

1. Mare: Midscene pe un model din clasa mare.
2. Mic: Midscene pe un model din clasa mică. Contează doar o rulare pornită după ce s-a terminat etapa Mare trecută.
3. E2E: Playwright Test, doar la cazurile deterministe. Pornește numai după ce Mare și Mic au trecut, și contează doar
   o rulare pornită după etapa Mic.

Consola citește etapele din istoric, pe hash-ul YAML-ului. Orice modificare a fișierului începe etapele de la zero.
Rulările de dinainte de etape, rulările fără model și cele care nu dovedesc modelul cerut nu trec drept etapă reușită.
Cazurile din subdirectoare (`cases/e2e/`, `cases/eval/` și altele) nu au etape și păstrează regulile vechi.

Consola decide singură tipul cazului:

- Determinist: YAML-ul folosește doar pași fără acțiuni AI, de exemplu `app.browser` și verificările din bază.
  Trece prin Mare, Mic și E2E. În etapele Midscene pașii rulează la fel. Modelul verifică raportul după execuție.
- Vizual: YAML-ul are cel puțin o acțiune AI. Trece prin Mare și Mic și nu are etapă E2E.

### Verificarea inițială cu Gemini

Consola activează automat `gemini-decision-2-opus` când găsește `~/.config/openrouter-voice-50.key` și
Opus 5.5 pe runnerul Claude. Se aplică numai la etapa Mare a cazurilor deterministe active direct din `cases/`.
O preferință explicită din clasa Mare are prioritate. Arhiva și cazurile din subdirectoare își păstrează regulile.

1. Verificarea locală compară pașii executați cu planul. Un eșec oprește etapa înaintea apelului la Gemini.
2. Gemini Decision 2 primește prin OpenRouter, la Google AI Studio, lista pașilor fără valorile introduse.
   Pe app-test primește și o captură finală cu câmpurile de editare mascate. Pentru pagini sensibile
   sau alte instanțe primește doar pașii. Această verificare acoperă doar ultimul ecran.
3. La scor de cel puțin 0,5 etapa trece. Sub 0,5, Opus 5.5 verifică independent aceleași dovezi.
   Dacă și Opus respinge, etapa pică. Un răspuns tehnic invalid oprește etapa cu eroare.

Detaliile rulării arată scorul, tipul dovezii și ID-ul cererii. Dacă a intervenit Opus, apare și verdictul lui
cu ID-ul din agent-run. Rularea păstrează local `stage-proof.json` și `triage.jpeg` sau marcajul `triage-text-only`.

### Clasele de modele

- Mare: `gemini-decision-2-opus` pentru verificarea de mai sus, altfel `claude-opus-5-5`. Consola recunoaște în clasă și `sub/gpt-6-astra`, `sub/gpt-6.1-sol`, `sub/gpt-5.6-sol`,
  `sub/gpt-5.6-terra` și `sub/gpt-5.5`, ca rulările făcute deja cu ele să rămână valabile în istoric.
- Mic: `sub/gpt-5.6-luna`, apoi `sub/glm-5.3-flash`.

Modelul cazului sau cel global e o preferință. Dacă e din clasa etapei și consola îl oferă, etapa îl folosește. Dacă e
din clasa etapei, dar consola nu îl oferă, etapa se oprește fără înlocuitor. Dacă e din altă clasă sau lipsește,
consola ia implicitul clasei descris mai sus. Fără Opus
oferit, Mare nu pornește. Consola nu trece singură pe `sub/gpt-6-astra` sau pe alt model mare. La o lansare Midscene
obișnuită consola alege singură etapa următoare și modelul ei. Un model trimis explicit e acceptat doar dacă este
exact modelul etapei.

Opus 5.5 nu trece prin LiteLLM, deci etapa Mare merge și când LiteLLM e indisponibil. Consola îl oferă când
`~/.config/agent-run2/models.yaml` îl rutează la runnerul `claude` și `runners/claude.yaml` îl permite. Fiecare
cerere către el pornește o rulare `agent-run` care trebuie să raporteze exact runnerul `claude` și modelul
`claude-opus-5-5`:

- Determinist: `checkExecution` din `nodes/haiku.ts` trimite dovezile text ale pașilor la `opusCompletion`. Dacă
  agent-run nu rutează Opus la `claude` sau răspunde altfel decât se cere, verificarea pică și nu încearcă alt model.
- Vizual: Midscene primește prin opțiunea `createOpenAIClient` un client care trimite fiecare chat completion la
  `opusCompletion`. Nicio cerere nu pleacă spre LiteLLM. Dacă rularea agent-run e refuzată sau pică, pică și pasul.
  Chiar dacă SDK-ul nu raportează tokeni, fiecare apel Midscene din `summary.json` cere în `haiku.jsonl` o rulare
  agent-run proprie, cu `run_id` UUID, runnerul `claude` și modelul `claude-opus-5-5`. Altfel etapa nu trece.

E2E rulează Playwright Test pur, fără model Midscene și fără cheie LiteLLM, numai pe app-test și mereu cu
`verifyDb=true`. Aplicația testată poate folosi totuși AI, de exemplu în Chat.

Pe pagina scenariului, `/cases?case=<cale>`, rândul „1 Mare · 2 Mic · 3 E2E” arată fiecare etapă cu starea și modelul ei:

- „Rulează cu [nume]” pornește etapa Midscene curentă, Mare sau Mic, cu modelul numit pe buton.
- „Rulează E2E” pornește etapa E2E. După ce cazul e complet, butonul devine „Reia E2E”.
- „Exportă .spec.mjs” descarcă testul Playwright al cazului.

În `/cases` alegi un mod pentru un scenariu sau pentru selecție:

- LLM automat: rulează o singură etapă, cea curentă.
- Cap-coadă: reîncepe cu Mare, apoi Mic, apoi Playwright doar la cazurile deterministe. Rulează pe app-test cu
  verificarea bazei. Se oprește la prima etapă picată a fiecărui scenariu și nu afectează celelalte cazuri.
- LLM mare: reîncepe calificarea cu modelul etapei Mare.
- LLM mic: cere etapa Mare trecută pe versiunea curentă.
- Playwright E2E: cere Mare și Mic trecute și un caz determinist.

Modurile manuale LLM mare, LLM mic și Playwright E2E există doar în UI. MCP nu le primește și păstrează regulile din
„Rulări prin MCP”.

„Rulează E2E · N pregătite” pune în coadă toate cazurile deterministe cu Mare și Mic trecute.

Prin HTTP, E2E intră cu `POST /runs` și câmpurile `engine=playwright`, `model=auto`, `target` cu adresa app-test,
`verifyDb=true`, `requestId` și `csrf`. Cazurile vin în `casePath`, repetat pentru fiecare caz, sau `playwrightAll=1`
ține locul lor. `GET /cases/playwright?case=<cale>` întoarce exportul, doar cât cazul poate rula E2E.

Fișierul exportat se salvează în rădăcina Midscene, ca `<nume>.spec.mjs`, pentru că importă
`./console/playwright-runtime.ts`. Îl rulezi individual. Scrie pe app-test și verifică baza:

```sh
pnpm exec playwright test <nume>.spec.mjs --workers=1
```

## Organizarea cazurilor

În `/cases` cazurile stau pe zone și grupuri. Regulile 4 și 5 și grupurile de mai jos vin din `categories.json` al pachetului App. Consola ia prima regulă care se potrivește:

1. Mutarea manuală făcută în consolă.
2. Cazurile din `cases/e2e/` merg în zona Arhivă, indiferent de etichete, cu grupul din `grup:` tradus în română.
   Cele din `cases/eval/` merg la fel în zona Chat.
3. Etichetele `zona:<zonă>` și `grup:<grup>` din YAML, ca până acum.
4. În zona Aplicație: `settings` în Setări, `threads` în Threaduri, `messages` în Mesaje, `team` în Astăzi și
   `sidebar` în Bară laterală. `sidebar` contează doar dacă lipsesc celelalte, deci `[sidebar, team]` ajunge în Astăzi.
5. În zona Motor: `pilot` cu `visual` în Liste, `pilot` cu `relations` în Relații și ștergere, orice alt `pilot` în
   Formulare.
6. Restul cazurilor ajunge în Negrupate.

Grupurile zonelor de browser:

- Aplicație: Setări, Threaduri, Bară laterală, Mesaje, Astăzi.
- Motor: Liste, Formulare, Relații și ștergere, Roluri.
- Fluxuri: Facturare, Vânzări, Stocuri, Lucru, Salarizare, Contabilitate, E-mail, Service. Nicio etichetă simplă nu
  duce aici. Pui cazul cu `zona:` și `grup:`, cu mutarea manuală sau la înregistrare.

### Zona Arhivă

Arhivă ține cazurile portate din `cases/e2e/` și orice caz mutat manual acolo. Lista simplă și `all: true` le sar,
chiar și pe cele native mutate manual. Le rulezi doar la cerere. În `/cases`, deschizi zona Arhivă și folosești
Rulează pe caz, pe grup sau pe selecție. Prin MCP trimiți calea în `cases` sau `zone: "Arhivă"`.

Din 18 decembrie 2026, 196 de cazuri din `cases/e2e/` sunt mutate manual în zona activă E2E, deci `all: true` și
selecția tuturor cazurilor active le includ. Mutarea stă în `history.sqlite`, nu în Git.

Celelalte 318 stau în `packs/app/arhiva-inactiva/`, în afara lui `cases/`. Consola și MCP-ul nu le văd și nu le pot rula, iar
`packs/app/port-app.mjs` nu le aduce înapoi. Lista și motivele sunt în `packs/app/arhiva-inactiva/README.md`.

Zona Arhivă nu e arhiva istoricului. Arhiva istoricului, `/runs?archive=1` din meniu, ține rulările terminate scoase
din lista Rulări, cu media și rapoartele lor. Zona Arhivă mută cazuri. Mutarea unui caz acolo nu arhivează rulările
lui, iar arhivarea rulărilor nu mută cazul.

## Rulări prin MCP

Serverul stdio `node console/mcp.ts` vorbește cu consola pe portul local 7417. Coada stă în SQLite-ul consolei.
Prin MCP regulile se citesc. Se schimbă doar din consolă.

Un server stdio pornit înainte de zona Arhivă cere `/automation` fără parametri și primește doar cazurile active.
`all: true` al lui nu ajunge la Arhivă, dar nici calea unui caz arhivat. Repornește-l ca să rulezi cazuri arhivate.

1. `midscene_cases` cu `q: "T002"` întoarce cazurile eligibile și un `requestId`. Evaluările App sunt excluse.
   Fără `q` și fără `zone: "Arhivă"`, lista are doar cazurile active. `q` caută și în Arhivă. `totalEligible`
   numără doar cazurile active, iar `zones` include Arhivă când există un caz arhivat.
   `requiredModel` e singurul model cu care rulează cazul. La un caz pe etape e modelul etapei Midscene următoare, iar
   `playwright`, `next`, `complete` și starea fiecărei etape arată unde a ajuns. Gol înseamnă că niciun model disponibil
   nu îl poate rula.
   `requiredReviewModels` sunt verificatorii obligatorii. Gol înseamnă fără verificare.
2. `midscene_run` primește acel `requestId` și `cases` cu una sau mai multe căi, ori `zone` cu `group` opțional.
   `all: true` pune în coadă toate cazurile active și sare zona Arhivă. Un caz arhivat al cărui model lipsește nu
   blochează lotul. Folosește `all: true` doar la cererea explicită de a rula toate cazurile active. Testele pot scrie în
   app-test. La reîncercare păstrează același ID și aceeași selecție. Pentru o rulare nouă cere un ID nou.
   Fiecare caz rulează cu `requiredModel` propriu. `model` e opțional și nu alege nimic: cererea eșuează dacă
   diferă de `requiredModel` al vreunui caz selectat. `verifyDb` e un boolean opțional, implicit `true`
   (vezi secțiunea următoare). Același ID trimis cu alt `verifyDb` primește conflict.
   `engine: "playwright"` cu `cases` sau `all: true` pune în coadă etapa E2E, fără model. Ia doar cazurile deterministe
   cu Mare și Mic trecute. O cale din `cases` care nu e pregătită oprește tot lotul. Refuză `model` și `verifyDb: false`.
3. `midscene_status` primește `batchId` și întoarce progresul, eșecurile, opiniile, modelele, verificatorii
   și `verifyDb` salvați la punerea în coadă. Un lot E2E are `engine: "playwright"` și `models` gol. Urmează `pollAfterSeconds` și `nextOffset`. Dacă apare `blocked`, verifică în
   consolă motivul blocării înainte de deblocare.
   `done: true` înseamnă doar că nimic nu mai așteaptă sau rulează. Nu înseamnă o validare reușită.
   `stoppedUnverified: true` înseamnă că lotul s-a oprit înainte să răspundă toți verificatorii obligatorii.
   `unverified` numără eșecurile fără toate răspunsurile. Verifică și `reviews.attention`.
4. `midscene_case_review` primește `casePath` și doar citește regula efectivă a cazului: `models` (verificatorii,
   gol înseamnă fără verificare) și `requiredModel`.
5. `midscene_case_correction` adaugă o corecție după ce ai reparat cazul. Citește întâi `hash`, amprenta SHA-256
   cu litere mici a YAML-ului actual, din `midscene_case_review({casePath})` sau din `midscene_cases`. Trimite
   `casePath`, acel `hash`, `author` cu numele declarat, 1-100 caractere, și `body` cu 1-1200 caractere.
   Răspunsul e `{casePath, hash, url}`. Fiecare apel adaugă o notă nouă și nu rescrie notele vechi.
   La 409 fișierul s-a schimbat: recitește-l, ia hash-ul nou și trimite din nou. Dacă apelul s-a întrerupt,
   verifică istoricul cazului înainte să repeți, altfel nota apare de două ori. Corecția nu validează o rulare
   și nu schimbă regulile.

## Verificarea bazei (`verifyDb`)

Fiecare rulare din browser salvează la punerea în coadă dacă verifică SQLite-ul instanței. Implicit `true`.

- În consolă, `POST /runs` primește `verifyDb=true` sau `verifyDb=false`, o singură dată. Altă valoare dă 400.
  „Reia acum” păstrează modul rulării reluate, iar o rulare salvată înainte de `verifyDb` contează ca `true`.
  Etapa E2E primește mereu `verifyDb=true`.
- Prin MCP, `midscene_run` primește `verifyDb: false` ca boolean, nu ca text. `midscene_run` și
  `midscene_status` întorc valoarea salvată.
- Un `requestId` folosit deja cu alt mod primește 409 și nu pune nimic în coadă.
- Cu `false`, rularea sare verificările SQLite. Pașii dedicați (`app.dbRowExists`, `app.dbRowAbsent`,
  `app.dbFieldEmpty`) apar `skipped`. Importurile pot folosi în continuare baza pentru pregătire, identificare
  și curățare.
- Evaluările din `cases/eval/` nu primesc `verifyDb`.

## Pagina unui scenariu

În meniul lateral, la Catalog, grupul Scenarii deschide `/cases?case=<cale>`. Pagina arată toate rulările cazului,
inclusiv cele arhivate, cu modelul cerut, modelul efectiv și analizele.

Corecțiile se scriu pe versiunea exactă a YAML-ului: fiecare notă păstrează amprenta SHA-256 a fișierului citit.
O modificare adaugă o notă nouă. Numele autorului e cel declarat în formular. Consola nu îl autentifică. Verificatorii care au dat
o opinie finalizată apar separat de autorii corecțiilor.

## Pornire

```sh
cd ~/Projects/app-qa/midscene
./run-pilot.sh                                  # ambele scenarii, fereastră Chromium vizibilă, încetinit (SLOW_MO=300)
./run-pilot.sh cases/01-org-and-contact.yaml    # doar scenariul 01, cale relativă la pachet
./run-pilot.sh cases/02-invoice-list-visual.yaml
HEADLESS=true ./run-pilot.sh                    # fără fereastră
./run-pilot.sh --check                          # fără browser: Node Spec + verificarea modelului
```

Verificări offline, fără browser, model sau instanță:

```sh
pnpm typecheck   # tsc --noEmit
pnpm validate    # YAML-urile și schemele Node-urilor
pnpm nodes       # regenerează midscene-node-spec.web.md
```

## Copie instalată, separată de development

Consola de zi cu zi poate rula dintr-o copie instalată, ca lucrul în checkout-ul de development (schimbări de ramură, fișiere pe jumătate scrise) să nu o atingă.

```sh
pnpm install:stable                      # cel mai nou tag de versiune v*
pnpm install:stable --ref main           # sau orice tag, ramură ori commit
pnpm install:stable --prefix /alt/loc    # implicit ~/.local/opt/midscene-qa
pnpm install:stable --app /cale/app  # checkout-ul App folosit de copie
```

Installerul pune în `<prefix>/releases/<versiune>-<commit>/` numai fișierele urmărite de Git din acel commit, rulează acolo `pnpm install --frozen-lockfile --ignore-scripts` și mută linkul `<prefix>/current` pe instalarea nouă. Instalările vechi rămân pe disc: întoarcerea la una e aceeași comandă cu `--ref` pe versiunea ei. O instalare oprită la jumătate nu mută `current` și se reface de la zero la rularea următoare.

Copia caută checkout-ul App la `<prefix>/app`. Installerul face acolo un link către `--app` sau, dacă linkul lipsește, către `../../app` față de checkout-ul din care rulează. Fără el, cazurile `cases/e2e/`, evaluările și eticheta de release nu merg din copie.

Installerul nu pornește, nu oprește și nu repornește nimic. Consola folosește copia abia când directorul ei de lucru e `<prefix>/current` și e repornită. Pentru un serviciu systemd asta înseamnă `WorkingDirectory=<prefix>/current`, apoi restart. După o instalare nouă e nevoie tot de restart: procesul pornit rămâne pe instalarea veche.

Configurația (`~/.config/app-qa/`) și istoricul (`MSQA_DIR`) stau în afara copiei și rămân neschimbate. O consolă pornită din checkout-ul de development în timp ce rulează cea instalată are nevoie de alt `MSQA_DIR` și alt `MSQA_PORT`, altfel ar scrie în același istoric.

## Rapoarte

Fiecare rulare scrie un raport HTML cu replay vizual (screenshot pe fiecare pas, input, output, erori) în `~/Projects/app-qa/midscene/midscene_run/report/`. La final, terminalul afișează calea exactă după `Report:`.

## Ce face `run-pilot.sh`

- Citește cheia LiteLLM din `~/.local/share/app-dev/compose/secrets/litellm.key` în `MIDSCENE_MODEL_API_KEY`, doar la rulare. Cheia nu e scrisă în niciun fișier.
- Model: `sub/glm-5.3-flash`, familia `glm-v`, prin `http://127.0.0.1:4000/v1`. Se schimbă cu `MIDSCENE_MODEL_NAME` și `MIDSCENE_MODEL_FAMILY`.
- Refuză să pornească dacă există `.env` în folder, pentru că `model verify` ar lua valorile din `.env` peste cele din script.
- Fereastra vizibilă pornește pe Wayland (`--ozone-platform=wayland`, `WAYLAND_DISPLAY=wayland-1`), ca `e2e:watch` din apps/e2e.

Rezultatele `midscene-test model verify` din 2026-12-15:

- `sub/glm-5.3-flash` / `glm-v`: 5 din 6 rulări PASS. Rularea picată a dat coordonate în pixeli la localizare.
- `sub/gpt-5.6-luna` / `gpt-5`: 2 din 2 PASS, la fel de rapid.
- `sub/qwen3.8-flash-next` / `qwen3.6`: 2 din 2 PASS, de vreo 10 ori mai lent.
- `sub/mimo-v2.6-pro` / `xiaomi-mimo`: pică la localizare.
- `sub/gpt-5.4-mini` și `sub/gpt-5.4`: LiteLLM răspunde 400, modelul nu e suportat pe contul ChatGPT.

## Node-uri app (`packs/app/nodes/app.ts`)

- `app.pairLogin`: verifică întâi că `/api/health` are eticheta `Test`. Apoi scoate un link de pairing cu `docker compose --project-directory ~/.local/share/app-test/compose exec -T app app pair --email admin@fake.example`, îl deschide și cere ca `/api/auth/session` să fie acel cont. Refuză un link pe alt domeniu. Tokenul nu apare în raport.
- `app.dbRowExists`: citește read-only `/data/app.sqlite` din container, cu același `node -e` ca `apps/e2e/flow/dbSqlite.ts`. Implicit vede doar rândurile create după pornirea fișierului YAML, ca un rând dintr-o rulare veche să nu treacă verificarea. `holds` e opțional și cere ca rândul să aibă valoarea aceea în oricare câmp, pentru câmpurile personalizate, al căror nume conține `${qaId}`.
- `app.dbRowAbsent`: `cube`, `match` și `newOnly`, implicit `false`. Trece când niciun rând nu se potrivește. Implicit caută în toate rândurile, nu doar în cele create după pornirea YAML-ului.
- `app.dbFieldEmpty`: `cube`, `match`, `field` și `newOnly`, implicit `true`. Cere exact un rând potrivit, cu `field` absent sau `null`. Zero rânduri sau mai mult de unul pică pasul.
- Cu `verifyDb: false`, toate trei apar `skipped` (vezi „Verificarea bazei”).
- `app.reload`: reîncarcă pagina.

Variabile opționale: `TARGET_BASE_URL`, `TARGET_TEST_COMPOSE`, `TARGET_SQLITE`, `TARGET_ACCOUNT`, `TARGET_EXPECT_LABEL`.

### Portalul clientului (`app.portal`)

Pasul din `packs/app/nodes/portal.ts` lucrează fără model, doar pe instanța de test:

- `preview` deschide „View as this customer” din sesiunea adminului. `client` deschide portalul ca client intrat cu cod.
- `start` cere un cod, `verify` îl trimite (`right`, `wrong`, `previous`), `meta` citește ce știe pagina de intrare.
- Cererile clientului sunt semnate și trimise în containerul `app`. Secretul și semnătura nu ies de acolo, iar codul nu apare în raport.
- Cazurile 93-99 folosesc doar previzualizarea adminului, prin pași `javascript`. Cazurile 100 și 101 folosesc `app.portal`
  și apar în consolă abia după o repornire, fiindcă pașii se citesc la pornire.

## Scenarii

- `cases/01-org-and-contact.yaml` creează organizația `E2E QA Midscene Org`, o verifică pe ecran și în bază, apoi creează contactul `E2E QA Midscene Contact` legat de ea și îl verifică după reload. Scrie 2 rânduri pe instanța de test la fiecare rulare.
- `cases/02-invoice-list-visual.yaml` deschide `/cubes/invoicing%2Finvoices`, caută, filtrează, deschide meniul de coloane și o factură, și verifică vizual că nu apar erori sau layout stricat. Nu salvează nimic.

Verifică modelurile din nou cu `node scripts/vision-check.mjs <model>...` (test de culoare pe imagine) sau `./run-pilot.sh --check`.

## Caz nou înregistrat LIVE

Un caz nativ nou se creează direct pe app-test. Prima execuție este chiar înregistrarea, deci nu scrii YAML-ul înainte.
Consola Midscene trebuie să fie pornită, iar în folder nu are voie să existe `.env`. Din rădăcina Midscene:

```sh
node --import tsx scripts/record.ts 40-org-rename "Redenumire organizație"
```

Locul cazului în `/cases` se alege la final, opțional:

```sh
node --import tsx scripts/record.ts 40-org-rename "Redenumire organizație" --zone Motor --group "Relații și ștergere"
```

`--zone` și `--group` merg doar împreună, fiecare o dată, în orice ordine. Perechea trebuie să existe exact printre
grupurile zonelor Aplicație, Motor și Fluxuri, altfel scriptul se oprește înainte de browser. YAML-ul primește
etichetele `live`, `zona:<zonă>` și `grup:<grup>`. Fără ele are doar `live` și ajunge în Negrupate până îl muți.

Implicit, sesiunea A intră cu `app.pairLogin` pe contul implicit (`TARGET_ACCOUNT` sau `admin@fake.example`). Pornirea
se schimbă cu cel mult unul dintre flag-urile de mai jos:

- `--role reader` sau `--role admin` face pairing pe rol.
- `--account <adresă>` face pairing pe acel cont. Doar adrese fictive, de tipul `cineva@fake.example`.
- `--no-pair` nu face pairing. A pornește neautentificată, pe `/sign-in`.

```sh
node --import tsx scripts/record.ts 41-reader-lists "Liste văzute de reader" --role reader
```

Slug-ul e doar un nume, fără cale și fără `.yaml`. Browserul se deschide vizibil. După fiecare pas primești captura
și etichetele DOM. Le citești, apoi trimiți o singură linie JSON:

```jsonl
{"app.browser":{"action":"open","cube":"crm/organizations"}}
{"app.browser":{"action":"click","role":"button","name":"<nume exact din etichete>"}}
{"app.browser":{"action":"fill","role":"textbox","name":"<nume exact din etichete>","value":"E2E QA Org ${qaId}"}}
{"app.browser":{"action":"press","role":"textbox","name":"<nume exact din etichete>","key":"Enter"}}
{"app.browser":{"action":"text","text":"E2E QA Org ${qaId}"}}
{"app.reload":{}}
{"app.browser":{"action":"text","text":"E2E QA Org ${qaId}"}}
{"app.dbRowExists":{"cube":"crm/organizations","match":{"name":"E2E QA Org ${qaId}"}}}
finish
```

- `open` primește `cube` și deschide `/cubes/<cube>`. `route` primește `path` și deschide pagina. `at` primește `path`
  și așteaptă până când adresa e exact acea pagină, cu orice query sau hash. `path` e una din paginile fixe din `ROUTES`
  (`packs/app/nodes/browser-step.ts`): `/`, `/team`, `/sign-in`, `/settings` și paginile `/settings/...`.
- `click`, `visible`, `hidden`, `scroll`, `fill`, `value`, `press` și `download` primesc `role` și `name`, copiate exact
  din etichetele primite. Nu ghici etichete. Două elemente potrivite pică pasul.
- `fill` și `value` primesc în plus `value`. `press` primește în plus `key`: `Enter`, `Escape`, `Tab` sau `ArrowDown`.
- `text` cere textul exact, vizibil. `once` cere exact un element vizibil cu acel text, copiile ascunse nu contează.
- Fiecare așteptare se oprește după 10 s. `visible`, `hidden`, `text` și `once` acceptă `waitMs`, de la 1 la 90000,
  pentru un răspuns de chat care durează mai mult.
- `download` dă click și cere o descărcare terminată, nevidă. `extension` e opțional: `csv`, `pdf`, `zip`, `json` sau
  `txt`. Raportul păstrează numele și mărimea, fișierul se șterge după pas.
- `noText` cere ca textul exact să nu fie vizibil; pune înainte un `visible`, ca să știi că pagina s-a încărcat.
- `click` acceptă `prefix: true`, pentru un nume care se termină cu o versiune sau un număr, și `inDialog: true`, pentru un buton care are același nume în dialog și în pagină, și `within: <nume>`, pentru un buton care se repetă în mai multe secțiuni, cu numele secțiunii lui. `last: true`, singur, apasă ultimul buton cu acel nume exact, când secțiunile nu au nume, ca al doilea „Add row” de pe factură.
- `openRow` deschide intrarea din singurul rând de tabel care are o celulă cu exact textul din `cell`.
- `upload` atașează mereu fișierul fix `midscene-test.txt` la singurul input de fișier, sau la cel cu eticheta `name`.
  Nu primește cale și nici conținut.
- În afară de `app.browser` merg `app.reload`, `app.dbRowExists`, `app.dbRowAbsent` și `app.dbFieldEmpty`,
  cu parametrii din „Node-uri app”, plus `app.signIn` și `app.session`, descrise mai jos.
- Datele unice folosesc `${qaId}`. Fără chei, secrete, parole, date personale sau adrese reale.

`app.signIn` merge doar pe app-test. Pe fiecare pagină creează un singur cont `member`, cu o parolă temporară ținută
doar în memorie, și îl refolosește la pașii următori. La teardown contul e dezactivat, nu șters.

- `{"attempt":"wrong"}` încearcă o parolă greșită și cere refuzul.
- `{"attempt":"valid"}` intră cu parola corectă.

`app.session` lucrează cu A, pagina cazului, și B, o a doua sesiune fără cookie-urile lui A:

- `{"action":"switch","to":"B","role":"reader"}` mută pașii următori pe B. Doar prima intrare în B primește `role`,
  implicit `reader`, sau `account` în locul lui. Revenirile la A sau B nu primesc credențiale.
- `{"action":"pair","role":"reader"}` deschide un link de pairing nou în sesiunea curentă. `{"action":"reuse"}`
  redeschide același link, în aceeași sesiune, ca să arate că e refuzat. Niciunul nu confirmă singur: butonul îl apeși
  cu un `click` separat, din etichete.
- `{"action":"assert","state":"authenticated"}` sau `"anonymous"` verifică cine e conectat. La `authenticated` merg
  opțional `role` (`reader`, `admin` sau `member`) și `account`.

Dacă ecranul încă se încarcă, trimite `look` pe o linie: primești o captură și etichete noi, salvate ca
`dom-look-<nr>.txt`, fără să repeți pasul. `look` nu intră în YAML și nici în pașii rulării. Fiecare mesaj are și
`domPath`, calea spre etichetele complete, pentru că `dom` se taie la 6000 de caractere.

`finish` vine pe linie separată. După ultima schimbare cere o probă pozitivă pe ecran: `visible`, `text`, `once`,
`value` sau `download`. Schimbare înseamnă o pagină nouă (`open`, `route`, `app.reload`), o acțiune (`click`, `fill`,
`press`, `upload`, `app.signIn`) sau o sesiune (`app.session` cu `switch`, `pair` sau `reuse`). `hidden` nu e probă,
pentru că trece și pe un ecran încă neîncărcat. Nici `at` nu e, arată doar adresa.

Motor și Fluxuri cer în continuare un `open` și o verificare din bază după ultima schimbare. O verificare din bază
făcută doar înainte de ultimul click nu contează. De aceea exemplul verifică textul și rândul după reload.

Un caz din Aplicație poate rămâne fără bază. Atunci se termină cu un `app.session` `assert` pe lângă proba de pe ecran,
iar YAML-ul primește și eticheta `ui-only`:

```sh
node --import tsx scripts/record.ts 44-sign-in-profile "Profil după autentificare cu parolă" --no-pair --zone Aplicație --group Setări
```

```jsonl
{"app.signIn":{"attempt":"wrong"}}
{"app.session":{"action":"assert","state":"anonymous"}}
{"app.signIn":{"attempt":"valid"}}
{"app.browser":{"action":"route","path":"/settings/profile"}}
{"app.browser":{"action":"visible","role":"heading","name":"<nume exact din etichete>"}}
{"app.session":{"action":"assert","state":"authenticated","role":"member"}}
finish
```

La o ștergere, `app.dbRowAbsent` de la final trece doar dacă, înainte de ultima schimbare, un `app.dbRowExists` sau
`app.dbFieldEmpty` a văzut același rând: același `cube` și același `match`, ordinea cheilor nu contează. Lipsa unui
rând pe care nu l-ai văzut niciodată nu dovedește ștergerea:

```jsonl
{"app.dbRowExists":{"cube":"crm/organizations","match":{"name":"E2E QA Org ${qaId}"}}}
{"app.browser":{"action":"click","role":"button","name":"<nume exact din etichete>"}}
{"app.browser":{"action":"visible","role":"heading","name":"<nume exact din etichete>"}}
{"app.dbRowAbsent":{"cube":"crm/organizations","match":{"name":"E2E QA Org ${qaId}"}}}
finish
```

Abia atunci scriptul scrie `cases/<slug>.yaml`. La eșec nu scrie YAML și nu suprascrie unul existent. Istoricul
scenariului (`/cases?case=<cale>`) păstrează linkul la dovadă.

Înregistrarea creează doar YAML-ul. Nu e o etapă și nu contează pentru niciuna (vezi „Etapele unui scenariu”).

După YAML, scriptul afișează linkul înregistrării și pune singur în coadă validările, pe rând:

1. Reluarea cu `verifyDb=true`, care la un caz nou ia etapa Mare. Scriptul afișează linkul ei și urmărește lotul la
   intervalul cerut de consolă (`pollAfterSeconds`), cel mult o oră.
2. Reluarea cu `verifyDb=false`, cu alt `requestId`, abia după ce prima a trecut: exact o rulare `passed`, cu model,
   lotul terminat, fără `blocked` și fără `stoppedUnverified`. La un caz nou ia etapa Mic.

Puse împreună, ambele ar fi luat etapa Mare. Dacă prima pică, e întreruptă, se termină fără o rulare trecută, nu intră în
coadă, nu poate fi citită sau depășește ora, scriptul se oprește imediat, nu pune a doua reluare și iese cu cod 1.
Dacă a doua nu intră în coadă, iese tot cu cod 1. Nu reîncearcă. Etapa E2E nu pornește automat. O pornești din consolă sau prin MCP după ce Mare și Mic au trecut.
Nicio reluare nu trece garantat.
