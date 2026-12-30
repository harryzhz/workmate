export const RUNTIME_QUOTA_CSS = `/* Runtime subscription quotas panel ("订阅额度") — 4-column compact tiles + portal detail popover */
.fb-obs-quota-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.fb-obs-quota-tile {
  box-sizing: border-box;
  appearance: none;
  font: inherit;
  color: inherit;
  text-align: left;
  border: none;
  width: 100%;
  min-width: 0;
  min-height: 100px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform) 58%, transparent);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 4px;
  cursor: pointer;
  transition: background 120ms ease, box-shadow 120ms ease;
}
.fb-obs-quota-tile:hover,
.fb-obs-quota-tile[data-open] {
  background: var(--dsw-alias-interactive-bg-hover);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
}
.fb-obs-quota-tile[data-pinned] {
  background: var(--dsw-alias-interactive-bg-hover);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary) 52%, var(--dsw-alias-border-l2));
}
.fb-obs-quota-tile:focus-visible {
  outline: none;
  box-shadow:
    0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, transparent),
    inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-obs-quota-tile-skeleton {
  cursor: default;
  pointer-events: none;
}
.fb-obs-quota-tile-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  min-height: 19px;
}
.fb-obs-quota-tile-id {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}
.fb-obs-quota-rt-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.fb-obs-quota-rt-name {
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0;
}
.fb-obs-quota-profile {
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 0 1000 auto;
  min-width: 0;
}
.fb-obs-quota-count {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-quota-stale {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10.5px;
  line-height: 15px;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  white-space: nowrap;
}
.fb-obs-quota-tile-metric {
  flex: none;
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  white-space: nowrap;
}
.fb-obs-quota-tile-metric-label {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-quota-tile-pct {
  font-size: 13.5px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-quota-tile-pct[data-tone='warn'] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-quota-tile-pct[data-tone='bad'] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-quota-tile-status {
  flex: none;
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-quota-tile-status[data-tone='bad'] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-quota-tile-note {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-quota-tile-foot {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  min-height: 16px;
}
.fb-obs-quota-sample {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-quota-tile[data-quota-state='stale'] .fb-obs-quota-sample span {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-quota-tile-label {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.fb-obs-quota-tile-reset {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-quota-popover {
  box-sizing: border-box;
  position: fixed;
  z-index: 100;
  display: flex;
  flex-direction: column;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow:
    inset 0 0 0 0.5px var(--dsw-alias-border-l2),
    var(--dsw-elevation-panel, var(--dsw-elevation-soft));
  overflow: hidden;
  animation: fb-obs-quota-popover-in 110ms ease-out;
}
@keyframes fb-obs-quota-popover-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.fb-obs-quota-popover-head {
  box-sizing: border-box;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  padding: 11px 14px 9px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-quota-popover-side {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-quota-credit {
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-quota-popover-close {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-obs-quota-popover-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.fb-obs-quota-popover-close:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, transparent);
}
.fb-obs-quota-popover-body {
  box-sizing: border-box;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 11px 14px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-obs-quota-popover-stale-note {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-quota-popover-foot {
  box-sizing: border-box;
  flex: none;
  padding: 7px 14px 9px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-quota-error {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-word;
}
.fb-obs-quota-groups {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
}
.fb-obs-quota-groups > .fb-obs-quota-group + .fb-obs-quota-group {
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-quota-group {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.fb-obs-quota-group-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.fb-obs-quota-group-name {
  font-size: 12px;
  line-height: 17px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-quota-group-desc {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-word;
}
.fb-obs-quota-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-obs-quota-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.fb-obs-quota-row[data-disabled] {
  opacity: 0.65;
}
.fb-obs-quota-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.fb-obs-quota-win-label {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-quota-win-meta {
  flex: none;
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  font-size: 11.5px;
  line-height: 17px;
  white-space: nowrap;
}
.fb-obs-quota-pct {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-quota-pct[data-tone='warn'] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-quota-pct[data-tone='bad'] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-quota-reset {
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-quota-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-quota-tile-track {
  height: 5px;
}
.fb-obs-quota-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 200ms ease;
}
.fb-obs-quota-fill[data-tone='good'] {
  background: var(--dsw-alias-state-success-primary);
  opacity: 0.88;
}
.fb-obs-quota-fill[data-tone='warn'] {
  background: var(--dsw-alias-state-warn-primary);
  opacity: 0.9;
}
.fb-obs-quota-fill[data-tone='bad'] {
  background: var(--dsw-alias-state-error-primary);
  opacity: 0.92;
}
@keyframes fb-obs-quota-breathe {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 0.92; }
}
.fb-obs-quota-skeleton-bar {
  display: inline-block;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 12%, var(--dsw-alias-bg-module-platform));
  animation: fb-obs-quota-breathe 1.8s ease-in-out infinite;
}
.fb-obs-quota-skeleton-title {
  width: 78px;
  height: 14px;
}
.fb-obs-quota-skeleton-pct {
  width: 48px;
  height: 14px;
}
.fb-obs-quota-skeleton-label {
  width: 74px;
  height: 12px;
}
.fb-obs-quota-skeleton-label[data-short] {
  width: 56px;
}
.fb-obs-quota-skeleton-meta {
  width: 66px;
  height: 12px;
}
.fb-obs-quota-skeleton-meta[data-short] {
  width: 52px;
}
.fb-obs-quota-skeleton-track {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  animation: fb-obs-quota-breathe 1.8s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .fb-obs-quota-popover,
  .fb-obs-quota-skeleton-bar,
  .fb-obs-quota-skeleton-track {
    animation: none;
  }
}
@media (max-width: 960px) {
  .fb-obs-quota-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 720px) {
  .fb-obs-quota-grid {
    grid-template-columns: 1fr;
  }
}`
