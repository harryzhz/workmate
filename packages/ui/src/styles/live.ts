export const LIVE_CSS = `
.wm-live {
  --live-accent: color-mix(in srgb, var(--dsw-alias-state-success-primary) 58%, var(--dsw-alias-label-primary));
  --live-rule: var(--dsw-alias-border-l2);
  --live-muted: var(--dsw-alias-label-secondary);
  --live-paper: var(--dsw-alias-bg-base);
  container: live / inline-size;
  width: 100%; min-width: 0;
  color: var(--dsw-alias-label-primary); font: 14px/1.55 var(--dsw-font-family);
  overflow-wrap: anywhere; font-variant-numeric: tabular-nums;
}
.wm-live * { box-sizing: border-box; min-width: 0; }
.wm-forecast { display: grid; gap: 12px; }
.wm-forecast-history ul { list-style: none; padding: 0; margin: 4px 0 0; max-height: 14rem; overflow: auto; }
.wm-forecast-history li { display: flex; flex-wrap: wrap; gap: 0 12px; padding: 6px 0; border-top: 1px solid var(--live-rule); }
.wm-forecast-history b { min-width: 6em; }
.wm-live-row, .wm-live-actions { display: flex; gap: 10px; align-items: center; }
.wm-live-row { justify-content: space-between; }
.wm-live-actions { flex-wrap: wrap; gap: 7px; }
.wm-live strong, .wm-live em { font-style: normal; color: var(--live-accent); }
.wm-live small { color: var(--live-muted); font-size: 12px; }
.wm-live h3 { font-size: clamp(20px, 3.4cqi, 26px); font-weight: 620; line-height: 1.3; margin: 0; }
.wm-live p { margin: 7px 0 0; color: var(--live-muted); white-space: pre-wrap; }
.wm-live canvas { color: var(--live-accent); display: block; width: 100%; height: 164px; margin-block: 8px; }
.wm-live label { font-size: 13px; }
.wm-live input[type=range] { display: block; width: 100%; height: 22px; margin: 4px 0 0; appearance: none; background: transparent; cursor: pointer; }
.wm-live input[type=range]::-webkit-slider-runnable-track {
  height: 4px; border-radius: 8px; background: linear-gradient(to right, var(--live-accent) var(--progress), var(--live-rule) var(--progress)); }
.wm-live input[type=range]::-webkit-slider-thumb {
  appearance: none; margin-top: -7px; width: 18px; height: 18px; border: 2px solid var(--live-accent);
  border-radius: 50%; background: var(--live-paper); }
.wm-live input[type=range]::-moz-range-track { background: var(--live-rule); }
.wm-live input[type=range]::-moz-range-progress { background: var(--live-accent); }
.wm-live button:not(.fb-seg-tab) { background: var(--live-paper); border: 1px solid var(--live-rule);
  color: inherit; border-radius: 8px; padding: 5px 10px; font: inherit; font-size: 13px; font-weight: 550; flex-shrink: 0; cursor: pointer; }
.wm-live button:disabled { opacity: .48; cursor: default; }
.wm-live button:not(.fb-seg-tab):is(:hover:not(:disabled),[aria-expanded=true],[aria-pressed=true]) {
  background: color-mix(in srgb, var(--live-accent) 10%, var(--live-paper)); color: var(--live-accent);
  border-color: color-mix(in srgb, var(--live-accent) 35%, transparent); }
.wm-live input:not([type=range]) { width: 100%; background: var(--live-paper);
  border: 1px solid var(--live-rule); padding: 9px 12px; font: inherit; color: inherit; border-radius: 12px; }
.wm-live :focus-visible { outline: 2px solid var(--dsw-alias-border-focus); outline-offset: 2px; }
.wm-live.wm-program {
  --live-ink: var(--dsw-alias-label-primary);
  --live-tint: color-mix(in srgb, var(--live-ink) 4%, var(--live-paper));
  --live-action: color-mix(in srgb, var(--dsw-alias-accent-primary, var(--live-accent)) 78%, var(--live-ink));
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px 8px; align-items: start;
  padding-block: 6px; max-width: 800px; margin-inline: auto;
}
.wm-program > :is(small, [role=status], .wm-page-next) { grid-column: 1 / -1; }
.wm-page-next { justify-self: end; }
.wm-page-tools { position: relative; grid-area: 1 / 2; z-index: 1; }
.wm-program .wm-page-tools > button:not(.fb-seg-tab) {
  display: grid; place-content: center; width: 32px; height: 32px; padding: 0;
  white-space: nowrap; font-size: 16px; line-height: 1; letter-spacing: 1px;
  border-color: transparent; color: var(--live-muted); background: transparent;
}
.wm-page-options {
  position: absolute; inset-block-start: calc(100% + 4px); inset-inline-end: 0;
  display: grid; width: min(164px, 96cqi); padding: 5px; gap: 2px; border-radius: 12px;
  background: var(--live-paper); border: 1px solid var(--live-rule);
  box-shadow: 0 4px 18px color-mix(in srgb, var(--live-ink) 10%, transparent);
}
.wm-page-options button:not(.fb-seg-tab) { text-align: start; border-color: transparent; font-weight: 450; }
.wm-page-options input[readonly] { font-size: 12px; }
.wm-program-view { grid-area: 1 / 1; overflow: auto; padding: 4px; margin-block: -4px; }
.wm-live.wm-program.wm-sandbox { grid-template-columns: minmax(0, 1fr); max-width: none; padding: 0; gap: 8px; }
.wm-sandbox > .wm-page-tools { grid-area: 1 / 1; justify-self: end; }
.wm-sandbox > .wm-program-view { position: relative; grid-area: 2 / 1; padding: 0; margin: 0; overflow: visible; }
.wm-sandbox .wm-page-options small { padding: 4px 10px; }
.wm-stream-pulse {
  position: absolute; inset-block-start: 8px; inset-inline-end: 8px; pointer-events: none;
  width: 6px; height: 6px; border-radius: 50%; background: var(--live-action); opacity: .7;
}
@keyframes wm-stream-pulse { from { opacity: .35; } to { opacity: .9; } }
@media (prefers-reduced-motion: no-preference) {
  .wm-stream-pulse { animation: wm-stream-pulse 1s ease-in-out infinite alternate; }
}
.wm-sandbox iframe[inert] { pointer-events: none; }
.wm-sandbox iframe { display: block; border: 0; width: 100%; height: 300px; }
.wm-program-view:has(> :is(section,div) > h3:first-child) { grid-column: 1 / -1; }
.wm-program-view > :is(section,div) > h3:first-child { padding-inline-end: 40px; }
.wm-program-view :is(section,div):not(.wm-live-actions,.wm-live-row) { display: grid; gap: 16px; align-content: start; }
.wm-program-view h3 { color: var(--live-ink); font-size: clamp(21px, 4cqi, 28px); line-height: 1.25; letter-spacing: -.025em; }
.wm-program-view p { margin: 0; line-height: 1.6; color: var(--live-muted); }
.wm-program-view :is(h3,p) + p { margin-top: -8px; }
.wm-program-view strong { color: var(--live-ink); font-weight: 650; }
.wm-program-view :is(ul,ol) { margin: 0; padding-inline-start: 1.4em; }
.wm-program-view svg { display: block; color: var(--live-ink); fill: currentColor; width: 100%;
  max-height: min(38vh, 290px); height: auto; }
.wm-program-view svg text { font-family: var(--dsw-font-family); }
.wm-program-view table { width: 100%; border-collapse: collapse; text-align: start; }
.wm-program-view :is(th,td) { text-align: start; padding: 8px; border-bottom: 1px solid var(--live-rule); }
.wm-program-view th { font-size: 12px; color: var(--live-muted); font-weight: 550; }
.wm-program-view .wm-live-actions { gap: 8px; }
.wm-program-view .wm-live-grid > div:not(.wm-live-actions) { gap: 6px; }
.wm-program-view .wm-live-grid > div:not(.wm-live-actions) p { margin: 0; }
.wm-program-view .wm-live-grid > div:not(.wm-live-cell,.wm-live-actions) {
  padding: clamp(10px, 3cqi, 18px); border-radius: 12px; background: var(--live-tint);
}
.wm-program-view .wm-live-cell {
  background: color-mix(in srgb, var(--cell-color) 16%, var(--live-paper));
  color: color-mix(in srgb, var(--cell-color) 55%, var(--live-ink));
  border-radius: 10px; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cell-color) 36%, transparent);
  line-height: 1.25; font-size: 13px;
}
.wm-program-view .wm-live-cell strong { font-size: 18px; }
.wm-program-view .wm-live-grid > .wm-live-cell:not(.wm-live-actions) { gap: 3px; }
.wm-program-view .wm-live-actions > :is(.wm-metric,.wm-swatch,.wm-range,.wm-meter,.wm-number) { flex: 1 1 82px; }
.wm-program-view .wm-live-actions > .wm-range { flex-basis: 175px; }
.wm-program-view div:is(.wm-metric,.wm-swatch,.wm-meter):not(.wm-live-actions) { gap: 6px; }
.wm-program-view .wm-metric { align-self: stretch; }
.wm-metric > span, .wm-swatch .wm-live-row, .wm-meter .wm-live-row { font-size: 13px; color: var(--live-muted); }
.wm-metric b { font-size: clamp(26px, 5.5cqi, 42px); line-height: 1.12; font-weight: 610; letter-spacing: -.03em; }
.wm-metric b small { margin-inline-start: 5px; font-size: .47em; letter-spacing: normal; font-weight: 500; }
.wm-program-view .wm-live-actions:has(> .wm-metric) {
  padding: clamp(12px, 3cqi, 20px); background: var(--live-tint); border-radius: 16px;
}
.wm-program-view .wm-live-actions .wm-metric b { font-size: clamp(22px, 4.2cqi, 32px); }
.wm-program-view .wm-swatch > span:first-child { display: block; min-height: 84px; height: clamp(105px, 30cqi, 188px);
  border-radius: 16px; box-shadow: inset 0 0 0 1px var(--live-rule); }
.wm-swatch .wm-live-row { flex-wrap: wrap; gap: 4px 8px; }
.wm-swatch code { background: none; color: var(--live-ink); padding: 0; font-size: 13px; }
.wm-program-view progress { appearance: none; display: block; width: 100%; height: 7px; border: 0;
  border-radius: 5px; overflow: hidden; background: var(--live-rule); accent-color: var(--live-action); }
.wm-program-view progress::-webkit-progress-bar { background: transparent; }
.wm-program-view progress::-webkit-progress-value { background: var(--live-action); border-radius: 5px; }
.wm-program-view progress::-moz-progress-bar { background: var(--live-action); }
.wm-program-view :is(.wm-number,.wm-range) { display: grid; align-items: center; gap: 2px; font-weight: 530; }
.wm-program-view .wm-number { grid-template-columns: 1fr minmax(68px, 110px) auto; gap: 8px; }
.wm-program-view .wm-number input { text-align: end; padding: 7px 10px; border-radius: 9px; }
.wm-program-view output { flex: none; max-width: 50%; color: var(--live-action); font-weight: 620; text-align: end; }
.wm-program-view .wm-range input[type=range] { margin: 0; accent-color: var(--live-action); color: var(--live-action); }
.wm-range-scale { display: flex; justify-content: space-between; position: relative; font-size: 11px;
  color: var(--live-muted); font-weight: 450; line-height: 1.1; }
.wm-range-scale i { width: 1px; height: 4px; position: absolute; background: var(--live-rule); }
.wm-program button:not(.fb-seg-tab) { max-width: 100%; white-space: normal; overflow-wrap: anywhere; min-height: 32px; }
.wm-program button.wm-primary:not(.fb-seg-tab) { background: var(--live-ink); border-color: var(--live-ink); color: var(--live-paper); }
.wm-program button.wm-primary:not(:disabled):hover { color: var(--live-paper); background: color-mix(in srgb, var(--live-ink) 85%, var(--live-paper)); }
.wm-program button[aria-pressed=true]:not(.fb-seg-tab) { background: color-mix(in srgb, var(--live-action) 11%, var(--live-paper));
  border-color: color-mix(in srgb, var(--live-action) 52%, transparent); color: var(--live-action); }
.wm-program-view button:not(:disabled):active { transform: scale(.975); }
.wm-program summary { color: var(--live-muted); font-size: 13px; cursor: pointer; padding-block: 3px; }
.wm-program details[open] > summary { color: var(--live-ink); margin-bottom: 8px; }
.wm-program details p { font-size: 13px; margin-block: 0; }
@container live (max-width: 420px) {
  .wm-program-view .wm-live-grid { gap: 6px !important; }
  .wm-program-view .wm-live-grid:has(> label:nth-of-type(2)) { grid-template-columns: minmax(0, 1fr) !important; }
  .wm-program-view .wm-live-grid > .wm-live-cell { padding: 7px 2px !important; font-size: 12px; }
  .wm-program-view :is(section,div):not(.wm-live-actions) { gap: 13px; }
  .wm-program-view .wm-live-actions:has(> .wm-metric) { gap: 12px 4px; }
}
@media (prefers-reduced-motion: no-preference) {
  .wm-program-view button { transition: transform .14s; }
  .wm-swatch > span:first-child { transition: background-color .18s; }
  .wm-program-view progress::-webkit-progress-value { transition: width .18s; }
}
@media (prefers-reduced-motion: reduce) {
  .wm-program-view button:not(:disabled):active { transform: none; }
}
`
