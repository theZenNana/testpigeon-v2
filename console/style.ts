// The console's one stylesheet, inlined by views.ts: no font, image or file from anywhere else.
// Status colours pass 4.5:1 on their tint in both schemes; every status also has an icon and a word.
export const css = `
:root {
  color-scheme: light dark;
  --bg: #f5f7fb; --surface: #fff; --surface-2: #eff1f4; --line: #dcdfe5; --text: #15181c; --muted: #59616d;
  --accent: #245bc3; --on-accent: #fff;
  --ok: #17663a; --ok-bg: #e2f3e8; --bad: #b42318; --bad-bg: #fde7e4; --warn: #8a4b00; --warn-bg: #fdf0d5;
  --run: #0b5cad; --run-bg: #e1edfb; --idle: #4a525d; --idle-bg: #e9ebef;
  --radius: 12px;
  /* The fine separator inside lists; it follows --line in both schemes. */
  --hair: color-mix(in srgb, var(--line) 60%, transparent);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #101522; --surface: #181f2f; --surface-2: #222c40; --line: #323d55; --text: #e7e9ec; --muted: #9ba3ad;
    --accent: #72adf2; --on-accent: #0a1422;
    --ok: #63d18f; --ok-bg: #15301f; --bad: #ff8b7c; --bad-bg: #3a1a16; --warn: #f2b456; --warn-bg: #33250e;
    --run: #82b8f4; --run-bg: #132539; --idle: #b5bcc5; --idle-bg: #252a31;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); -webkit-font-smoothing: antialiased; }
a { color: var(--accent); text-underline-offset: 2px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
h1 { margin: 0; font-size: 1.65rem; line-height: 1.25; letter-spacing: -0.015em; font-weight: 680; }
h2 { margin: 0 0 10px; font-size: 1rem; line-height: 1.35; font-weight: 650; }
p { margin: 0; }
code, pre { font-family: var(--mono); font-size: 0.85em; }
.muted { color: var(--muted); }
.strong { font-weight: 600; color: var(--text); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.skip { position: absolute; left: 12px; top: -60px; z-index: 10; padding: 8px 14px; background: var(--surface); border-radius: 6px; }
.skip:focus { top: 8px; }

.head { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 16px 24px; margin-bottom: 28px; }
.head .muted { margin-top: 6px; }
.head-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; margin-bottom: 10px; color: var(--muted); }
.back { margin-bottom: 18px; font-size: 0.9rem; }

.button, button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 38px; padding: 0 15px;
  font: inherit; font-size: 0.92rem; font-weight: 600; color: var(--text); text-decoration: none; white-space: nowrap;
  background: var(--surface); border: 1px solid var(--line); border-radius: 6px; cursor: pointer;
}
.button:hover, button:hover { background: var(--surface-2); }
.primary, .primary:hover { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.primary:hover { filter: brightness(1.08); }
.small { min-height: 32px; padding: 0 11px; font-size: 0.85rem; }
button:disabled, fieldset:disabled button { opacity: 0.5; cursor: not-allowed; filter: none; }

.field { display: grid; gap: 5px; min-width: 0; font-size: 0.8rem; font-weight: 600; color: var(--muted); }
select, input[type=search], input[type=text] {
  min-height: 38px; min-width: 0; width: 100%; padding: 0 10px; font: inherit; font-size: 0.92rem; color: var(--text);
  background: var(--surface); border: 1px solid var(--line); border-radius: 6px;
}
input[type=checkbox] { width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent); }
.filters {
  display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 10px; margin-bottom: 14px; padding: 10px 12px;
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
}
.filters .field { flex: 1 1 160px; gap: 3px; }
.filters .grow { flex: 3 1 260px; }
.filter-actions { display: flex; align-items: center; gap: 14px; font-size: 0.9rem; }

.summary { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.chip {
  display: inline-flex; align-items: baseline; gap: 6px; padding: 6px 13px; font-size: 0.87rem; color: var(--muted);
  text-decoration: none; background: var(--surface); border: 1px solid var(--line); border-radius: 999px;
}
.chip b { font-size: 1.02rem; color: var(--text); font-variant-numeric: tabular-nums; }
.chip:hover { border-color: var(--muted); }
.chip[aria-current] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); color: var(--text); }
.chip.s-passed b { color: var(--ok); } .chip.s-failed b { color: var(--bad); } .chip.s-error b { color: var(--warn); }
.chip.s-running b { color: var(--run); } .chip.s-slow, .chip.s-slow b { color: var(--bad); border-color: var(--bad); }

.badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; font-size: 0.78rem; font-weight: 650; line-height: 1.6;
  white-space: nowrap; color: var(--idle); background: var(--idle-bg); border-radius: 999px;
}
.badge.s-passed { color: var(--ok); background: var(--ok-bg); }
.badge.s-failed { color: var(--bad); background: var(--bad-bg); }
.badge.slow { color: #fff; background: #c62f3d; }
.badge.s-error { color: var(--warn); background: var(--warn-bg); }
.badge.s-running, .badge.s-queued { color: var(--run); background: var(--run-bg); }
.badge.s-running .icon { animation: pulse 1.3s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: 0.3; } }
@media (prefers-reduced-motion: reduce) { .badge .icon { animation: none !important; } }
.tag {
  display: inline-block; margin: 2px 4px 2px 0; padding: 1px 8px; font-size: 0.78rem; color: var(--muted);
  text-decoration: none; background: var(--surface-2); border-radius: 4px;
}
a.tag:hover { color: var(--text); }
.tag.warn { color: var(--warn); background: var(--warn-bg); }
.run-tags { margin-top: 5px; }
.tag.release { color: var(--accent); background: var(--run-bg); }
.path { display: block; margin-top: 2px; font-size: 0.78rem; color: var(--muted); overflow-wrap: anywhere; }

.table { overflow-x: auto; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
table { width: 100%; border-collapse: collapse; }
th {
  padding: 10px 14px; text-align: left; font-size: 0.74rem; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase;
  color: var(--muted); border-bottom: 1px solid var(--line); white-space: nowrap;
}
td { padding: 13px 14px; vertical-align: top; border-bottom: 1px solid var(--hair); }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover { background: color-mix(in srgb, var(--surface-2) 60%, transparent); }
td.check, th.check { width: 1%; padding-right: 0; }
.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.destinations > div, .step-shots { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
/* Row and run-page actions: one group, one height, one text size. */
.row-tools { display: flex; flex-wrap: nowrap; align-items: center; justify-content: flex-end; gap: 6px; white-space: nowrap; }
/* A flex form is as tall as its button, so a run form lines up with the plain links next to it. */
.row-tools .direct, .controls .direct { display: flex; }
.row-tools .direct > button { flex-grow: 1; }
.row-tools .small, .row-tools > a { min-height: 36px; padding: 0 8px; font-size: .85rem; font-weight: 600; }
/* A button or link never shrinks below its one-line label: the group wraps whole buttons instead. */
.row-tools > * { flex-shrink: 0; }
.destinations {
  max-height: min(32dvh, 20rem); overflow-y: auto; scrollbar-gutter: stable; scrollbar-color: var(--muted) var(--surface-2);
  padding: 6px 8px 12px; border-bottom: 1px solid var(--line);
  background: linear-gradient(var(--surface), var(--surface)) bottom / 100% 16px no-repeat local,
    linear-gradient(transparent, var(--line)) bottom / 100% 10px no-repeat scroll;
}
.destinations > div + div { border-top: 1px solid var(--line); margin-top: 10px; padding-top: 10px; }
.destinations .chip { white-space: normal; }
.destinations .chip:first-child, .destinations .chip:hover { background: var(--run-bg); color: var(--accent); }
.pill.photo { color: var(--ok); background: var(--ok-bg); }
td .pills { margin-top: 5px; }
.clip { display: -webkit-box; max-width: 38ch; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.used { display: block; font-size: 0.78rem; color: var(--muted); }
.inline-error { margin-top: 6px; font-size: 0.84rem; color: var(--bad); }

.select-all { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 0.9rem; font-weight: 600; color: var(--muted); cursor: pointer; }
summary { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 10px 14px; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary::before { content: "▸"; width: 1ch; color: var(--muted); }
details[open] > summary::before { content: "▾"; }
.callout {
  margin: 0 0 20px; padding: 14px 16px; background: var(--surface); border: 1px solid var(--line);
  border-left: 4px solid var(--muted); border-radius: var(--radius);
}
.callout p + p, .callout p + pre, .callout pre + p { margin-top: 8px; }
.callout.bad { background: var(--bad-bg); border-color: var(--bad); }
.callout.warn { background: var(--warn-bg); border-color: var(--warn); }
.callout.info { border-left-color: var(--accent); }
.callout h2 { margin-bottom: 6px; }
.callout pre, .step-error {
  margin: 0; padding: 10px 12px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text);
  background: color-mix(in srgb, var(--surface) 70%, transparent); border-radius: 6px;
}
.callout ul { margin: 0; padding-left: 20px; }
.flash { border-left-color: var(--accent); }

.meta dt { font-size: 0.74rem; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
.meta dd { margin: 3px 0 0; overflow-wrap: anywhere; }
.meta dd a + a { margin-left: 8px; }

.steps { margin: 0; padding: 0; list-style: none; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.steps li { display: grid; grid-template-columns: 2.2rem 1fr auto; align-items: start; gap: 8px 12px; padding: 13px 16px; border-bottom: 1px solid var(--line); }
.steps li:last-child { border-bottom: 0; }
.steps li.first-failed { background: var(--bad-bg); }
.step-n { color: var(--muted); font-variant-numeric: tabular-nums; }
.step-side { display: flex; align-items: center; gap: 10px; }
.step-side .num { min-width: 4.5rem; text-align: right; color: var(--muted); font-size: 0.86rem; }
.step-error { grid-column: 2 / -1; }

.empty { padding: 48px 24px; text-align: center; color: var(--muted); background: var(--surface); border: 1px dashed var(--line); border-radius: var(--radius); }
.empty h1, .empty h2 { color: var(--text); margin-bottom: 8px; }
.empty a { display: inline-block; margin-top: 12px; }

.launch-bar {
  position: sticky; bottom: 16px; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 14px; min-width: 0; margin: 18px 0 0;
  padding: 14px 18px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
  box-shadow: 0 6px 24px rgb(0 0 0 / 0.08);
}
.launch-bar .field { flex: 1 1 200px; }
.launch-fields { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: flex-end; gap: 14px; min-width: 0; margin: 0; padding: 0; border: 0; }
.selected { display: inline-flex; align-items: center; min-height: 38px; font-size: 0.88rem; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }

dialog {
  width: min(540px, calc(100vw - 32px)); padding: 0; color: var(--text); background: var(--surface);
  border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 24px 64px rgb(0 0 0 / 0.28);
}
dialog::backdrop { background: rgb(12 16 22 / 0.5); }
dialog form { display: grid; gap: 16px; padding: 24px; }
dialog h2 { margin: 0; font-size: 1.15rem; }
dialog .callout { margin: 0; }
.dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 4px; }

@media (max-width: 760px) {
  .steps li { grid-template-columns: 1.6rem 1fr; }
  .step-side .num { text-align: left; min-width: 0; }
}
[hidden] { display: none !important; }
body { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
a { text-decoration: none; }
a:hover { text-decoration: underline; }
button, .button, .chip { min-height: 36px; border-radius: 9px; }
.app-shell { --rail-width: 256px; padding-left: var(--rail-width); }
.rail { position: fixed; inset: 0 auto 0 0; width: var(--rail-width); background: var(--surface); border-right: 1px solid var(--line); overflow-y: auto; overscroll-behavior: contain; }
.sidebar { padding: 26px 13px 18px; display: flex; flex-direction: column; min-height: 100%; gap: 30px; }
.sidebar a { display: flex; gap: 10px; align-items: center; padding: 10px; border-radius: 9px; color: var(--text); font-weight: 550; text-decoration: none; }
.sidebar svg { flex: none; }
.sidebar .brand { padding-block: 0; font-size: 1.1rem; letter-spacing: -.025em; }
.brand small { display: block; color: var(--muted); font-size: .79rem; font-weight: 500; letter-spacing: 0; }
.logo { display: inline-block; flex: none; width: 36px; height: 36px; }
.mobile .logo { width: 26px; height: 26px; }
.guide { max-width: 1200px; margin: auto; }
.guide-cover { display: block; width: 100%; height: auto; }
.guide-steps { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,245px),1fr)); gap: 24px; margin: 32px 0; }
.guide-steps small { color: var(--accent); font: 700 .8rem var(--mono); letter-spacing: .08em; }
.guide-steps h2 { margin: 8px 0; }
.guide p { margin: 8px 0; line-height: 1.65; }
.guide #filme { margin-top: 32px; scroll-margin-top: 24px; }
.guide-stats { display: flex; gap: 22px; align-items: center; flex-wrap: wrap; }
.guide-stats div { flex: 1 1 260px; }
.guide-ticks { display: flex; flex-wrap: wrap; gap: 4px; margin: 10px 0; }
.guide-ticks a { display: grid; place-items: center; border-radius: 5px; flex: 1 1 26px; max-width: 44px; height: 36px; text-decoration: none; font-weight: bold; }
.guide-ticks a:hover { outline: 2px solid currentColor; }
.guide-ticks .won { color: var(--ok); background: var(--ok-bg); }
.guide-ticks .lost { color: var(--bad); background: var(--bad-bg); }
.sidebar nav a { min-height: 44px; margin-bottom: 4px; font-size: .91rem; }
.sidebar nav a:hover, .recent-row:hover, .health-row:hover { background: var(--surface-2); }
.sidebar a[aria-current], .pill.film, .quick { background: var(--run-bg); color: var(--accent); }
.sidebar b { margin-left: auto; border-radius: 7px; padding: 1px 6px; background: var(--surface-2); font-size: .83rem; white-space: nowrap; flex-shrink: 0; }
.sidebar b.pulse { animation: pulse 2s infinite; background: var(--accent); color: var(--on-accent); }
.sidebar h2 { margin: 25px 10px 12px; color: var(--muted); font-size: .72rem; text-transform: uppercase; letter-spacing: .1em; }
.tree summary { min-height: 38px; flex-wrap: nowrap; gap: 0; padding: 0; }
.tree summary::before { width: 28px; text-align: center; flex-shrink: 0; }
.tree summary:hover::before { color: var(--accent); }
.sidebar .tree a { flex: 1; min-width: 0; min-height: 36px; margin: 0; padding: 6px 10px 6px 6px; gap: 6px; }
.tree a span { min-width: 0; }
.tree .children { margin: 2px 0 6px 14px; padding-left: 18px; border-left: 1px solid var(--line); }
.sidebar .children a { font-size: .86rem; font-weight: 450; }
.tree small { padding-left: 6px; }
.sidebar .tree a[aria-current] { color: var(--accent); font-weight: 650; background: var(--run-bg); }
.tree [aria-current] b { color: var(--on-accent); background: var(--accent); }
.sidebar footer { display: grid; gap: 5px; color: var(--muted); margin-top: auto; border-top: 1px solid var(--line); padding: 18px 10px 4px; }
[data-connection], .good { color: var(--ok); }
.bad-text { color: var(--bad); }
.mobile { display: none; }
#drawer { margin: 0; width: min(292px, 94vw); height: 100dvh; max-height: none; border-radius: 0; }
#drawer form { padding: 12px; }
#drawer .sidebar { min-height: calc(100dvh - 65px); }
main { max-width: 1600px; margin: auto; padding: clamp(18px, 3vw, 46px); }
.head { align-items: center; }
.head > *, .split > *, .panel, details, .steps li > *, .table { min-width: 0; }
h1 { font-size: clamp(1.5rem, 2.2vw, 2rem); letter-spacing: -.035em; }
h2 { font-size: 1.09rem; }
.panel, .table, .filters { border: 1px solid var(--line); background: var(--surface); border-radius: var(--radius); }
.panel { padding: clamp(14px, 1.5vw, 22px); box-shadow: 0 2px 4px #10193805; }
.panel-head, .pager, .controls, .jump, .crumb, .pills { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.panel-head { justify-content: space-between; margin-bottom: 14px; }
.panel-head h2 { margin: 0; }
.panel-head .controls { margin: 0; gap: 14px; }
.kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 16px; }
.kpi { display: flex; flex-direction: column; color: var(--muted); font-size: .86rem; }
.kpi > span { font-size: .96rem; font-weight: 600; }
.kpi strong { font-size: 2rem; color: var(--text); letter-spacing: -.04em; margin: 5px 0; }
.kpi:hover { border-color: var(--accent); text-decoration: none; }
.health { margin-top: 20px; }
.health-row, .recent-row { display: grid; align-items: center; gap: 16px; border-top: 1px solid var(--line); padding: 12px 4px; color: var(--text); }
.health-row:hover, .recent-row:hover { text-decoration: none; }
.health-row { grid-template-columns: minmax(110px, 1fr) 2fr auto; }
.health-row span, .recent-row small { font-size: .86rem; color: var(--muted); }
.meter { display: block; width: 100%; height: 8px; border-radius: 5px; background: var(--surface-2); overflow: hidden; }
.kpi .meter { margin-bottom: 6px; }
.meter .s-passed { fill: #18aa72; }
.meter .s-failed { fill: #e85a66; }
.meter .s-error { fill: #f29a32; }
.meter .s-active { fill: #488cf2; }
.meter .s-other { fill: var(--line); }
.split { display: grid; gap: 18px; grid-template-columns: minmax(0,58fr) minmax(0,42fr); margin-top: 20px; align-items: start; }
.recent { grid-template-columns: repeat(3, minmax(0,1fr)); }
.recent-row { grid-template-columns: auto minmax(0,1fr); }
.recent-row img, .poster { object-fit: cover; border-radius: 7px; border: 1px solid var(--line); }
.poster { display: grid; place-items: center; width: 96px; height: 60px; background: var(--surface-2); }
.pills { gap: 4px; }
.pill { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; padding: 4px 10px; color: var(--text); background: var(--surface-2); border-radius: 24px; font-size: .84rem; white-space: nowrap; font-weight: 600; }
.filters .controls { gap: 8px; margin: 0; }
.chip[aria-pressed=true], .chip[aria-current] { border-color: var(--accent); background: var(--run-bg); color: var(--accent); }
.chip.s-active b, .chip.s-queued b { color: var(--run); }
.summary .chip { align-items: center; min-height: 38px; }
.filters .summary { flex-basis: 100%; margin: 0; }
.filters .chip { min-height: 38px; border-radius: 22px; }
.pager { justify-content: flex-end; color: var(--muted); padding: 8px 0; font-size: .9rem; }
.pager span:first-child { margin-right: auto; }
tr[data-href] { cursor: pointer; }
/* Top-aligned cells keep each row's first lines (title, status, model, actions) on one reading line. */
td { vertical-align: top; font-size: .93rem; }
td[data-label="Caz"] > a.strong { display: inline-block; font-size: .95rem; line-height: 1.35; overflow-wrap: break-word; }
.path, .used, .scenario-summary { line-height: 1.4; }
td[data-label="Caz"] { min-width: 160px; }
td[data-label="Model / Țintă"] { max-width: 210px; }
td time { display: block; font-size: .85rem; }
.last time { margin-top: 4px; color: var(--muted); }
.actions a { display: inline-flex; align-items: center; min-height: 36px; }
summary { align-items: center; min-height: 52px; }
.quick { border-color: transparent; }
.quick:hover { border-color: var(--accent); }
.launch-bar { z-index: 3; gap: 8px; }
.launch-fields { flex: 1 1 560px; gap: 10px; }
.launch-bar button { padding-inline: 11px; }
.launch-bar [data-port-note] { order: 5; flex-basis: 100%; font-size: .82rem; }
.inline-error .strong { color: inherit; }
.filters[action="/runs"] { margin-bottom: 4px; }
.filters[action="/runs"] .field { flex-basis: 135px; }
.filters[action="/runs"] .grow { flex-basis: 210px; }
.controls:empty { display: none; }
@media (min-width: 901px) {
  .launch-bar { padding: 10px 12px; }
  .launch-bar .field span:last-child:not(:first-child) { line-height: 1.25; }
}
.launch-bar .field { flex: 1 1 145px; }
.selected { font-weight: 650; color: var(--text); }
.crumb { color: var(--muted); }
.crumb h1 { font-size: 1.5rem; color: var(--text); }
.eyebrow { margin: 10px 0 0; }
.jump { gap: 8px; margin: -8px 0 18px; }
.jump a { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; background: var(--surface); border: 1px solid var(--line); padding: 0 12px; border-radius: 9px; color: var(--text); font-size: .85rem; font-weight: 600; }
.controls { margin: 14px 0 8px; }
.queue, .run-error { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; }
.run-error { padding: 10px 14px; margin-bottom: 14px; }
.run-error > div:first-child { flex: 1 1 26rem; min-width: 0; }
.run-error h2 { font-size: 1rem; margin-bottom: 2px; }
.run-error summary, .analysis summary, .review summary, .review-request summary { min-height: 30px; padding: 3px 0; color: var(--accent); }
/* The run's analysis under the title: a quiet label until there is one, then a box that wraps on any phone. */
.analysis { margin: -10px 0 18px; font-size: .85rem; color: var(--muted); }
.analysis:has(h2) { padding: 10px 14px; font-size: 1rem; color: var(--text); background: var(--surface); border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: var(--radius); }
.analysis h2 { font-size: 1rem; margin-bottom: 4px; }
.analysis-body { max-width: 75ch; white-space: pre-line; overflow-wrap: anywhere; }
.analysis-meta { margin-top: 2px; font-size: .85rem; color: var(--muted); }
.analysis-meta a { display: inline-flex; align-items: center; min-height: 36px; }
.analysis details .analysis-entry { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); }
/* The AI review: an outlined badge, so it never reads as the verdict, and its opinions under it. */
.review-badge { background: none; border: 1px solid currentColor; white-space: normal; }
.review-badge.r-validated { color: var(--ok); } .review-badge.r-attention { color: var(--warn); } .review-badge.r-pending { color: var(--run); }
.review-live { display: block; margin-top: 4px; }
.review { font-size: .9rem; }
.review-entry { margin-top: 6px; }
.review-body { max-width: 75ch; white-space: pre-line; color: var(--muted); }
.review-request { margin: 0 0 18px; }
.review-request form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; width: min(100%, 34rem); padding: 10px 0 0; }
.review-request fieldset { display: grid; gap: 4px; margin: 0; padding: 0; border: 0; }
.review-request legend { font-size: .8rem; font-weight: 600; color: var(--muted); }
.review-request label, .pick { display: flex; align-items: center; gap: 8px; min-height: 36px; cursor: pointer; }
.review-request button { justify-self: start; }
.review-request form, .review-request select, .review-request fieldset { min-width: 0; max-width: 100%; }
.lucide { flex: none; vertical-align: middle; }
.model-value { display: inline-flex; align-items: center; gap: 6px; font-size: .85rem; font-weight: 600; }
.model-value .lucide, .field .lucide { color: var(--accent); }
.pill { gap: 6px; border-radius: 6px; min-height: 32px; }
.pill.photo { color: var(--ok); background: var(--ok-bg); }
.jump a { gap: 6px; }
.jump > a .lucide, #pasi h2 .lucide { color: var(--warn); }
.panel h2 > .lucide { margin-right: 6px; }
.case-policy { display: grid; gap: 4px; min-width: 0; }
.case-policy small { color: var(--muted); font-size: .76rem; }
.case-policy .reviewers { color: var(--text); font-size: .8rem; line-height: 1.4; }
.review-toggle { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.review-toggle button { min-height: 32px; padding: 2px 8px; font-size: .75rem; border-radius: 6px; }
.review-toggle [aria-checked=true] { color: var(--ok); background: var(--ok-bg); border-color: transparent; }
.review-toggle [aria-checked=false] { color: var(--muted); background: var(--surface-2); }
.policy-edit { justify-self: start; color: var(--accent); border: 0; padding: 0; min-height: 32px; background: none; }
.reviewers { max-width: 28ch; overflow-wrap: anywhere; }
.scenario-summary { margin-top: 4px; color: var(--muted); font-size: .78rem; overflow-wrap: anywhere; }
.case-policy .model-value { max-width: 28ch; }
td[data-label="Execuție / Verificare"] { min-width: 180px; }
.review-live .review-badge { font-size: .72rem; padding: 2px 5px; }
.review-badge.r-none { color: var(--muted); }
/* One model per 24px line under the list badge; the word says the status, the color only repeats it. */
.review-models { display: grid; margin-top: 2px; font-size: .78rem; line-height: 24px; overflow-wrap: anywhere; }
.review-models a { font-weight: 600; }
.review-models .m-confirmed { color: var(--ok); } .review-models .m-queued, .review-models .m-running { color: var(--run); }
.review-models .m-disputed, .review-models .m-unclear, .review-models .m-error { color: var(--warn); } .review-models .m-missing { color: var(--muted); }
.path { color: var(--muted); font-size: .74rem; }
.exceptions { margin-top: 16px; }
.exceptions p + p { padding-top: 8px; }
[data-review-settings] fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
[data-review-settings] label:has(input[type=checkbox]) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 36px; }
[data-review-settings] input[type=checkbox] { flex: none; }
[data-review-count] { color: var(--muted); font-size: .85rem; }
[data-review-count]:empty { display: none; }
#case-settings { max-height: calc(100dvh - 24px); overflow-y: auto; }
#case-settings form { gap: 12px; }
@media (min-width: 1280px) {
  /* Air goes between rows, never between columns: 1280px has no width to spare. */
  th { padding: 8px 12px; }
  td { padding: 12px; }
  td .review-badge { overflow-wrap: normal; }
  td.actions { width: 1%; }
  #cases-live td[data-label="Caz"] { width: 30%; }
  /* Room for "Fable · Confirmă" on one line; a wrapped badge keeps a small radius instead of turning into a circle. */
  #runs-live .review-live { min-width: 108px; }
  #runs-live .review-live:has(.review-models) { min-width: 170px; }
  #runs-live .review-live .review-badge { border-radius: 12px; }
}
@media (min-width: 1280px) and (max-width: 1439px) {
  #runs-live :is(th, td) { padding-inline: 5px; }
  #runs-live tr > :first-child { padding-left: 12px; }
  #runs-live tr > :last-child { padding-right: 12px; }
}
/* Below 1280px the action column no longer fits beside the others, so both tables turn into cards:
   the case on top, the facts in columns, the actions last. */
@media (max-width: 1279px) {
  .table { overflow: visible; background: none; border: 0; box-shadow: none; }
  table, tbody { display: block; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  tbody tr { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); margin-bottom: 12px; padding: 6px 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
  td, td[data-label], tbody tr:last-child td { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; justify-items: start; gap: 3px; min-width: 0; max-width: none; padding: 6px 14px; border: 0; }
  td[data-label]::before { content: attr(data-label); font-size: .74rem; font-weight: 650; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
  td.check, td[data-label="Caz"], td.actions { grid-column: 1 / -1; }
  td.check { order: -2; display: block; width: auto; padding-top: 8px; }
  td.check:empty { display: none; }
  #runs-live td[data-label="Media"]:empty { display: none; }
  td[data-label="Caz"] { order: -1; }
  td[data-label="Caz"]::before { display: none; }
  .row-tools { flex-wrap: wrap; justify-content: flex-start; }
  .clip { max-width: none; }
}
@media (max-width: 760px) {
  #cases-live td[data-label="Caz"] { padding-bottom: 10px; }
  tbody tr { grid-template-columns: minmax(0, 1fr); }
  .row-tools .small, .row-tools > a, .jump a { min-height: 40px; padding: 0 12px; }
  .long { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .jump { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .jump .pills { display: contents; }
  .case-policy { grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; }
  .case-policy .model-value, .case-policy .reviewers { grid-column: 1; }
  .case-policy .review-toggle { grid-column: 1; }
  .case-policy .policy-edit { grid-column: 2; grid-row: 1 / 4; align-self: center; }
  .review-toggle button, .policy-edit { min-height: 44px; }
  #case-settings form { padding: 16px; }
  #case-settings .dialog-actions { position: sticky; bottom: -16px; padding: 12px 0; background: var(--surface); }
}
/* A run page: the quiet analysis label, the review badge and its request share one line until one of them opens. */
.run-notes { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; margin: -10px 0 18px; }
.run-notes > * { margin: 0; min-width: 0; }
.run-notes > .analysis:has(h2), .run-notes > .review:has(.review-entry), .run-notes > .review-request[open] { flex-basis: 100%; }
.run-error .controls { margin: 0; }
.run-error pre { max-height: 40dvh; overflow-y: auto; }
#media { display: grid; gap: 18px; }
video { display: block; width: 100%; max-height: 72dvh; aspect-ratio: 16/9; border-radius: 8px; background: #101520; object-fit: contain; }
[data-video-select] { margin-top: 12px; }
.carousel { display: grid; gap: 10px; min-width: 0; margin-top: 12px; }
/* The box keeps its height whatever the image, so changing the capture never moves the page. */
.stage { display: block; overflow: hidden; border-radius: 10px; background: #101520; cursor: zoom-in; }
.stage img { display: block; width: 100%; aspect-ratio: 16/10; max-height: 70dvh; object-fit: contain; }
[data-swipe] { touch-action: pan-y pinch-zoom; }
.shot-bar { display: flex; align-items: center; gap: 8px; min-width: 0; }
.shot-bar output { flex: none; white-space: nowrap; }
.shot-bar [data-shot-title] { flex: 1; min-width: 0; margin: 0; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shot-bar button { flex: none; min-width: 44px; min-height: 44px; padding: 0; }
.shot-text { margin: 0; overflow-wrap: anywhere; }
.shot-text:empty { display: none; }
.shots { position: relative; display: flex; gap: 8px; margin: 0; padding: 2px 2px 6px; overflow-x: auto; overscroll-behavior-x: contain; scroll-behavior: smooth; list-style: none; }
.shots li { flex: none; width: 120px; }
.shots a, .step-shots a { display: block; cursor: zoom-in; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; color: var(--text); }
.shots a { cursor: pointer; border: 2px solid var(--line); border-radius: 8px; }
.shots a:hover, .step-shots a:hover { border-color: var(--accent); text-decoration: none; }
.shots a[aria-current="true"] { border-color: var(--accent); background: var(--run-bg); }
.shots img, .step-shots img { display: block; width: 100%; aspect-ratio: 16/10; object-fit: contain; background: #101520; }
.shot-cap { display: block; padding: 3px 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: .8rem; }
.shots [aria-current="true"] .shot-cap { color: var(--text); font-weight: 700; }
@media (prefers-reduced-motion: reduce) { .shots { scroll-behavior: auto; } }
dialog.viewer { width: 100vw; max-width: none; height: 100dvh; max-height: none; border: none; border-radius: 0; background: #090e17; color: #fff; }
body:has(.viewer[open]) { overflow: hidden; }
.viewer form { grid-template-rows: auto minmax(0,1fr) auto; grid-template-columns: minmax(0,1fr); height: 100%; padding: 16px; gap: 12px; }
@media (max-width: 400px) {
  .viewer form { padding: 10px; }
  .head .row-tools { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; }
}
.viewer img { width: 100%; height: 100%; object-fit: contain; }
.viewer-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.viewer-head button { margin-left: auto; }
.viewer a { color: #a9ccff; }
.viewer button { background: #212c40; color: white; border-color: #475775; }
.viewer button:hover { background: #334365; }
.step-body { grid-column: 2 / -1; }
.step-body:not(:has(> *)) { display: none; }
.step-body pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0; padding: 10px; border-radius: 8px; background: var(--surface-2); }
.step-body pre.step-input { font: inherit; background: none; padding: 0; }
.step-output { margin: 6px 0; overflow-wrap: anywhere; }
.step-body .step-error { color: var(--bad); background: var(--bad-bg); }
.step-body summary { padding: 4px 0; min-height: 36px; color: var(--accent); font-size: .92rem; }
.tasks section { border-left: 2px solid var(--line); padding-left: 12px; margin-block: 12px; }
.step-shots { margin-top: 8px; }
.step-shots a { width: 108px; border-radius: 7px; }
.step-shots .same-shot { display: inline-flex; align-items: center; width: auto; min-height: 44px; padding: 6px 12px; color: var(--accent); }
.lower { grid-template-columns: minmax(0,68fr) minmax(0,32fr); }
.meta { display: grid; gap: 12px; margin: 0; }
progress { display: block; width: 100%; height: 6px; margin-top: 10px; accent-color: var(--accent); }
.first-failed progress { accent-color: var(--bad); }
:target { scroll-margin-top: 14px; }
.steps :target { outline: 2px solid var(--accent); }
@media (max-width: 1180px) {
  .recent { grid-template-columns: minmax(0,1fr); }
  .kpis { grid-template-columns: repeat(2, minmax(0,1fr)); }
  .kpis a:first-child { grid-column: 1 / -1; }
  .health-row { grid-template-columns: 1fr 2fr; gap: 6px; }
  .health-row span { grid-column: 1 / -1; }
  .steps li { grid-template-columns: 1.6rem minmax(0,1fr); }
  .step-side { grid-column: 2; }
}
@media (max-width: 900px) {
  .split { grid-template-columns: minmax(0,1fr); }
  .launch-bar { position: sticky; bottom: 4px; max-height: 44dvh; overflow-y: auto; }
  .launch-bar:has([data-clear]:disabled) { position: static; }
}
@media (max-width: 760px) {
  .app-shell { padding-left: 0; }
  .rail { display: none; }
  .mobile { display: flex; align-items: center; gap: 12px; padding: 10px 14px; background: var(--surface); border-bottom: 1px solid var(--line); }
  .mobile small { margin-left: auto; }
  main { padding: 18px 12px; }
  .kpis { gap: 8px; }
  .head { margin-bottom: 18px; }
  .summary { gap: 5px; }
  .launch-bar { padding: 10px; }
  .launch-fields { flex-basis: 100%; }
  .launch-bar .field { flex-basis: 125px; }
  .steps li { padding: 10px; }
  .step-side { flex-wrap: wrap; }
  button, .button, .chip { min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; } }
/* A scenario's qualification: badge, chip and tag at one 27px height, the current stage outlined in accent, and the
   state on its own line, green once complete and red when the current stage failed. Last, so it beats the 40px chips. */
.stages > :is(.badge, .chip, .tag) {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 27px; margin: 0; padding: 0 7px;
  font-size: .8rem; font-weight: 600; line-height: 1.2; white-space: nowrap;
  border: 1px solid transparent; border-radius: 999px; box-shadow: none;
}
.stages .lucide { width: 14px; height: 14px; }
.stages > [aria-current] { border-color: var(--accent); }
.stages > .strong { flex-basis: 100%; font-size: .85rem; color: var(--accent); }
.stages:not(:has([aria-current])) > .strong { color: var(--ok); }
.stages:has(> .s-failed[aria-current]) > .strong { color: var(--bad); }
/* /cases and /runs: a shorter gap under the title, before the tabs. */
.head:has(~ #kinds-live) { margin-bottom: 14px; }
/* Every case list is one flat table: select-all on the left, Rulează for the shown rows on the right. */
.flat-tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; margin-bottom: 8px; }
.flat-tools .select-all { margin: 0; }
/* /cases run modes, no box: legend, radio options and the selection's submit on one row, the submit pushed right by
   order and margin, the hint on its own row under them. A floated legend is an ordinary flex item. */
fieldset.run-modes { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; min-width: 0; margin: 0 0 12px; padding: 0; border: 0; }
fieldset.run-modes legend { float: left; padding: 0; font-size: .8rem; font-weight: 650; color: var(--muted); white-space: nowrap; }
fieldset.run-modes .mode-choices { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
fieldset.run-modes label {
  display: inline-flex; align-items: center; gap: 7px; min-height: 36px; padding: 0 12px; font-size: .87rem; font-weight: 600;
  white-space: nowrap; background: var(--surface); border: 1px solid var(--line); border-radius: 9px; box-shadow: none; cursor: pointer;
}
fieldset.run-modes label:hover { background: var(--surface-2); }
fieldset.run-modes input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
/* Checked reads three ways: the radio dot, a 2px accent outline and the accent tint. */
fieldset.run-modes label:has(input:checked) { color: var(--accent); background: var(--run-bg); border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
fieldset.run-modes label:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
fieldset.run-modes input:focus-visible { outline: none; }
fieldset.run-modes [data-mode-hint] { order: 2; flex-basis: 100%; margin: 0; font-size: .8rem; line-height: 1.4; color: var(--muted); }
fieldset.run-modes [data-batch-submit] { order: 1; margin-left: auto; }
/* 1280px leaves ~946px beside the rail; the default row needs ~1040px, this one ~915px. Narrower, it wraps as usual. */
@media (min-width: 1181px) and (max-width: 1360px) {
  fieldset.run-modes { column-gap: 8px; }
  fieldset.run-modes legend { font-size: .76rem; }
  fieldset.run-modes .mode-choices { gap: 4px; }
  fieldset.run-modes label { gap: 5px; padding: 0 8px; font-size: .82rem; }
  fieldset.run-modes input { width: 14px; height: 14px; }
  fieldset.run-modes [data-batch-submit] { padding: 0 10px; font-size: .86rem; }
}
/* Phone: options full width, then the hint, then a full-width submit. */
@media (max-width: 760px) {
  fieldset.run-modes label { flex: 1 1 auto; min-height: 40px; }
  fieldset.run-modes :is(.mode-choices, [data-batch-submit]) { flex-basis: 100%; }
  fieldset.run-modes [data-batch-submit] { order: 3; }
}
`;
