export const LAYOUT_AND_FIELDS_CSS = `.fb-page {
  height: 100%;
  overflow-y: auto;
  scrollbar-gutter: stable;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 22px;
}
.fb-container {
  width: 100%;
  margin: 0 auto;
  padding: calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(24px, 3vw, 48px) 36px;
  box-sizing: border-box;
}
.fb-mono { font-family: var(--ds-font-family-code); font-size: 12.5px; }
.fb-num { font-variant-numeric: tabular-nums; }

/* Header & monochrome DSH icon tab bar */
.fb-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 36px; margin-bottom: 14px; }
.fb-title { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.fb-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.fb-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-bottom: 10px;
  margin-bottom: 22px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  flex-wrap: wrap;
}
.fb-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 400;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-tab[aria-current='page'] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-button-ghost-active-fill));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
@media (hover: hover) {
  .fb-tab:hover:not([aria-current='page']) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.fb-tab:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

/* Cards & lists (settings card language) */
.fb-card {
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
}
.fb-list { padding: 0 18px; }
.fb-item { display: flex; align-items: center; gap: 12px; min-height: 40px; padding: 14px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.fb-item:last-child { border-bottom: none; }
.fb-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.fb-item-title { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 14px; line-height: 22px; }
.fb-item-title > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-item-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.fb-item-side { display: flex; align-items: center; gap: 8px; flex: none; }
.fb-item-time { font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.fb-avatar {
  flex: none; width: 32px; height: 32px; overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 13px; font-weight: 500;
}
.fb-avatar[data-sm] { width: 24px; height: 24px; font-size: 11px; border-radius: 6px; }
.fb-avatar[data-chip] { width: 16px; height: 16px; font-size: 10px; border-radius: 50%; }
.fb-avatar[data-kind='bot']:not([data-has-img]) { color: var(--dsw-alias-label-primary); opacity: 0.85; }
.fb-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.fb-empty { padding: 40px 16px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.fb-empty-stack { display: flex; flex-direction: column; align-items: center; gap: 12px; }
.fb-empty-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center; }
.fb-inline-jump {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 26px;
  padding: 0 8px;
  margin-right: -8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-view-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 12px;
  margin-bottom: 12px;
}
.fb-view-bar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.fb-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.fb-toolbar .fb-search { box-sizing: border-box; flex: 1 1 200px; min-width: 0; height: 36px; padding: 0 12px; gap: 8px; }
.fb-toolbar .fb-search input::placeholder { color: var(--dsw-alias-label-tertiary); opacity: 1; }
.fb-toolbar .fb-select { max-width: min(240px, 100%); }

/* Segmented switch with muted count & borderless status filter tabs (matches DSH TaskManagerPage) */
.fb-seg {
  position: relative;
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover);
}
.fb-seg-indicator {
  position: absolute;
  top: 4px;
  left: 4px;
  width: calc((100% - 8px - 2px * (var(--fb-seg-count, 2) - 1)) / var(--fb-seg-count, 2));
  height: calc(100% - 8px);
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-soft);
  transform: translateX(calc(var(--fb-seg-index, 0) * (100% + 2px)));
  transition: transform 160ms ease;
  pointer-events: none;
}
.fb-seg-tab {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: color 120ms ease;
}
.fb-seg-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
.fb-tab-count {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12.5px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.fb-filter-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.fb-filter-tab {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: 14px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-filter-tab[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
@media (hover: hover) {
  .fb-seg-tab:hover { color: var(--dsw-alias-label-primary); }
  .fb-filter-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.fb-seg-tab:focus-visible, .fb-filter-tab:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
@media (prefers-reduced-motion: reduce) {
  .fb-seg-indicator, .fb-seg-tab, .fb-filter-tab { transition: none; }
}

/* Overview alerts */
.fb-alert-card { padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; }
.fb-alert-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.fb-alert-row + .fb-alert-row { padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.fb-alert-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.fb-alert-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13.5px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.fb-alert-detail { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.fb-alert-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.fb-approval-meta { font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.fb-approval-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
.fb-approval-hint-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.fb-approval-reject:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.fb-ask-list, .fb-alert-row:has(.fb-ask-list) .fb-alert-head { overflow-wrap: anywhere; }
.fb-alert-row:has(.fb-ask-list) { flex-wrap: wrap; }
.fb-alert-row:has(.fb-ask-list) .fb-alert-main { flex-basis: min(100%, 320px); }
.fb-ask-q, .fb-ask-detail { white-space: pre-wrap; }
.fb-ask-chip .fb-ask-detail { display: block; margin-top: 2px; }
.fb-ask-list { display: flex; flex-direction: column; gap: 10px; margin: 4px 0 2px; }
.fb-ask-item { display: flex; flex-direction: column; gap: 6px; }
.fb-ask-q { font-size: 13px; line-height: 19px; color: var(--dsw-alias-label-primary); }
.fb-ask-kind { margin-right: 5px; font-size: 11.5px; font-weight: 500; color: var(--dsw-alias-label-tertiary); }
.fb-ask-required { margin-right: 6px; font-size: 11.5px; font-weight: 500; color: var(--dsw-alias-state-error-primary); }
.fb-ask-detail { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.fb-ask-options { display: flex; flex-wrap: wrap; gap: 6px; }
.fb-ask-chip {
  max-width: 100%; min-height: 28px; padding: 4px 10px; text-align: left;
  white-space: pre-wrap; overflow-wrap: anywhere; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-secondary); font-size: 12.5px; cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.fb-ask-chip:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.fb-ask-chip[aria-pressed='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font-weight: 500;
}
.fb-ask-custom { width: 100%; max-width: 460px; }
.fb-ask-custom .fb-ask-custom-input { display: flex; width: 100%; box-sizing: border-box; }
.fb-ask-custom .fb-ask-custom-input input { flex: 1; min-width: 0; }

/* Settings rows (mirrors DSH settings: title + description left, control right) */
.fb-row { display: flex; align-items: center; gap: 12px; padding: 16px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.fb-row:last-child, .fb-row:has(+ .fb-group-title) { border-bottom: none; }
.fb-row[data-stack] { flex-direction: column; align-items: stretch; gap: 10px; }
.fb-row-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.fb-row-head-actions { display: inline-flex; align-items: center; gap: 4px; flex: none; margin-top: -2px; }
.fb-row-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; padding-right: 36px; }
.fb-row-title { font-size: 14px; line-height: 22px; }
.fb-row-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.fb-row-control { flex: none; display: flex; align-items: center; justify-content: flex-end; gap: 8px; max-width: 58%; }
.fb-group-title { margin: 22px 0 2px; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-tertiary); }
.fb-group-title:first-child { margin-top: 4px; }

/* Cascading child configuration container (thin left guide line matching row divider, no background) */
.fb-row:has(+ .fb-nested) {
  border-bottom: none;
  padding-bottom: 10px;
}
.fb-nested {
  margin: 2px 0 16px 14px;
  padding: 0 0 0 16px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-nested:last-child {
  margin-bottom: 4px;
}
.fb-nested > .fb-row:first-child {
  padding-top: 2px;
}
.fb-nested > .fb-group-title:first-child {
  margin-top: 2px;
}
.fb-nested > .fb-row:last-child {
  padding-bottom: 2px;
  border-bottom: none;
}
.fb-nested + .fb-row {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-nested .fb-nested {
  margin: 2px 0 12px 14px;
}

/* Unified editable scope tags & directory picker */
.fb-scope-items { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.fb-scope-chip {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 6px 0 10px;
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2); font-size: 13px; line-height: 20px;
  transition: box-shadow 120ms ease, background 120ms ease;
}
.fb-scope-chip[data-editing] {
  padding: 0 8px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-scope-chip-text {
  cursor: text; padding: 1px 2px; border-radius: 3px; color: var(--dsw-alias-label-primary);
}
.fb-scope-chip input {
  min-width: 84px; max-width: 240px; height: 22px; padding: 0; border: none; outline: none;
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px;
}
.fb-scope-chip button {
  display: inline-flex; align-items: center; justify-content: center;
  width: 18px; height: 18px; padding: 0; border: none; border-radius: 4px;
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
}
.fb-scope-add-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px;
  border: 0.5px dashed var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; cursor: pointer;
}
.fb-scope-add { display: flex; align-items: center; gap: 6px; }
.fb-scope-add .fb-field { flex: 1; width: auto; height: 32px; font-size: 13px; }

.fb-dir-control {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  width: 260px;
  max-width: 100%;
  height: 36px;
  padding: 0 4px 0 14px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-dir-control:focus-within {
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-dir-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 6px 0 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
}
.fb-dir-input::placeholder {
  color: var(--dsw-alias-label-secondary);
  opacity: 0.85;
}
.fb-dir-input:disabled {
  color: var(--dsw-alias-label-secondary);
  cursor: default;
  opacity: 1;
}
.fb-dir-browse {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-dir-browse:disabled {
  cursor: default;
  opacity: 0.4;
}
.fb-dir-browse:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.fb-dir-head {
  padding-bottom: 10px;
}
.fb-dir-head-main {
  flex: 1;
  min-width: 0;
}
.fb-dir-path {
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-dir-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 24px 12px;
  overflow: hidden;
}
.fb-dir-body > .fb-scope-add {
  flex: none;
}
.fb-dir-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.fb-dir-toolbar-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.fb-dir-toolbar-left > button:first-child {
  margin-left: -10px;
}
.fb-dir-toggle[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.fb-dir-crumbs {
  flex: none;
  display: flex; align-items: center; flex-wrap: wrap; gap: 2px;
  padding: 6px 10px; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform); font-size: 12.5px;
}
.fb-dir-crumb {
  padding: 2px 6px; border: none; border-radius: 4px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; cursor: pointer;
}
.fb-dir-crumb[data-current] { color: var(--dsw-alias-label-primary); font-weight: 500; }
.fb-dir-sep { color: var(--dsw-alias-label-tertiary); font-size: 11px; user-select: none; }
.fb-dir-search {
  flex: none;
  margin-top: 8px;
}
.fb-dir-search .fb-search,
.fb-picker .fb-search {
  display: flex;
  box-sizing: border-box;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  gap: 6px;
}
.fb-dir-search .fb-search input::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 1;
}
.fb-dir-list {
  flex: 1;
  min-height: 220px;
  margin-top: 8px;
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-dir-entry {
  display: flex; align-items: center; gap: 8px; width: 100%; height: 34px; padding: 0 10px;
  border: none; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; text-align: left; cursor: pointer;
}
.fb-dir-entry-icon { flex: none; color: var(--dsw-alias-label-secondary); }
.fb-dir-entry[data-hidden] { color: var(--dsw-alias-label-tertiary); }
.fb-dir-entry[data-hidden] .fb-dir-entry-icon { color: var(--dsw-alias-label-tertiary); }
.fb-dir-entry-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (hover: hover) {
  .fb-dir-browse:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
  .fb-dir-entry:hover, .fb-dir-crumb:hover, .fb-scope-chip button:hover, .fb-scope-add-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .fb-scope-chip:not([data-editing]):hover {
    box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3, var(--dsw-alias-label-tertiary));
  }
}

/* Field atoms: legible default/placeholder values */
.fb-select, .fb-field {
  box-sizing: border-box; height: 36px;
  border: none; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 14px; line-height: 22px;
}
.fb-select-anchor { max-width: 100%; min-width: 0; }
.fb-select-anchor-full { display: flex; width: 100%; }
.fb-select { display: inline-flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 112px; max-width: min(280px, 100%); padding: 0 14px; cursor: pointer; }
.fb-select[data-size='sm'] { height: 32px; min-width: 96px; gap: 8px; padding: 0 12px; font-size: 13px; }
.fb-select[data-full] { width: 100%; min-width: 0; max-width: 100%; }
.fb-select:disabled { cursor: default; color: var(--dsw-alias-label-secondary); opacity: 1; }
.fb-select-label { display: block; flex: 1 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: left; }
.fb-select-label[data-node] { display: inline-flex; align-items: center; gap: 8px; }
.fb-select-chevron { flex: none; color: var(--dsw-alias-label-secondary); }
.fb-field { width: 260px; padding: 0 14px; outline: none; }
.fb-field[data-wide] { width: 100%; }
.fb-field[type='number'] { appearance: textfield; -moz-appearance: textfield; }
.fb-field[type='number']::-webkit-inner-spin-button,
.fb-field[type='number']::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
.fb-field::placeholder,
.fb-textarea::placeholder,
.fb-tags input::placeholder,
.fb-picker .fb-search input::placeholder {
  color: var(--dsw-alias-label-secondary);
  opacity: 0.85;
}
.fb-field:focus, .fb-textarea:not([readonly]):focus, .fb-tags:focus-within { box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary); }
.fb-field:disabled, .fb-textarea[readonly], .fb-textarea:disabled { color: var(--dsw-alias-label-secondary); cursor: default; opacity: 1; }
.fb-field-suffix { display: inline-flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.fb-field-suffix .fb-field { width: 88px; text-align: center; padding: 0 10px; }
.fb-textarea {
  box-sizing: border-box; width: 100%; min-height: 132px; padding: 10px 14px; resize: vertical;
  border: none; border-radius: var(--dsw-radius-md); outline: none;
  background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; line-height: 20px;
}
.fb-textarea-compact { min-height: 76px; }
.fb-row-head-actions .fb-select { max-width: 240px; }
.fb-gen-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  min-height: 32px;
}
.fb-gen-status {
  display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px;
  min-width: 0; flex: 1;
}
.fb-gen-actions {
  display: inline-flex; align-items: center; gap: 8px; flex: none;
}
.fb-gen-error {
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error);
}
.fb-tags {
  box-sizing: border-box; display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  min-height: 36px; padding: 6px 10px; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-tags input { flex: 1; min-width: 120px; height: 24px; padding: 0 4px; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; }
.fb-tag-chip {
  display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 5px 0 9px;
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3); font-size: 12px;
}
.fb-tag-chip img { width: 16px; height: 16px; border-radius: 50%; object-fit: cover; }
.fb-tag-chip button { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: none; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; border-radius: 4px; }
.fb-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.fb-emoji { width: 18px; height: 18px; object-fit: contain; display: block; flex: none; }
.fb-option { display: inline-flex; align-items: center; gap: 8px; line-height: 20px; }
.fb-choice-opt { display: flex; flex-direction: column; gap: 2px; max-width: 300px; min-width: 0; padding: 2px 0; white-space: normal; }
.fb-choice-opt-label { font-size: 13px; line-height: 19px; color: var(--dsw-alias-label-primary); }
.fb-choice-opt-desc { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-rt-opt { display: flex; flex-direction: column; gap: 2px; width: 256px; max-width: 100%; min-width: 0; padding: 1px 0; }
.fb-rt-opt-name { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-rt-opt-desc { display: block; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-rt-opt-desc-track { display: inline; }
:is([role='menuitem']:hover, [role='menuitem']:focus-visible) .fb-rt-opt[data-overflow] .fb-rt-opt-desc,
.fb-rt-opt[data-overflow]:hover .fb-rt-opt-desc { text-overflow: clip; }
:is([role='menuitem']:hover, [role='menuitem']:focus-visible) .fb-rt-opt[data-overflow] .fb-rt-opt-desc-track,
.fb-rt-opt[data-overflow]:hover .fb-rt-opt-desc-track {
  display: inline-block;
  will-change: transform;
  animation: fb-rt-desc-marquee var(--fb-marquee-dur, 6s) linear infinite;
}
@keyframes fb-rt-desc-marquee {
  0%, 8% { transform: translateX(0); }
  78%, 94% { transform: translateX(var(--fb-marquee-dist, 0px)); }
  100% { transform: translateX(0); }
}
@media (prefers-reduced-motion: reduce) {
  :is([role='menuitem']:hover, [role='menuitem']:focus-visible) .fb-rt-opt[data-overflow] .fb-rt-opt-desc-track,
  .fb-rt-opt[data-overflow]:hover .fb-rt-opt-desc-track { animation: none; }
}

/* User search picker & member switch rows */
.fb-picker { position: relative; display: flex; flex-direction: column; gap: 8px; }
.fb-picker-results {
  max-height: 210px; overflow-y: auto; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2), 0 6px 20px rgba(0, 0, 0, 0.08);
  padding: 4px;
}
.fb-picker-item {
  display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px;
  border: none; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer;
}
.fb-picker-item:disabled { opacity: 0.5; cursor: default; }
.fb-picker-meta { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-member-box {
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  padding: 4px 14px;
  max-height: 260px;
  overflow-y: auto;
}
.fb-member-item {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 9px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-member-item:last-child { border-bottom: none; }
.fb-member-left { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
.fb-member-name { font-size: 13.5px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-inline-actions { display: inline-flex; align-items: center; gap: 6px; }
.fb-link-btn {
  padding: 2px 6px; border: none; border-radius: 4px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer;
}
.fb-var-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.fb-var-chip {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px;
  border: none; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; line-height: 18px;
  cursor: pointer; transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
.fb-var-chip:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.fb-code-preview {
  margin: 0;
  padding: 10px 14px;
  max-height: 220px;
  overflow: auto;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
}
.fb-schema-params {
  display: flex;
  flex-direction: column;
  margin-bottom: 12px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-schema-param {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-schema-param:last-child { border-bottom: none; }
.fb-schema-param-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  line-height: 18px;
}
@media (hover: hover) {
  .fb-var-chip:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
    box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3, var(--dsw-alias-label-tertiary));
  }
}

/* QR code & auto-create box */
.fb-qr-panel {
  display: flex; align-items: center; gap: 18px; padding: 16px;
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform);
}
.fb-qr-img { width: 148px; height: 148px; border-radius: 8px; background: #ffffff; padding: 6px; box-sizing: border-box; flex: none; }
.fb-qr-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.fb-banner {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 14px; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform); font-size: 13px;
}
.fb-banner > :first-child { flex: 1; min-width: 0; }
.fb-dream-card {
  margin: 6px 0 2px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-dream-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.fb-dream-desc {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-dream-actions {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.fb-dream-actions button {
  white-space: nowrap;
}
.fb-dream-status {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.fb-dream-status-dot {
  flex: none;
  height: 20px;
  display: inline-flex;
  align-items: center;
}
.fb-dream-status-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.fb-dream-status-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.fb-dream-status-title {
  min-width: 0;
  font-size: 12.5px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.fb-dream-status-title[data-error] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-dream-inline-link {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 22px;
  padding: 0 6px;
  margin-right: -6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-dream-status-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.fb-dream-status-note[data-warning] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-topic-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.fb-topic-rename-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}
.fb-topic-rename-input {
  flex: 1;
  min-width: 120px;
  max-width: 360px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-input, var(--dsw-alias-bg-layer1));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
}
.fb-topic-rename-input:focus {
  outline: none;
  border-color: var(--dsw-alias-state-info-primary, var(--dsw-alias-border-focus));
}
.fb-banner button,
.fb-toolbar > button,
.fb-dir-toolbar button,
.fb-row-control > button,
.fb-scope-add > button,
.fb-item-side button,
.fb-actions button,
.fb-dialog-footer button,
.fb-schedule-dialog-foot button {
  flex: none;
  white-space: nowrap;
}
`
