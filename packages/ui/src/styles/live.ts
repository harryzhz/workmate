export const LIVE_CSS = `
.wm-program { display: grid; gap: 16px; padding-block: 12px; }
.wm-program-view { overflow: auto; padding-block: 4px; }
.wm-program-view :is(section, div):not(.wm-live-actions) { display: grid; gap: 14px; }
.wm-program-view svg { display: block; color: var(--live-accent); fill: currentColor;
  width: 100%; max-height: 46vh; height: auto; }
.wm-program-view progress { display: block; width: 100%; accent-color: var(--live-accent); }
.wm-program-view table { width: 100%; border-collapse: collapse; text-align: start; }
.wm-program-view :is(th,td) { text-align: start; padding: 8px; border-bottom: 1px solid var(--live-rule); }
.wm-program-view button { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.wm-program-trial { display: grid; gap: 10px; border-top: 1px solid var(--live-rule); padding-top: 12px; }
.wm-program-trial summary { color: var(--live-muted); font-size: 13px; cursor: pointer; }
.wm-program-trial .wm-live-actions button:first-child:not(:only-child) { color: var(--live-accent); }
@container live (max-width: 420px) {
  .wm-program-view [style] { grid-template-columns: minmax(0, 1fr) !important; }
}
.wm-live-copy { position: fixed; inset: 0 auto auto 0; opacity: 0; pointer-events: none; }
.wm-live {
  --live-accent: color-mix(in srgb, var(--dsw-alias-state-success-primary) 58%, var(--dsw-alias-label-primary));
  --live-rule: var(--dsw-alias-border-l2);
  --live-muted: var(--dsw-alias-label-secondary);
  --live-paper: var(--dsw-alias-bg-base);
  --live-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-label-primary));
  container: live / inline-size;
  width: 100%; min-width: 0;
  color: var(--dsw-alias-label-primary); font: 14px/1.55 var(--dsw-font-family);
  overflow-wrap: anywhere; font-variant-numeric: tabular-nums;
}
.wm-live * { box-sizing: border-box; min-width: 0; }
.wm-live-layout, .wm-live-main, .wm-handover, .wm-replay { display: grid; align-content: start; gap: 14px; }
.wm-live-layout { align-items: start; grid-template-columns: minmax(0, 1fr); }
.wm-live-row, .wm-live-actions { display: flex; gap: 10px; align-items: center; }
.wm-live-row { justify-content: space-between; }
.wm-live-actions { flex-wrap: wrap; gap: 7px; }
.wm-live strong, .wm-live em, .wm-live-graph b { font-style: normal; color: var(--live-accent); }
.wm-live small { color: var(--live-muted); font-size: 12px; }
.wm-live h3 { font-size: clamp(20px, 3.4cqi, 26px); font-weight: 620; line-height: 1.3; margin: 0; }
.wm-live p { margin: 7px 0 0; color: var(--live-muted); white-space: pre-wrap; }
.wm-live-graph { border: 1px solid var(--live-rule); padding: clamp(12px, 2.5cqi, 20px); border-radius: 18px; }
.wm-live canvas { color: var(--live-accent); display: block; width: 100%; height: 164px; margin-block: 8px; }
.wm-live-controls { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px 20px;
  padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--live-rule); }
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
  color: inherit; border-radius: 20px; padding: 7px 12px; font: inherit; font-size: 13px; font-weight: 550; flex-shrink: 0; cursor: pointer; }
.wm-live button:disabled { opacity: .48; cursor: default; }
.wm-live button:not(.fb-seg-tab):is(:hover:not(:disabled),[aria-expanded=true],[aria-pressed=true]) {
  background: color-mix(in srgb, var(--live-accent) 10%, var(--live-paper)); color: var(--live-accent);
  border-color: color-mix(in srgb, var(--live-accent) 35%, transparent); }
.wm-live input:not([type=range]), .wm-live textarea { width: 100%; background: var(--live-paper);
  border: 1px solid var(--live-rule); padding: 9px 12px; font: inherit; color: inherit; border-radius: 12px; resize: vertical; }
.wm-live :focus-visible { outline: 2px solid var(--dsw-alias-border-focus); outline-offset: 2px; }
.wm-live aside { padding: 16px; border-radius: 20px; background: var(--dsw-alias-interactive-bg-hover); }
.wm-live aside > .wm-live-row { margin-bottom: 12px; }
.wm-replay { gap: 20px; }
.wm-replay strong { font-size: 19px; }
.wm-replay em { color: var(--live-warn); }
.wm-live-flow { display: grid; gap: 8px; padding-block: 16px; border-block: 1px dashed var(--live-rule); }
.wm-live-flow i { height: 13px; border-radius: 0 7px 7px 0; background: var(--live-accent); }
.wm-live-flow i + i { background: var(--live-warn); }
.wm-live-metrics { display: grid; grid-template-columns: repeat(3,1fr); text-align: center; gap: 6px; font-size: 12px; }
.wm-live-metrics b { display: block; font-size: clamp(16px, 2.2cqi, 22px); }
.wm-replay .wm-live-actions { max-height: 144px; overflow: auto; padding: 3px; }
.wm-live-paper { padding: 16px; border-radius: 6px; background: var(--live-paper); box-shadow: var(--dsw-elevation-soft); font-size: 13px; }
.wm-live-paper :is(strong,b) { color: var(--dsw-alias-state-business-primary); }
.wm-live-paper b { font-size: clamp(26px, 5cqi, 46px); letter-spacing: -.035em; }
.wm-live-paper small { flex-shrink: 0; }
@container live (min-width: 670px) {
  .wm-live-layout:has(aside) { grid-template-columns: minmax(0,1.45fr) minmax(280px,1fr); gap: 18px; }
}
@container live (max-width: 450px) {
  .wm-live-controls { grid-template-columns: minmax(0,1fr); }
  .wm-live button:not(.fb-seg-tab) { padding: 9px 11px; }
}
@media (prefers-reduced-motion: no-preference) {
  .wm-live-flow i { transition: width .32s ease-out; }
}
`
