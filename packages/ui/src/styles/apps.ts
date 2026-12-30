export const APPS_CSS = `
.wm-apps {
  display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr);
  width: 100%; min-width: 0; color: var(--dsw-alias-label-primary);
  font: 14px/1.55 var(--dsw-font-family); overflow-wrap: anywhere;
}
.wm-apps * { box-sizing: border-box; min-width: 0; }
.wm-apps-row, .wm-apps-tools {
  display: flex; flex-wrap: wrap; gap: 4px; align-items: center;
}
.wm-apps-row { min-height: 38px; justify-content: space-between; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.wm-apps-tools { margin-inline-start: auto; justify-content: flex-end; }
.wm-apps-label, .wm-apps small, .wm-apps p {
  color: var(--dsw-alias-label-secondary); font-size: 13px; margin: 0;
}
.wm-apps button, .wm-apps input {
  background: transparent; color: inherit; border: 0; border-radius: 7px;
  padding: 5px 8px; font: inherit; font-size: 13px;
}
.wm-apps button { min-height: 36px; cursor: pointer; }
.wm-apps-label { display: inline-flex; align-items: center; gap: 7px; font-weight: 560; }
.wm-apps-label::before {
  content: ''; width: 10px; height: 10px; border-radius: 3px;
  background: var(--dsw-alias-state-business-primary);
}
.wm-apps button:hover { background: color-mix(in srgb, currentColor 7%, transparent); }
.wm-apps input { width: 100%; border: 1px solid var(--dsw-alias-border-l2); }
.wm-apps :focus-visible { outline: 2px solid var(--dsw-alias-border-focus); outline-offset: 2px; }
.wm-apps-view { position: relative; }
.wm-stream-pulse {
  position: absolute; inset-block-start: 8px; inset-inline-end: 8px; pointer-events: none;
  width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-business-primary);
}
@keyframes wm-stream-pulse { from { opacity: .35; } to { opacity: .9; } }
@media (prefers-reduced-motion: no-preference) {
  .wm-stream-pulse { animation: wm-stream-pulse 1s ease-in-out infinite alternate; }
}
.wm-sandbox iframe[inert] { pointer-events: none; }
.wm-sandbox iframe { display: block; border: 0; width: 100%; height: 300px; }
`
