export const INTERACTIVE_AND_RESPONSIVE_CSS = `@media (hover: hover) {
  .fb-select:hover:not(:disabled), .fb-nav-cell:hover:not([aria-current='page']), .fb-icon-btn:hover, .fb-dialog-back:hover, .fb-env-remove:hover, .fb-tag-chip button:hover, .fb-picker-item:hover:not(:disabled), .fb-op-app-item:hover:not(:disabled):not([data-selected]), .fb-link-btn:hover, .fb-inline-jump:hover, .fb-weekday-btn:hover:not([aria-pressed='true']), .fb-profile-new-btn:hover, .fb-collapse-toggle:hover, .fb-env-hint-btn:hover, .fb-dream-inline-link:hover, .fb-mem-facet-row:hover:not([aria-current='page']), .fb-mem-scope-leaf:hover:not([aria-current='page']), .fb-mem-mini-tag:hover:not([aria-pressed='true']), .fb-mem-branch-toggle:hover:not(:disabled), .fb-mem-search-clear:hover, .fb-mem-tool-btn:hover:not(:disabled), .fb-mem-paper-tag:hover, .fb-mem-foot-action:hover, .fb-mem-graph-iconbtn:hover:not(:disabled), .fb-mem-graph-group-row:hover, .fb-mem-graph-link-row:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .fb-mem-foot-action:hover { color: var(--dsw-alias-state-business-primary); }
  .fb-mem-note-card:hover:not([data-active]) { background: var(--dsw-alias-interactive-bg-hover); }
  .fb-mem-tool-btn[data-pinned]:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
}
.fb-select:focus-visible, .fb-icon-btn:focus-visible, .fb-dialog-back:focus-visible, .fb-env-remove:focus-visible, .fb-nav-cell:focus-visible, .fb-op-app-item:focus-visible, .fb-inline-jump:focus-visible, .fb-dream-inline-link:focus-visible, .fb-mem-facet-row:focus-visible, .fb-mem-scope-leaf:focus-visible, .fb-mem-mini-tag:focus-visible, .fb-mem-branch-toggle:focus-visible, .fb-mem-note-card:focus-visible, .fb-mem-tool-btn:focus-visible, .fb-mem-paper-tag:focus-visible, .fb-mem-foot-action:focus-visible, .fb-mem-graph-iconbtn:focus-visible, .fb-mem-graph-acc-head:focus-visible, .fb-mem-graph-group-row:focus-visible, .fb-mem-graph-link-row:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
@container (max-width: 859px) {
  .fb-mem-workspace { grid-template-columns: 164px 236px minmax(0, 1fr); }
  .fb-mem-paper { padding: 20px 20px 32px; }
}
@container (max-width: 679px) {
  .fb-mem-frame:has(.fb-mem-workspace) { height: auto; }
  .fb-mem-workspace { height: auto; grid-template-columns: minmax(0, 1fr); }
  .fb-mem-col-nav, .fb-mem-col-list { border-right: none; border-bottom: 0.5px solid var(--dsw-alias-border-l2); max-height: 260px; }
  .fb-mem-graph-stage[data-drawer] .fb-mem-graph-controls { transform: none; }
}
@media (max-width: 720px) {
  .fb-dialog.fb-dialog { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr) auto; grid-template-areas: 'header' 'nav' 'options' 'footer'; }
  .fb-dialog-header { padding: 18px 12px 6px 18px; }
  .fb-dialog-nav { flex-direction: row; overflow-x: auto; padding: 4px 16px 12px; }
  .fb-nav-cell { flex: none; }
  .fb-row-text { padding-right: 16px; }
  .fb-dialog-options { padding: 0 16px 20px; }
  .fb-dialog-footer { margin: 0 16px; }
  .fb-schedule-dialog-head { padding: 18px 12px 10px 16px; }
  .fb-schedule-dialog-body { padding: 0 16px 12px; }
  .fb-schedule-dialog-foot { margin: 0 16px; }
  .fb-env-row { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 440px) {
  .fb-page-overrides .fb-row { flex-direction: column; align-items: stretch; gap: 8px; }
  .fb-page-overrides .fb-row-text { padding-right: 0; }
  .fb-page-overrides .fb-row-control { max-width: 100%; }
}`
