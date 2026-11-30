export const AUTOMATION_AND_UPDATES_CSS = `.fb-create-bot-dialog.fb-create-bot-dialog {
  height: min(650px, calc(100vh - 48px));
  max-height: min(650px, calc(100vh - 48px));
}
.fb-row:has(+ .fb-op-apps-panel) {
  border-bottom: none;
  padding-bottom: 10px;
}
.fb-op-apps-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 0 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-op-apps-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fb-op-apps-toolbar .fb-search {
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  gap: 6px;
}
.fb-op-apps-toolbar .fb-search input::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 1;
}
.fb-op-apps-toolbar > button {
  flex: none;
  white-space: nowrap;
}
.fb-op-apps-list {
  max-height: 214px;
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-op-apps-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 92px;
  padding: 16px 12px;
  text-align: center;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-op-app-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease, box-shadow 120ms ease;
}
.fb-op-app-item:disabled {
  opacity: 0.56;
  cursor: default;
}
.fb-op-app-item[data-selected] {
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-op-app-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.fb-op-app-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.fb-op-app-name {
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-op-app-meta {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-op-app-check {
  flex: none;
  display: inline-flex;
  color: var(--dsw-alias-state-business-primary);
}
.fb-op-apps-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-native-picker { font-variant-numeric: tabular-nums; color-scheme: light dark; }
.fb-mono-textarea { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12.5px; }
.fb-weekday-group { display: inline-flex; align-items: center; gap: 4px; }
.fb-weekday-btn {
  box-sizing: border-box;
  width: 32px; height: 32px; padding: 0;
  border: none; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 13px; font-weight: 500;
  cursor: pointer; transition: background 120ms ease, color 120ms ease;
}
.fb-weekday-btn[aria-pressed='true'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}
.fb-weekday-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.fb-history-section { display: flex; flex-direction: column; gap: 12px; padding: 8px 0 4px; }
.fb-history-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.fb-history-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  padding: 36px 16px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary);
}
.fb-history-empty .fb-dialog-error { margin-right: 0; }
.fb-history-list { display: flex; flex-direction: column; }
.fb-history-item {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-history-item:last-child { border-bottom: none; }
.fb-history-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.fb-history-time {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}
.fb-history-prompt-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.fb-history-prompt {
  margin: 0; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  white-space: pre-wrap; word-break: break-word;
}
.fb-history-prompt[data-expanded='true'] { display: block; -webkit-line-clamp: unset; overflow: visible; }
.fb-history-more { display: flex; justify-content: center; padding-top: 4px; }
.fb-history-pruned { font-size: 12px; color: var(--dsw-alias-label-tertiary); text-align: center; padding-top: 4px; }
.fb-update-btn-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-business-primary);
  margin-left: 4px;
  vertical-align: middle;
}
.fb-update-env-title { display: inline-flex; align-items: center; gap: 8px; }
.fb-update-error {
  margin: 8px 0 12px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-state-error, var(--dsw-alias-label-primary));
  font-size: 12.5px;
  line-height: 18px;
}
.fb-update-op-card {
  margin: 8px 0 12px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-update-op-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.fb-update-op-msg { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.fb-update-op-items { display: flex; flex-direction: column; gap: 4px; }
.fb-update-op-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.fb-update-op-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-update-force-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1, transparent);
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.fb-update-force-confirm-btns {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.fb-update-busy-banner {
  margin: 6px 0 10px;
  padding: 9px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.fb-update-list { display: flex; flex-direction: column; }
.fb-update-plugin-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-update-plugin-row:last-child { border-bottom: none; }
.fb-update-plugin-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.fb-update-plugin-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; font-weight: 500; line-height: 20px; }
.fb-update-pkg { font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.fb-update-plugin-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.fb-update-link { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 2px; }
.fb-update-plugin-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.fb-update-notes {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 112px;
  overflow-y: auto;
}
.fb-update-plugin-action { flex: none; padding-top: 2px; }
.fb-icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0;
  border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
`
