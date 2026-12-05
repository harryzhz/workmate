export const COCKPIT_AND_ROUTING_CSS = `/* Cockpit Telemetry ("观测枢") — precision telemetry visual language using DSH tokens */
.fb-obs-root {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.fb-obs-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.fb-obs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 12px;
  min-height: 36px;
}
.fb-obs-bar-left,
.fb-obs-bar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.fb-obs-bar-right .fb-select {
  max-width: 204px;
}
.fb-obs-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-pulse-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent);
  animation: fb-obs-pulse 2.4s ease-in-out infinite;
}
.fb-obs-pulse-dot[data-busy] {
  background: var(--dsw-alias-state-business-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent);
}
@keyframes fb-obs-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
.fb-obs-window-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
}
.fb-obs-window-btn {
  height: 26px;
  padding: 0 9px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease, box-shadow 110ms ease;
}
.fb-obs-window-btn[aria-pressed='true'] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-soft);
}
.fb-obs-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.fb-obs-kpi-grid[data-cols='3'] {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.fb-obs-kpi {
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.fb-obs-kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 18px;
}
.fb-obs-kpi-label {
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.fb-obs-kpi-tag {
  font-size: 10.5px;
  line-height: 16px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.fb-obs-delta {
  font-size: 10.5px;
  line-height: 16px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.fb-obs-delta[data-tone='good'] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.fb-obs-delta[data-tone='bad'] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-kpi-mid {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.fb-obs-kpi-val {
  font-size: 21px;
  line-height: 28px;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.fb-obs-kpi-unit {
  margin-left: 4px;
  font-size: 12px;
  font-weight: 400;
  letter-spacing: 0;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-kpi-foot {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-spark {
  flex: none;
  display: block;
}
.fb-obs-spark[data-tone='primary'] { color: var(--dsw-alias-state-business-primary); }
.fb-obs-spark[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
.fb-obs-spark[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
.fb-obs-spark[data-tone='danger'] { color: var(--dsw-alias-state-error-primary); }
.fb-obs-mini-meter {
  flex: none;
  width: 68px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}
.fb-obs-mini-meter-track {
  width: 100%;
  height: 5px;
  display: flex;
  gap: 1.5px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-mini-meter-seg {
  height: 100%;
  display: block;
}
.fb-obs-mini-meter-seg[data-kind='cache'] { background: var(--dsw-alias-state-success-primary); opacity: 0.85; }
.fb-obs-mini-meter-seg[data-kind='warn'] { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.fb-obs-mini-meter-seg[data-kind='primary'] { background: var(--dsw-alias-state-business-primary); opacity: 0.85; }
.fb-obs-mini-meter-seg[data-kind='error'] { background: var(--dsw-alias-state-error-primary); opacity: 0.85; }
.fb-obs-mini-meter-lbl {
  font-size: 10px;
  line-height: 12px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-list {
  display: flex;
  flex-direction: column;
}
.fb-obs-list-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 36px;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-list-item:first-child { padding-top: 2px; }
.fb-obs-list-item:last-child { padding-bottom: 0; border-bottom: none; }
.fb-obs-entity-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 28px;
}
.fb-obs-entity-grid[data-single] {
  grid-template-columns: minmax(0, 1fr);
}
.fb-obs-entity-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 36px;
  min-width: 0;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-entity-item:nth-child(1),
.fb-obs-entity-grid:not([data-single]) .fb-obs-entity-item:nth-child(2) {
  padding-top: 2px;
}
.fb-obs-entity-item:last-child,
.fb-obs-entity-grid:not([data-single]) .fb-obs-entity-item:nth-last-child(2):nth-child(odd) {
  padding-bottom: 0;
  border-bottom: none;
}
.fb-obs-current-band {
  fill: var(--dsw-alias-bg-module-platform);
  opacity: 0.72;
}

.fb-obs-panel {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.fb-obs-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-height: 26px;
}
.fb-obs-panel-head .fb-filter-tabs {
  gap: 4px;
}
.fb-obs-panel-head .fb-filter-tab {
  height: 24px;
  padding: 0 9px;
  border-radius: 12px;
  font-size: 12px;
  line-height: 18px;
  gap: 4px;
}
.fb-obs-panel-head .fb-tab-count {
  font-size: 11px;
}
.fb-obs-db-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.fb-obs-hud [data-warn] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-db-split {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  align-items: start;
}
.fb-obs-db-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-obs-db-col[data-bordered] {
  padding-left: 20px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-db-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 6px 4px;
}
.fb-obs-db-scale {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-db-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fb-obs-db-row {
  display: grid;
  grid-template-columns: minmax(120px, 1.4fr) minmax(80px, 1fr) 54px;
  align-items: center;
  gap: 12px;
  height: 30px;
  padding: 0 6px;
  border-radius: var(--dsw-radius-sm);
  transition: background 100ms ease;
}
.fb-obs-db-row[data-active] {
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-db-name {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11.5px;
  line-height: 16px;
  overflow: hidden;
  white-space: nowrap;
}
.fb-obs-db-verb {
  flex: none;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-db-target {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-db-track {
  position: relative;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-db-tail,
.fb-obs-db-core {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-radius: 999px;
}
.fb-obs-db-tail { opacity: 0.3; }
.fb-obs-db-core { opacity: 0.92; }
.fb-obs-db-tail[data-kind='primary'],
.fb-obs-db-core[data-kind='primary'] {
  background: var(--dsw-alias-state-business-primary);
}
.fb-obs-db-tail[data-kind='warn'],
.fb-obs-db-core[data-kind='warn'] {
  background: var(--dsw-alias-state-warn-primary);
}
.fb-obs-db-tail[data-kind='error'],
.fb-obs-db-core[data-kind='error'] {
  background: var(--dsw-alias-state-error-primary);
}
.fb-obs-db-thresh {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--dsw-alias-state-error-primary);
  opacity: 0.5;
  z-index: 1;
}
.fb-obs-db-val {
  text-align: right;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.fb-obs-db-val[data-tone='warn'] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-db-val[data-tone='error'] {
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-db-legend {
  padding-top: 2px;
}
.fb-obs-db-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
@media (max-width: 820px) {
  .fb-obs-db-split { grid-template-columns: 1fr; gap: 14px; }
  .fb-obs-db-col[data-bordered] { padding-left: 0; border-left: none; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
}
.fb-obs-panel-title-wrap {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.fb-obs-panel-title {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-panel-sub {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: stretch;
}
.fb-obs-divider {
  height: 0.5px;
  background: var(--dsw-alias-border-l2);
}
.fb-obs-subhead {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-muted {
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-empty-inline {
  padding: 20px 8px;
  text-align: center;
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-healthy-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, transparent);
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}

/* Charts & HUD */
.fb-obs-chart-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-obs-hud {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 14px;
  min-height: 26px;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-hud strong {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-svg {
  width: 100%;
  height: auto;
  display: block;
  overflow: visible;
}
.fb-obs-grid-line {
  stroke: var(--dsw-alias-border-l2);
  stroke-width: 0.75;
}
.fb-obs-crosshair {
  stroke: var(--dsw-alias-label-tertiary);
  stroke-width: 0.9;
  stroke-dasharray: 2 2;
}
.fb-obs-axis-text {
  fill: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 10px;
}
.fb-obs-fill-cache {
  fill: var(--dsw-alias-state-success-primary);
  opacity: 0.78;
  transition: opacity 100ms ease;
}
.fb-obs-fill-primary {
  fill: var(--dsw-alias-state-business-primary);
  opacity: 0.85;
  transition: opacity 100ms ease;
}
.fb-obs-fill-output {
  fill: var(--dsw-alias-state-warn-primary);
  opacity: 0.82;
  transition: opacity 100ms ease;
}
.fb-obs-fill-success {
  fill: var(--dsw-alias-state-success-primary);
  opacity: 0.78;
}
.fb-obs-fill-error {
  fill: var(--dsw-alias-state-error-primary);
  opacity: 0.85;
}
.fb-obs-fill-muted {
  fill: var(--dsw-alias-label-tertiary);
  opacity: 0.28;
}
.fb-obs-fill-cache[data-active],
.fb-obs-fill-primary[data-active],
.fb-obs-fill-output[data-active],
.fb-obs-fill-success[data-active],
.fb-obs-fill-muted[data-active] {
  opacity: 1;
}
.fb-obs-line-primary {
  stroke: var(--dsw-alias-state-business-primary);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.fb-obs-line-success {
  stroke: var(--dsw-alias-state-success-primary);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.fb-obs-line-warn {
  stroke: var(--dsw-alias-state-warn-primary);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.fb-obs-dot-primary { fill: var(--dsw-alias-state-business-primary); }
.fb-obs-dot-success { fill: var(--dsw-alias-state-success-primary); }
.fb-obs-dot-warn { fill: var(--dsw-alias-state-warn-primary); }

.fb-obs-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.fb-obs-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex: none;
}
.fb-obs-dot[data-kind='cache'] { background: var(--dsw-alias-state-success-primary); }
.fb-obs-dot[data-kind='primary'] { background: var(--dsw-alias-state-business-primary); }
.fb-obs-dot[data-kind='output'] { background: var(--dsw-alias-state-warn-primary); }
.fb-obs-dot[data-kind='success'] { background: var(--dsw-alias-state-success-primary); }
.fb-obs-dot[data-kind='warn'] { background: var(--dsw-alias-state-warn-primary); }
.fb-obs-dot[data-kind='error'] { background: var(--dsw-alias-state-error-primary); }
.fb-obs-dot[data-kind='muted'] { background: var(--dsw-alias-label-tertiary); opacity: 0.55; }

/* Segmented bar */
.fb-obs-segbar-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-obs-segbar {
  display: flex;
  height: 8px;
  gap: 2px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-segbar-empty {
  width: 100%;
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-segbar-seg {
  height: 100%;
  transition: width 200ms ease;
}
.fb-obs-segbar-seg[data-kind='cache'] { background: var(--dsw-alias-state-success-primary); opacity: 0.85; }
.fb-obs-segbar-seg[data-kind='primary'] { background: var(--dsw-alias-state-business-primary); opacity: 0.88; }
.fb-obs-segbar-seg[data-kind='output'] { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.fb-obs-segbar-seg[data-kind='warn'] { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.fb-obs-segbar-seg[data-kind='error'] { background: var(--dsw-alias-state-error-primary); opacity: 0.88; }
.fb-obs-segbar-seg[data-kind='muted'] { background: var(--dsw-alias-label-tertiary); opacity: 0.45; }
.fb-obs-segbar-legend {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 18px;
  font-size: 12px;
  line-height: 18px;
}
.fb-obs-segbar-legend[data-layout='list'] {
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
}
.fb-obs-segbar-legend[data-layout='row'] {
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px 14px;
}
.fb-obs-segbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-segbar-row .fb-obs-legend-item {
  min-width: 0;
}
.fb-obs-segbar-lbl {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-segbar-val {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  flex: none;
  white-space: nowrap;
}
.fb-obs-segbar-val strong {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

/* Tables & horizontal bars */
.fb-obs-table-wrap {
  overflow-x: auto;
}
.fb-obs-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  line-height: 18px;
}
.fb-obs-table th {
  padding: 4px 6px 8px;
  text-align: left;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  white-space: nowrap;
}
.fb-obs-table td {
  padding: 8px 6px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  vertical-align: middle;
}
.fb-obs-table tbody tr:last-child td {
  border-bottom: none;
}
.fb-obs-tr { text-align: right !important; }
.fb-obs-cell-stack {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  max-width: 340px;
}
.fb-obs-cell-stack[data-wide] {
  max-width: 460px;
}
.fb-obs-cell-main {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.fb-obs-cell-sub {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-bot-cell {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 240px;
}
.fb-obs-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-pill[data-tone='good'] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.fb-obs-pill[data-tone='warn'] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-pill[data-tone='bad'] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.fb-obs-bar-num {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  min-width: 68px;
}
.fb-obs-mini-track {
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-mini-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  opacity: 0.85;
}
.fb-obs-mini-fill[data-kind='error'] {
  background: var(--dsw-alias-state-error-primary);
}

/* Funnel & horizontal bars */
.fb-obs-funnel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-obs-funnel-row {
  display: grid;
  grid-template-columns: 124px minmax(0, 1fr) 44px;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-funnel-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-funnel-bar {
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-funnel-fill {
  height: 100%;
  border-radius: 999px;
}
.fb-obs-funnel-fill[data-kind='cache'] { background: var(--dsw-alias-state-success-primary); opacity: 0.85; }
.fb-obs-funnel-fill[data-kind='primary'] { background: var(--dsw-alias-state-business-primary); opacity: 0.88; }
.fb-obs-funnel-fill[data-kind='output'] { background: var(--dsw-alias-state-warn-primary); opacity: 0.82; }
.fb-obs-funnel-fill[data-kind='error'] { background: var(--dsw-alias-state-error-primary); opacity: 0.88; }
.fb-obs-funnel-val {
  text-align: right;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-bars-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.fb-obs-hrow {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fb-obs-hrow-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-inline-code {
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
}

/* Listener rules observability panel */
.fb-obs-listener-segbar .fb-obs-segbar-legend[data-layout='row'] {
  grid-template-columns: repeat(auto-fit, minmax(176px, 1fr));
  gap: 6px 20px;
}
.fb-obs-listener-table th:nth-child(3),
.fb-obs-listener-table td:nth-child(3) {
  padding-left: 18px;
}
.fb-obs-listener-table th:nth-child(3) {
  min-width: 210px;
}
.fb-obs-listener-row {
  cursor: pointer;
  transition: background 110ms ease;
}
.fb-obs-listener-row:hover td,
.fb-obs-listener-row:focus-visible td {
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform) 55%, transparent);
}
.fb-obs-listener-row:focus-visible {
  outline: none;
}
.fb-obs-listener-row[data-expanded] td {
  border-bottom-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform) 42%, transparent);
}
.fb-obs-listener-row[data-expanded] .fb-obs-rank-chevron {
  transform: rotate(90deg);
  color: var(--dsw-alias-label-primary);
}
.fb-obs-listener-ratio {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 184px;
}
.fb-obs-listener-bar {
  display: flex;
  flex: 1 1 92px;
  min-width: 72px;
  max-width: 168px;
  height: 6px;
  gap: 1.5px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-listener-seg {
  height: 100%;
  display: block;
}
.fb-obs-listener-seg[data-kind='primary'] {
  background: var(--dsw-alias-state-business-primary);
  opacity: 0.88;
}
.fb-obs-listener-seg[data-kind='cache'] {
  background: var(--dsw-alias-state-success-primary);
  opacity: 0.82;
}
.fb-obs-listener-seg[data-kind='muted'] {
  background: var(--dsw-alias-label-tertiary);
  opacity: 0.45;
}
.fb-obs-listener-seg[data-kind='error'] {
  background: var(--dsw-alias-state-error-primary);
  opacity: 0.88;
}
.fb-obs-listener-ratio-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.fb-obs-listener-end {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  white-space: nowrap;
}
.fb-obs-listener-detail-row td {
  padding: 0 0 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-listener-detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform) 62%, transparent);
}
.fb-obs-listener-detail-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px 14px;
  font-size: 11.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-listener-detail-grid em {
  font-style: normal;
  margin-right: 4px;
}
.fb-obs-listener-lat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
}
.fb-obs-listener-lat-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.fb-obs-listener-lat-row {
  display: grid;
  grid-template-columns: minmax(150px, 230px) minmax(0, 1fr) 128px;
  align-items: center;
  gap: 12px;
}
.fb-obs-listener-lat-name {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.fb-obs-listener-lat-track {
  position: relative;
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-listener-lat-p95 {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent);
}
.fb-obs-listener-lat-p50 {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  opacity: 0.9;
}
.fb-obs-listener-lat-val {
  text-align: right;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}
.fb-obs-listener-lat-val em {
  font-style: normal;
}
.fb-obs-reflection-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.fb-obs-reflection-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}
.fb-obs-reflection-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  font-size: 11.5px;
  line-height: 16px;
}
.fb-obs-reflection-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-reflection-summary {
  border: none;
  padding: 0;
  margin: 0;
  background: transparent;
  text-align: left;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.fb-obs-reflection-summary[data-expanded] {
  white-space: normal;
  overflow: visible;
  text-overflow: unset;
}
.fb-obs-reflection-summary:hover {
  color: var(--dsw-alias-label-primary);
}
@media (max-width: 900px) {
  .fb-obs-listener-detail-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .fb-obs-listener-lat-row {
    grid-template-columns: minmax(110px, 160px) minmax(0, 1fr) 112px;
  }
}

/* Latency histogram & percentile strip */
.fb-obs-percentile-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-percentile-strip em {
  font-style: normal;
  margin-right: 4px;
}
.fb-obs-hist {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 8px;
  padding-top: 4px;
}
.fb-obs-hist-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.fb-obs-hist-val {
  height: 14px;
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-hist-track {
  width: 100%;
  height: 82px;
  display: flex;
  align-items: flex-end;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-obs-hist-bar {
  width: 100%;
  border-radius: 3px 3px 0 0;
  background: var(--dsw-alias-state-business-primary);
  opacity: 0.82;
}
.fb-obs-hist-bar[data-slow] {
  background: var(--dsw-alias-state-warn-primary);
}
.fb-obs-hist-lbl {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-hist-pct {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}

/* Activity Heatmap (7x24 matrix + rolling 12-month strip) */
.fb-obs-heat-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  line-height: 16px;
}
.fb-obs-heat-grid {
  display: flex;
  flex-direction: column;
  gap: 3.5px;
  transition: opacity 140ms ease;
}
.fb-obs-heat-grid[data-loading] {
  opacity: 0.62;
}
.fb-obs-heat-axis-row,
.fb-obs-heat-row {
  display: grid;
  grid-template-columns: 32px repeat(24, minmax(0, 1fr));
  align-items: center;
  gap: 3.5px;
}
.fb-obs-heat-hour {
  font-size: 9.5px;
  line-height: 12px;
  color: var(--dsw-alias-label-tertiary);
  overflow: visible;
  white-space: nowrap;
}
.fb-obs-heat-hour[data-end] {
  text-align: right;
}
.fb-obs-heat-day {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-heat-cell {
  height: clamp(16px, 1.45vw, 22px);
  min-height: 14px;
  width: 100%;
  padding: 0;
  border: none;
  border-radius: 3px;
  background: var(--dsw-alias-bg-module-platform);
  cursor: pointer;
  transition: transform 90ms ease, box-shadow 90ms ease;
}
.fb-obs-heat-cell[data-level='1'],
.fb-obs-heat-swatch[data-level='1'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, var(--dsw-alias-bg-module-platform));
}
.fb-obs-heat-cell[data-level='2'],
.fb-obs-heat-swatch[data-level='2'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 46%, var(--dsw-alias-bg-module-platform));
}
.fb-obs-heat-cell[data-level='3'],
.fb-obs-heat-swatch[data-level='3'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, var(--dsw-alias-bg-module-platform));
}
.fb-obs-heat-cell[data-level='4'],
.fb-obs-heat-swatch[data-level='4'] {
  background: var(--dsw-alias-state-business-primary);
}
.fb-obs-heat-swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-month-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-obs-month-year {
  flex: none;
  height: 30px;
  padding: 0 11px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease;
}
.fb-obs-month-year[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.fb-obs-month-sep {
  flex: none;
  width: 0.5px;
  height: 18px;
  background: var(--dsw-alias-border-l2);
}
.fb-obs-month-list {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 3px;
}
.fb-obs-month-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  padding: 3px 2px 4px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 14px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease;
}
.fb-obs-month-btn[data-empty]:not([aria-pressed='true']) {
  color: var(--dsw-alias-label-tertiary);
  opacity: 0.7;
}
.fb-obs-month-btn[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.fb-obs-month-meter {
  display: block;
  width: 62%;
  max-width: 28px;
  height: 2.5px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2);
  opacity: 0.45;
}
.fb-obs-month-meter[data-level='1'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, var(--dsw-alias-bg-module-platform));
  opacity: 1;
}
.fb-obs-month-meter[data-level='2'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 54%, var(--dsw-alias-bg-module-platform));
  opacity: 1;
}
.fb-obs-month-meter[data-level='3'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 78%, var(--dsw-alias-bg-module-platform));
  opacity: 1;
}
.fb-obs-month-meter[data-level='4'] {
  background: var(--dsw-alias-state-business-primary);
  opacity: 1;
}

/* Micro KPIs, rankings, errors & storage table chips */
.fb-obs-micro-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.fb-obs-micro-grid[data-cols='2'] {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.fb-obs-proactive-grid {
  gap: 10px;
}
.fb-obs-proactive-grid .fb-obs-micro-cell {
  padding: 12px 14px;
  gap: 4px;
}
.fb-obs-proactive-grid .fb-obs-micro-cell strong {
  font-size: 19px;
  line-height: 24px;
  letter-spacing: -0.02em;
}
.fb-obs-micro-cell {
  padding: 9px 10px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.fb-obs-micro-lbl {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-obs-micro-cell strong {
  font-size: 15px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-micro-cell > span:last-child {
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-rank-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.fb-obs-rank-item {
  border-radius: var(--dsw-radius-md);
  transition: background 110ms ease;
}
.fb-obs-rank-item[data-expanded] {
  background: var(--dsw-alias-bg-module-platform);
}
.fb-obs-rank-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: background 110ms ease, box-shadow 110ms ease;
}
.fb-obs-rank-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-obs-rank-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
}
.fb-obs-rank-title > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-rank-meta {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-rank-side {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  min-width: 64px;
  font-size: 12.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-rank-side > span {
  font-size: 11px;
}
.fb-obs-rank-track {
  width: 58px;
}
.fb-obs-rank-chevron {
  flex: none;
  width: 14px;
  text-align: center;
  font-size: 14px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
  transition: transform 130ms ease, color 130ms ease;
}
.fb-obs-rank-item[data-expanded] .fb-obs-rank-chevron {
  transform: rotate(90deg);
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-rank-detail {
  padding: 8px 0 10px;
  margin: 0 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.fb-obs-rank-detail-grid {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-rank-detail-grid em {
  font-style: normal;
  margin-right: 2px;
}
.fb-obs-rank-models {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.fb-obs-rank-model-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-rank-model-chip em {
  font-style: normal;
}
.fb-obs-rank-more {
  margin-top: 4px;
  align-self: center;
  height: 28px;
  padding: 0 12px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-obs-rank-more:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.fb-obs-rank-more:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.fb-obs-kv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.fb-obs-kv-row [data-warn] {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-obs-storage-meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-obs-err-feed {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-obs-err-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  line-height: 18px;
}
.fb-obs-err-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-table-chips {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.fb-obs-table-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.fb-obs-table-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-obs-table-chip strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
@media (hover: hover) {
  .fb-obs-window-btn:hover:not([aria-pressed='true']),
  .fb-obs-month-year:hover:not([aria-pressed='true']),
  .fb-obs-month-btn:hover:not([aria-pressed='true']) {
    color: var(--dsw-alias-label-primary);
    background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover) 60%, transparent);
  }
  .fb-obs-window-btn:hover:not([aria-pressed='true']) {
    background: transparent;
  }
  .fb-obs-rank-item:not([data-expanded]) .fb-obs-rank-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .fb-obs-heat-cell:hover {
    transform: scale(1.16);
    box-shadow: 0 0 0 1px var(--dsw-alias-label-secondary);
  }
}
.fb-obs-window-btn:focus-visible,
.fb-obs-rank-row:focus-visible,
.fb-obs-heat-cell:focus-visible,
.fb-obs-month-year:focus-visible,
.fb-obs-month-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
@media (prefers-reduced-motion: reduce) {
  .fb-obs-pulse-dot { animation: none; }
}
.fb-tier-panel { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.fb-tier-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.fb-tier-prompt-row { width: 100%; }
.fb-tier-prompt-row > *, .fb-tier-prompt-row input { width: 100% !important; max-width: none !important; }
.fb-tier-empty { padding: 14px 4px; font-size: 12.5px; color: var(--dsw-alias-label-tertiary); text-align: center; border-top: 0.5px solid var(--dsw-alias-border-l2); border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.fb-tier-list { display: flex; flex-direction: column; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.fb-tier-row { display: flex; flex-direction: column; gap: 6px; padding: 10px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.fb-tier-row-top { display: flex; align-items: center; gap: 8px; width: 100%; }
.fb-tier-row-bottom { display: flex; align-items: center; gap: 8px; width: 100%; padding-right: 36px; box-sizing: border-box; }
.fb-tier-field { min-width: 0; }
.fb-tier-field-rt { flex: 1 1 130px; }
.fb-tier-field-prof { flex: 1 1 120px; }
.fb-tier-field-model { flex: 1.8 1 200px; }
.fb-tier-field-effort { flex: 1 1 120px; }
.fb-tier-weight { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; margin-left: auto; }
.fb-tier-weight-label { font-size: 12px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.fb-tier-weight-input { width: 56px; height: 32px; padding: 0 8px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 13px; font-variant-numeric: tabular-nums; text-align: right; outline: none; }
.fb-tier-weight-input:focus { border-color: var(--dsw-alias-state-business-primary); }
.fb-tier-share { min-width: 34px; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; text-align: right; }
.fb-tier-remove { flex: 0 0 auto; }

@media (max-width: 960px) {
  .fb-obs-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .fb-obs-kpi-grid[data-cols='3'] { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .fb-obs-grid-2 { grid-template-columns: 1fr; }
  .fb-obs-proactive-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 820px) {
  .fb-obs-entity-grid { grid-template-columns: 1fr; }
  .fb-obs-entity-grid:not([data-single]) .fb-obs-entity-item:nth-child(2) { padding-top: 10px; }
  .fb-obs-entity-grid:not([data-single]) .fb-obs-entity-item:nth-last-child(2):nth-child(odd) {
    padding-bottom: 10px;
    border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  }
}
@media (max-width: 720px) {
  .fb-obs-kpi-grid,
  .fb-obs-kpi-grid[data-cols='3'] { grid-template-columns: 1fr; }
  .fb-obs-micro-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .fb-obs-segbar-legend,
  .fb-obs-segbar-legend[data-layout='row'] { grid-template-columns: 1fr; }
  .fb-obs-month-strip {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .fb-obs-month-year { align-self: flex-start; }
  .fb-obs-month-sep { display: none; }
  .fb-obs-month-list { grid-template-columns: repeat(6, minmax(0, 1fr)); }
}`
