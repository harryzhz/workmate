export const TASKS_CSS = `
.fb-task-badge {
  color: var(--dsw-alias-state-warn-label);
  font-size: 13px;
  font-weight: 550;
  padding-inline: 5px;
}
.fb-task-badge:not([data-wide]) {
  background: var(--dsw-alias-bg-base);
  font-size: 10px;
  line-height: 14px;
  padding-inline: 3px;
  border-radius: 7px;
}
.fb-tasks {
  container: tasks / inline-size;
  --task-muted: color-mix(in srgb, var(--dsw-alias-label-tertiary) 72%, var(--dsw-alias-label-primary));
  --task-paper: var(--dsw-alias-bg-layer-1);
  --task-line: var(--dsw-alias-border-l2);
  font-variant-numeric: tabular-nums;
}
.fb-tasks .fb-view-bar { margin-bottom: 16px; }
.fb-tasks .fb-toolbar { margin-bottom: 20px; }
.fb-tasks .fb-toolbar .fb-search { order: -2; }
.fb-tasks .fb-select-anchor:last-child { order: -1; }
.fb-tasks .fb-select { min-width: 128px; }
.fb-task-board {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(16px, 2cqi, 28px);
}
.fb-task-board h2, .fb-task-state, .fb-task-foot, .fb-task-pager {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fb-task-board h2 {
  margin: 0 0 7px;
  padding-inline: 3px;
  min-height: 38px;
  font-size: 15px;
  font-weight: 550;
}
.fb-task-state { white-space: nowrap; }
.fb-task-state:is([data-state='failed'], [data-state='unverified'])::before {
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  margin-inline: 1px;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  box-sizing: border-box;
}
.fb-task-state[data-state='failed']::before { content: '!'; color: var(--dsw-alias-state-error-primary); }
.fb-task-state[data-state='unverified']::before { content: '?'; color: var(--task-muted); }
.fb-task-state[data-state='waiting'] svg { color: var(--dsw-alias-state-warn-label); }
.fb-task-state[data-state='done'] svg { color: var(--dsw-alias-state-success-primary); }
.fb-task-active {
  width: 14px;
  height: 14px;
  margin-inline: 1px;
  box-sizing: border-box;
  border-radius: 50%;
  color: var(--dsw-alias-state-business-primary);
  border: 1.5px solid currentColor;
  background: linear-gradient(to right, currentColor 50%, transparent 50%);
  box-shadow: inset 0 0 0 1.5px var(--task-paper);
}
.fb-task-card, .fb-task-table {
  border: 1px solid var(--task-line);
  border-radius: var(--dsw-radius-lg);
  background: var(--task-paper);
  overflow: hidden;
}
.fb-task-card, button.fb-task-row {
  width: 100%;
  box-sizing: border-box;
  font: inherit;
  text-align: left;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.fb-task-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  padding: 16px 17px 14px;
  margin-bottom: 12px;
}
.fb-task-title { font-size: 15px; font-weight: 550; line-height: 23px; overflow-wrap: anywhere; }
.fb-task-meta, .fb-task-source, .fb-task-bot, .fb-task-row .fb-task-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-task-meta { color: var(--task-muted); font-size: 13px; line-height: 20px; margin-top: 6px; }
.fb-task-foot { margin-top: 17px; min-height: 20px; justify-content: space-between; }
.fb-task-foot, .fb-tasks time, .fb-task-hint, .fb-task-pager {
  color: var(--task-muted);
  font-size: 12px;
  line-height: 19px;
}
.fb-task-foot time { margin-left: auto; }
.fb-tasks time { white-space: nowrap; text-align: right; }
.fb-task-hint[data-pending] {
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 76%, var(--dsw-alias-label-primary));
  font-weight: 500;
}
.fb-task-pager { justify-content: center; padding-block: 8px; flex-wrap: wrap; }
.fb-task-row {
  display: grid;
  grid-template-columns: minmax(0, 2.4fr) minmax(86px, .9fr) minmax(82px, 1fr) minmax(86px, .88fr) minmax(80px, .68fr) 16px;
  align-items: center;
  gap: 14px;
  border: none;
  border-bottom: 1px solid var(--task-line);
  min-height: 56px;
  background: transparent;
  padding: 9px 18px;
}
.fb-task-row:last-child { border-bottom: none; }
.fb-task-row[aria-hidden] {
  font-size: 12px;
  color: var(--task-muted);
  background: var(--dsw-specific-sidebar-fill);
  min-height: 40px;
}
.fb-task-row[aria-hidden] span:last-child { text-align: right; }
.fb-task-row .fb-task-title { min-width: 0; font-size: 14px; font-weight: 500; }
.fb-task-name { display: flex; gap: 4px 10px; align-items: center; flex-wrap: wrap; min-width: 0; }
.fb-task-row .fb-task-state, .fb-task-source, .fb-task-bot { font-size: 13px; color: var(--dsw-alias-label-secondary); }
.fb-task-row > svg { color: var(--task-muted); }
.fb-task-card:hover, button.fb-task-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.fb-task-card:focus-visible, button.fb-task-row:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
@container tasks (max-width: 760px) {
  .fb-task-board { grid-template-columns: minmax(0, 1fr); }
  .fb-task-row[aria-hidden], .fb-task-row > svg { display: none; }
  .fb-task-row {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
    gap: 6px 10px;
    padding: 14px;
  }
  .fb-task-name { grid-column: 1 / 3; }
  .fb-task-row .fb-task-state { justify-self: end; }
  .fb-tasks .fb-filter-tabs { gap: 2px; }
  .fb-tasks .fb-filter-tab { padding-inline: 7px; }
}
@container tasks (max-width: 520px) {
  .fb-tasks .fb-view-bar-right[data-list] { width: 100%; }
  .fb-tasks .fb-view-bar-right[data-list] .fb-filter-tabs {
    display: grid;
    width: 100%;
    grid-template-columns: repeat(auto-fit, minmax(min(98px, 100%), 1fr));
  }
  .fb-tasks .fb-filter-tab { justify-content: center; font-size: 13px; padding-inline: 4px; }
  .fb-tasks .fb-toolbar .fb-search { flex-basis: 100%; }
  .fb-tasks .fb-select-anchor { flex: 1; }
  .fb-tasks .fb-toolbar .fb-select { width: 100%; min-width: 0; max-width: 100%; padding-inline: 10px; gap: 4px; }
  .fb-task-row .fb-task-title { white-space: normal; }
  .fb-task-card { padding: 14px; }
}
`
