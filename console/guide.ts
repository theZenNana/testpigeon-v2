import { readFileSync } from 'node:fs';
import { glyph, html, type Html } from './html.ts';
import type { Run } from './store.ts';

const svg = (file: string) => 'data:image/svg+xml;base64,' + readFileSync(new URL(file, import.meta.url)).toString('base64');
export const mark = svg('./mark.svg');
const cover = svg('./testpigeon.svg');

export const logo = html`<svg class="logo" aria-hidden="true" viewBox="0 0 64 64"><image href="${mark}" width="64" height="64"/></svg>`;

// Both charts use only runs with a test verdict. An interrupted or errored run isn't a failed assertion.
function verdicts(runs: Run[]) {
  const sample = runs.filter(r => r.status === 'passed' || r.status === 'failed').slice(0, 20).reverse();
  if (!sample.length) return html`<p>După primul verdict, aici apar rezultatele testelor tale din browser.</p>`;
  const passed = sample.filter(r => r.status === 'passed').length;
  const percent = Math.round(passed * 100 / sample.length);
  return html`<div class="guide-stats">
    <svg viewBox="0 0 100 100" width="104" height="104" aria-hidden="true">
      <circle cx="50" cy="50" r="42" stroke="var(--bad)" stroke-width="9" fill="none"/>
      <circle cx="50" cy="50" r="42" stroke="var(--ok)" stroke-width="9" fill="none"
        pathLength="100" stroke-dasharray="${percent} 100" transform="rotate(-90 50 50)"/>
      <text x="50" y="56" text-anchor="middle" fill="currentColor" font-size="18" font-weight="700">${percent}%</text>
    </svg>
    <div><strong>${passed} din ${sample.length} cu verdict de succes</strong>
      <div class="guide-ticks">${sample.map(r => {
        const ok = r.status === 'passed';
        const label = (ok ? 'Reușită' : 'Picată') + ' · ' + r.title;
        return html`<a href="/runs/${encodeURIComponent(r.id)}" class="${ok ? 'won' : 'lost'}" title="${label}" aria-label="${label}">${ok ? '✓' : '×'}</a>`;
      })}</div>
      <small>Cel mai recent verdict e în dreapta. Fiecare semn deschide rularea.</small>
    </div>
  </div>`;
}

export function guide(runs: Run[], film?: { run: Run; player: Html }) {
  return html`<div class="guide">
    <div class="head"><h1>Ghid TestPigeon</h1><a class="button primary" href="/cases">${glyph('play')} Alege un scenariu</a></div>
    <img class="guide-cover" width="1200" height="420" src="${cover}" alt="De la primul clic la verdict. Exemplu ilustrat: după Salvează, verificăm dacă apare mesajul Date salvate.">
    <div class="guide-steps">
      <section><small>01 / SCENARIU</small><h2>Ce trebuie să se întâmple?</h2>
        <p>În <a href="/cases">Scenarii</a>, alege un caz și citește pașii. De exemplu, după un clic pe „Salvează”, aștepți confirmarea pe ecran.</p></section>
      <section><small>02 / VIDEO</small><h2>Cum obții filmul?</h2>
        <p>Pornește un test de browser pe ținta de test. Dacă pachetul permite filmarea, browserul înregistrează automat. Filmul apare după închiderea sesiunii.</p>
        <a href="#filme">Vezi redarea ↓</a></section>
      <section><small>03 / ANALIZĂ AI</small><h2>Unde s-a oprit testul?</h2>
        <p>Deschide o <a href="/runs?status=failed">rulare picată</a>. Compară pasul cu imaginea și analiza AI disponibilă. Verdictul inițial rămâne în istoric.</p></section>
    </div>
    <section class="panel"><div class="panel-head"><h2>Ultimele verdicte din browser</h2><a href="/runs">Istoric</a></div>
      ${verdicts(runs)}
    </section>
    <section id="filme"><div class="panel-head"><h2>Filmul unei rulări</h2><a href="/runs?video=1">Toate filmările</a></div>
      ${film ? html`<p><a href="/runs/${encodeURIComponent(film.run.id)}#video">${film.run.title}</a></p>${film.player}`
        : html`<div class="panel">${glyph('video')} Nu există încă un film disponibil. Evaluările fără browser și unele scenarii cu date sensibile nu se filmează.</div>`}
      <p>În <a href="/runs?video=1">Rulări cu video</a>, deschide un rezultat și mergi la Video. Dacă există mai multe filme, alege sesiunea din listă. „Descarcă .mp4” salvează filmul selectat într-un format compatibil cu WhatsApp, iar „Descarcă .webm” păstrează înregistrarea originală.</p>
      <p>În <a href="/runs?photo=1">Rulări cu foto</a> poți verifica un cadru la un anumit pas. Verifică imaginile și datele din ele înainte să le distribui.</p>
    </section>
  </div>`;
}
