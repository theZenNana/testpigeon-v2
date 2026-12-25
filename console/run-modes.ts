// The launch choice on /cases: one set of radios outside every form, read by the page script for the selection, a group
// and a row alike. '' keeps the next stage and sends no mode; any other value sends mode with model=auto, and full and
// playwright also the test target with verifyDb=true.
import { glyph, html } from './html.ts';
import { site } from './site.ts';
import type { Run } from './store.ts';

export const MODES = [
  ['', 'LLM automat', 'Fiecare scenariu rulează etapa lui următoare, ca până acum.'],
  ['full', 'Cap-coadă', 'Mare, mic, apoi E2E, pe app-test cu verificări DB. Scenariile vizuale se opresc după mic.'],
  ['large', 'LLM mare', 'Doar modelul mare, și după o trecere reușită.'],
  ['small', 'LLM mic', 'Doar modelul mic. Cere modelul mare trecut pe versiunea actuală.'],
  ['playwright', 'Playwright E2E', 'Fără model, pe app-test cu verificări DB. Cere mare și mic trecute și un scenariu determinist.'],
] as const;

/** Above the list and outside every live region, so a refresh never resets the choice. The submit joins #batch by form=. */
export const runModes = () => html`<fieldset class="run-modes" data-test-url="${site.testUrl}">
  <legend>Mod de rulare</legend>
  <div class="mode-choices">${MODES.map(([value, label, hint]) =>
    html`<label><input type="radio" name="launchChoice" value="${value}" data-run-mode data-hint="${hint}"${!value && html` checked`}> ${label}</label>`)}</div>
  <p class="muted" data-mode-hint aria-live="polite">${MODES[0][2]}</p>
  <button type="submit" form="batch" class="primary" data-batch-submit disabled>${glyph('play')}Rulează selecția · <span data-selected>0 cazuri selectate</span></button>
</fieldset>`;

export const modeTag = (run: Run) => run.mode === 'full' && html`<span class="tag">Cap-coadă</span>`;
