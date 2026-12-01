export const MEMORY_CSS = `/* Memory Library inside unified adaptive .fb-container (100% --dsw-* tokens) */
.fb-mem-shell {
  display: flex;
  flex-direction: column;
}
.fb-mem-frame {
  container-type: inline-size;
  border-radius: var(--dsw-radius-lg);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  box-sizing: border-box;
  height: max(540px, calc(100vh - 224px - var(--dsh-frame-top-clearance, 0px)));
  position: relative;
}
.fb-mem-workspace {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(200px, 17cqi, 248px) clamp(248px, 24cqi, 360px) minmax(0, 1fr);
  background: var(--dsw-alias-bg-base);
}
.fb-mem-graph-search {
  width: 224px;
  height: 32px;
  transition: box-shadow 140ms ease, width 180ms ease;
}
.fb-mem-graph-search:focus-within {
  width: 264px;
}

/* Obsidian-inspired Interactive Memory Graph Stage */
.fb-mem-graph-stage {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  user-select: none;
}
.fb-mem-graph-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
}
.fb-mem-graph-canvas[data-cursor='drag'] {
  cursor: grabbing;
}
.fb-mem-graph-canvas[data-cursor='hover'] {
  cursor: pointer;
}
.fb-mem-graph-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: auto;
}
.fb-mem-graph-controls {
  position: absolute;
  top: 12px;
  right: 12px;
  bottom: 12px;
  z-index: 6;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  pointer-events: none;
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
.fb-mem-graph-controls > * {
  pointer-events: auto;
}
.fb-mem-graph-stage[data-drawer] .fb-mem-graph-controls {
  transform: translateX(-450px);
}
.fb-mem-graph-iconbar {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 92%, transparent);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2), var(--dsw-elevation-soft);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.fb-mem-graph-iconbtn {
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
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-graph-iconbtn:disabled {
  opacity: 0.4;
  cursor: default;
}
.fb-mem-graph-iconbtn[aria-pressed='true'] {
  background: color-mix(in srgb, var(--dsw-alias-state-done-primary) 16%, transparent);
  color: var(--dsw-alias-state-done-primary);
}
.fb-mem-graph-panel {
  width: 256px;
  min-height: 0;
  overflow-y: auto;
  border-radius: var(--dsw-radius-lg);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 94%, transparent);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2), var(--dsw-elevation-soft);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  padding: 4px 0;
}
.fb-mem-graph-acc {
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  padding: 4px 12px 8px;
}
.fb-mem-graph-acc:last-child {
  border-bottom: none;
  padding-bottom: 4px;
}
.fb-mem-graph-acc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.fb-mem-graph-acc-body {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 4px;
}
.fb-mem-graph-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.fb-mem-graph-group-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: calc(100% + 12px);
  margin: 0 -6px;
  padding: 4px 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-graph-group-row[aria-pressed='true'] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.fb-mem-graph-group-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.fb-mem-graph-tag-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  border: 1.5px solid var(--dsw-alias-label-tertiary);
  box-sizing: border-box;
  flex: none;
}
.fb-mem-graph-slider {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.fb-mem-graph-slider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-graph-slider input[type='range'] {
  width: 100%;
  height: 4px;
  accent-color: var(--dsw-alias-state-done-primary);
  cursor: pointer;
  margin: 2px 0;
}
.fb-mem-graph-stat {
  position: absolute;
  left: 14px;
  bottom: 12px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
}
.fb-mem-graph-tl {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 92%, transparent);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
}
.fb-mem-graph-tl-track {
  width: 84px;
  height: 3px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-mem-graph-tl-fill {
  height: 100%;
  background: var(--dsw-alias-state-done-primary);
  transition: width 80ms linear;
}
.fb-mem-graph-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(440px, 92%);
  z-index: 8;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  box-shadow: -8px 0 28px color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
  transform: translateX(102%);
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}
.fb-mem-graph-drawer[data-open] {
  transform: translateX(0);
  pointer-events: auto;
}
.fb-mem-graph-drawer > .fb-mem-col-reader {
  height: 100%;
}
.fb-mem-paper[data-compact] {
  padding: 20px 22px 28px;
}
.fb-mem-paper[data-compact] .fb-mem-paper-title {
  font-size: 17px;
  line-height: 25px;
  margin-bottom: 16px;
  padding-bottom: 14px;
}
.fb-mem-paper[data-compact] .fb-mem-paper-body {
  font-size: 13.5px;
  line-height: 1.78;
}
.fb-mem-graph-links {
  margin-top: 20px;
  padding-top: 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-mem-graph-links-head {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary);
  margin-bottom: 8px;
}
.fb-mem-graph-links-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-mem-graph-link-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% + 12px);
  margin: 0 -6px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background 110ms ease;
}
.fb-mem-graph-link-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-graph-link-meta {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
@media (prefers-reduced-motion: reduce) {
  .fb-mem-graph-controls,
  .fb-mem-graph-drawer {
    transition: none;
  }
}

/* Column 1: Clean taxonomy & scope hierarchy tree */
.fb-mem-col-nav {
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
  border-right: 0.5px solid var(--dsw-alias-border-l2);
  padding: 12px 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 13px;
}
.fb-mem-bot-select {
  min-width: 0;
}
.fb-mem-bot-select .fb-select {
  background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-bg-module-platform));
}
.fb-mem-bot-pill {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-bg-module-platform));
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
}
.fb-mem-bot-pill-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-nav-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-mem-nav-title {
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary);
  padding: 0 8px 4px;
  letter-spacing: 0.02em;
}
.fb-mem-facet-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-facet-row[aria-current='page'] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.fb-mem-facet-icon {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-facet-icon[data-pin] {
  color: var(--dsw-alias-state-warn-primary);
}
.fb-mem-facet-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-facet-cnt {
  flex: none;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-type-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}
.fb-mem-type-dot[data-type='feedback'] {
  background: var(--dsw-alias-state-warn-primary);
}
.fb-mem-type-dot[data-type='user'] {
  background: var(--dsw-alias-state-business-primary);
}
.fb-mem-type-dot[data-type='project'] {
  background: var(--dsw-alias-state-success-primary);
}
.fb-mem-type-dot[data-type='reference'] {
  background: var(--dsw-alias-state-done-primary);
}
.fb-mem-tree-branch {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-mem-branch-row {
  display: flex;
  align-items: center;
  gap: 1px;
}
.fb-mem-branch-toggle {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.fb-mem-branch-toggle:disabled {
  opacity: 0.3;
  cursor: default;
}
.fb-mem-branch-spacer {
  flex: none;
  width: 20px;
}
.fb-mem-branch-main {
  flex: 1;
  min-width: 0;
  padding-left: 4px;
}
.fb-mem-tree-sub {
  margin-left: 11px;
  padding-left: 8px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.fb-mem-scope-leaf {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 27px;
  padding: 0 7px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-scope-leaf[aria-current='page'] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.fb-mem-scope-leaf-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-tag-cloud {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 0 4px;
}
.fb-mem-mini-tag {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-mini-tag[aria-pressed='true'] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.fb-mem-tag-more {
  color: var(--dsw-alias-label-secondary);
}

/* Column 2: Scannable note digest list */
.fb-mem-col-list {
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
  border-right: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-mem-list-head {
  flex: none;
  padding: 12px 14px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-mem-list-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.fb-mem-list-heading {
  min-width: 0;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-mem-list-heading-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-list-heading-cnt {
  flex: none;
  font-size: 12px;
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-sort-wrap .fb-select {
  height: 26px;
  min-width: auto;
  padding: 0 7px;
  gap: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}
.fb-mem-history-tabs .fb-filter-tabs {
  gap: 4px;
}
.fb-mem-history-tabs .fb-filter-tab {
  height: 24px;
  padding: 0 8px;
  font-size: 12px;
  line-height: 18px;
}
.fb-mem-col-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 9px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-col-search:focus-within {
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-mem-search-icon {
  flex: none;
}
.fb-mem-col-search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
}
.fb-mem-col-search input::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 1;
}
.fb-mem-search-clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.fb-mem-note-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  outline: none;
}
.fb-mem-list-empty {
  padding: 40px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-load-more {
  width: 100%;
  margin-top: 6px;
  padding: 8px 10px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-load-more:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.fb-mem-load-more:disabled {
  opacity: 0.6;
  cursor: default;
}
.fb-mem-note-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  padding: 9px 11px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  text-align: left;
  cursor: pointer;
  font: inherit;
  transition: background 100ms ease;
}
.fb-mem-note-card[data-active] {
  background: var(--dsw-alias-bg-module-platform);
}
.fb-mem-note-card[data-inactive] .fb-mem-note-title {
  opacity: 0.72;
}
.fb-mem-note-cat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
}
.fb-mem-note-cat[data-type='feedback'] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-mem-note-cat[data-type='user'] {
  color: var(--dsw-alias-state-business-primary);
}
.fb-mem-note-cat[data-type='project'] {
  color: var(--dsw-alias-state-success-primary);
}
.fb-mem-note-cat[data-type='reference'] {
  color: var(--dsw-alias-state-done-primary);
}
.fb-mem-note-title {
  font-size: 13px;
  line-height: 19px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.fb-mem-note-card[data-active] .fb-mem-note-title {
  font-weight: 600;
}
.fb-mem-note-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  min-width: 0;
}
.fb-mem-note-meta-left {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.fb-mem-note-time {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-note-pin {
  color: var(--dsw-alias-state-warn-primary);
}
.fb-mem-status-chip {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
  font-size: 10.5px;
  line-height: 16px;
}
.fb-mem-note-scope {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Column 3: Distraction-free editorial reading paper */
.fb-mem-col-reader {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
}
.fb-mem-reader-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-reader-bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 18px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-mem-reader-crumb {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-mem-reader-tools {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.fb-mem-tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-tool-btn[data-pinned] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  font-weight: 500;
}
.fb-mem-tool-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.fb-mem-reader-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.fb-mem-paper {
  max-width: 780px;
  width: 100%;
  margin: 0 auto;
  padding: 28px clamp(24px, 4cqi, 44px) 44px;
  box-sizing: border-box;
}
.fb-mem-paper-eyebrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  margin-bottom: 10px;
}
.fb-mem-paper-kicker {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  line-height: 18px;
}
.fb-mem-paper-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-paper-title {
  margin: 0 0 22px;
  padding-bottom: 18px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 19px;
  line-height: 28px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}
.fb-mem-lineage-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-bottom: 20px;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12.5px;
  line-height: 19px;
  color: var(--dsw-alias-label-secondary);
}
.fb-mem-lineage-banner .fb-mem-foot-action {
  margin-left: 0;
  margin-right: -6px;
}
.fb-mem-paper-body {
  font-size: 14.5px;
  line-height: 1.85;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}
.fb-mem-paper-body p {
  margin: 0 0 14px;
}
.fb-mem-paper-body p:last-child {
  margin-bottom: 0;
}
.fb-mem-paper-body ul,
.fb-mem-paper-body ol {
  margin: 8px 0 16px;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.fb-mem-paper-body li::marker {
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-paper-body code {
  font-family: var(--ds-font-family-code);
  font-size: 12.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.fb-mem-paper-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 22px;
}
.fb-mem-paper-tag {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-mem-paper-foot {
  margin-top: 24px;
  padding-top: 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 18px;
}
.fb-mem-foot-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 6px;
  margin-left: -6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.fb-memory-dialog.fb-memory-dialog {
  width: 600px;
  max-height: min(720px, calc(100vh - 48px));
}
.fb-mem-char-count {
  font-size: 11.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-char-count[data-over] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-mem-supersede-ref {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 4px 0 6px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-mem-supersede-ref-label {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-mem-supersede-ref-title {
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-mem-supersede-ref-body {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}`
