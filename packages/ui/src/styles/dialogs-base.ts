export const DIALOGS_BASE_CSS = `/* Floating config dialog (mirrors DSH SettingsRoot 800px panel) */
.fb-dialog.fb-dialog {
  display: grid; grid-template-columns: 188px minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto;
  grid-template-areas: 'header header' 'nav options' 'nav footer';
  width: 800px; max-width: calc(100vw - 48px);
  height: min(680px, calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))));
  max-height: 100%; padding: 0; gap: 0;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.fb-dialog-header {
  grid-area: header; display: flex; align-items: center; justify-content: space-between;
  gap: 12px; min-height: 54px; padding: 18px 14px 8px 24px; box-sizing: border-box;
}
.fb-dialog-header-main {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px;
}
.fb-dialog-back {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 28px;
  padding: 0 8px 0 4px;
  margin-left: -6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13.5px;
  line-height: 20px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-dialog-header-sep {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  user-select: none;
}
.fb-dialog-title {
  flex: 1; min-width: 0; font-size: 16px; line-height: 24px; font-weight: 500;
  overflow-wrap: anywhere; word-break: break-word;
}
.fb-dialog-nav { grid-area: nav; display: flex; flex-direction: column; gap: 4px; min-height: 0; padding: 10px 12px 16px; overflow-y: auto; }
.fb-nav-cell {
  display: flex; align-items: center; gap: 8px; height: 40px; padding: 9px 16px 9px 12px; box-sizing: border-box;
  border: none; border-radius: var(--dsw-radius-md); background: transparent; cursor: pointer; text-align: left;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px;
}
.fb-nav-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary); }
.fb-nav-cell[aria-current='page'] { background: var(--dsw-specific-sidebar-nav-item-active); }
.fb-nav-cell[aria-current='page'] .fb-nav-icon { color: var(--dsw-alias-label-primary); }
.fb-dialog-options { grid-area: options; min-width: 0; min-height: 0; padding: 0 28px 24px 24px; overflow-y: auto; }
.fb-dialog-footer { grid-area: footer; display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin: 0 28px 0 24px; padding: 14px 0 20px; border-top: 0.5px solid var(--dsw-alias-border-l2); }

/* Single-column auxiliary modal shell (shared by auth, update, create-bot, memory, reminder, directory & schema dialogs) */
.fb-schedule-dialog.fb-schedule-dialog {
  display: flex;
  flex-direction: column;
  width: 580px;
  max-width: calc(100vw - 48px);
  max-height: min(640px, calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))));
  padding: 0;
  gap: 0;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.fb-schedule-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 16px 12px 24px;
}
.fb-schedule-dialog-title {
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-schedule-dialog-sub {
  margin-top: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-schedule-dialog-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 24px 12px;
}
.fb-schedule-dialog-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin: 0 24px;
  padding: 14px 0 20px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-dialog-subview-single {
  grid-column: 1 / -1;
  grid-row: 1 / -1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.fb-dir-modal .fb-dir-list,
.fb-memory-dialog .fb-dir-list {
  height: 280px;
}
.fb-dialog-error { margin-right: auto; font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.fb-dialog-notice { margin-right: auto; font-size: 12px; color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }

/* Suppress double-darkened backdrop when an auxiliary picker modal opens over a parent modal */
body > [role='presentation']:has(> [role='dialog'][aria-modal='true'])
  ~ [role='presentation']:has(> [role='dialog'][aria-modal='true'].fb-nested-modal) > [aria-hidden='true'] {
  backdrop-filter: none;
}
body > [role='presentation']:has(> [role='dialog'][aria-modal='true'])
  ~ [role='presentation']:has(> [role='dialog'][aria-modal='true'].fb-nested-modal) > [aria-hidden='true']::after {
  background: transparent;
}

/* Runtime launch profile manager panel */
.fb-profile-new-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  margin-bottom: 4px;
  border: 0.5px dashed var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-profile-new-btn[aria-current='page'] {
  border-style: solid;
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  background: var(--dsw-specific-sidebar-nav-item-active);
  color: var(--dsw-alias-label-primary);
}
.fb-profile-nav-item { justify-content: space-between; padding-right: 10px; }
.fb-profile-nav-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-import-bar { padding: 4px 0 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); margin-bottom: 8px; }
.fb-import-box { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.fb-import-textarea { min-height: 60px; padding: 8px 12px; font-size: 12.5px; line-height: 19px; resize: vertical; }
.fb-import-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.fb-import-foot > button { flex: none; white-space: nowrap; }
.fb-collapse-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 2px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.fb-env-editor { display: flex; flex-direction: column; gap: 8px; padding: 10px 0 16px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.fb-env-row { display: grid; grid-template-columns: minmax(216px, 46%) minmax(0, 1fr); align-items: center; gap: 8px; }
.fb-env-key { width: 100%; height: 36px; padding: 0 12px; font-size: 12.5px; }
.fb-env-val-box {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 4px 0 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.fb-env-val-box:focus-within {
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);
}
.fb-env-val-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 6px 0 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  line-height: 20px;
}
.fb-env-val-input::placeholder {
  color: var(--dsw-alias-label-secondary);
  opacity: 0.85;
}
.fb-env-remove {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.fb-env-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 2px; }
.fb-env-hint-btn {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  cursor: pointer;
}
.fb-advanced-section { padding-top: 12px; }

/* Experimental: multi-agent collaboration peer checklist inside GroupConfigDialog */
.fb-collab-peers-wrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-collab-peer-list {
  display: flex;
  flex-direction: column;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-collab-peer-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-collab-peer-item:last-child {
  border-bottom: none;
  padding-bottom: 2px;
}
.fb-collab-peer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.fb-collab-peer-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.fb-collab-peer-name {
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-collab-peer-role {
  box-sizing: border-box;
  width: 100%;
  padding-left: 36px;
}
.fb-collab-role-input {
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  font-size: 12.5px;
}
.fb-collab-empty {
  padding: 12px 0;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.fb-inline-link {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-accent-primary);
  cursor: pointer;
}
.fb-inline-link:hover {
  text-decoration: underline;
}

.fb-team-member-fields {
  display: grid;
  grid-template-columns: minmax(150px, 0.8fr) minmax(0, 1.4fr);
  gap: 8px;
  width: 100%;
}
.fb-team-member-source {
  display: flex;
  justify-content: flex-end;
  flex-shrink: 0;
}
.fb-team-progress-list {
  display: flex;
  flex-direction: column;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  margin-top: 6px;
}
.fb-team-progress-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-team-progress-row:last-child {
  border-bottom: none;
}
.fb-team-progress-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.fb-team-progress-sub {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-team-progress-err {
  color: var(--dsw-alias-status-danger);
}
`
