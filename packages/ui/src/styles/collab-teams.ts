export const COLLAB_TEAMS_CSS = `/* Two-level Collaboration Space grouping tree */
.fb-grp-block {
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-grp-block:last-child {
  border-bottom: none;
}
.fb-grp-header {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 13px 0;
  cursor: pointer;
  user-select: none;
}
.fb-grp-chevron {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: transform 160ms ease, background 120ms ease, color 120ms ease;
}
.fb-grp-chevron[data-open='true'] {
  transform: rotate(90deg);
}
@media (hover: hover) {
  .fb-grp-header:hover .fb-grp-chevron {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.fb-grp-chevron:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.fb-grp-children {
  margin: 0 0 12px 26px;
  padding-left: 16px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
}
.fb-grp-bot-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  margin-left: -4px;
  border-radius: var(--dsw-radius-md);
  transition: background 110ms ease, opacity 110ms ease;
}
.fb-grp-bot-row + .fb-grp-bot-row {
  border-top: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}
.fb-grp-bot-row[data-missing='true'] {
  opacity: 0.72;
}
@media (hover: hover) {
  .fb-grp-bot-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .fb-grp-bot-row[data-missing='true']:hover {
    opacity: 0.92;
  }
}
.fb-grp-bot-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
}
.fb-grp-bot-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary);
}

/* Stacked mini avatars for collapsed group & team rows */
.fb-avatar-stack {
  display: inline-flex;
  align-items: center;
  flex: none;
  margin-right: 4px;
}
.fb-avatar-stack .fb-avatar {
  border: 1.5px solid var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
  margin-left: -5px;
}
.fb-avatar-stack .fb-avatar:first-child {
  margin-left: 0;
}
.fb-avatar-stack-more {
  margin-left: 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

/* Clickable semantic team/role pill button */
.fb-tag-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  max-width: 240px;
  padding: 0 7px;
  border: none;
  border-radius: 5px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  font-weight: 400;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  transition: background 120ms ease;
}
@media (hover: hover) {
  .fb-tag-btn:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
  }
}
.fb-tag-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

/* Team avatar emblem */
.fb-team-avatar {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-state-business-primary);
}

/* Team config dialog inline sublists & sections */
.fb-team-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 14px 0 6px;
}
.fb-team-section-head:first-child {
  margin-top: 8px;
}
.fb-team-section-title {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
.fb-team-sublist {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  margin-top: 4px;
}
.fb-team-subitem {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-team-subitem:last-child {
  border-bottom: none;
}
.fb-team-subitem-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-team-subitem-stack:last-child {
  border-bottom: none;
}
.fb-team-subitem-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.fb-team-subitem-inactive {
  opacity: 0.58;
}
.fb-team-member-indent {
  padding-left: 34px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-team-member-override-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.fb-team-bind-select {
  min-width: 170px;
  max-width: 240px;
}

/* In-place drilldown subview shell inside ConfigDialog */
.fb-subview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 54px;
  padding: 14px 14px 10px 22px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  box-sizing: border-box;
}
.fb-subview-tabs {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
}
.fb-subview-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  padding: 6px 26px 24px 24px;
}
.fb-subview-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin: 0 26px 0 24px;
  padding: 14px 0 18px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-subview-hint {
  margin-right: auto;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

/* Managed notice strip (read-only team-managed group state / adopt action) */
.fb-managed-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  margin: 8px 0 12px;
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent);
}
.fb-managed-notice-text {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.fb-managed-notice-text strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

/* Traceable effective config inspector & layered <role> preview */
.fb-preview-panel {
  margin-top: 10px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-preview-meta-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.fb-preview-kv {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.fb-preview-k {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-preview-v {
  font-size: 12.5px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-preview-source {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-state-business-primary);
}
.fb-preview-warnings {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fb-preview-warning-item {
  font-size: 12px;
  line-height: 17px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-prompt-layers {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-prompt-layer {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  border-left: 2px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  font-size: 12px;
  line-height: 18px;
}
.fb-prompt-layer[data-src='bot'] {
  border-left-color: var(--dsw-alias-label-tertiary);
}
.fb-prompt-layer[data-src='team'] {
  border-left-color: var(--dsw-alias-state-business-primary);
}
.fb-prompt-layer[data-src='group'] {
  border-left-color: var(--dsw-alias-state-success-primary);
}
.fb-prompt-layer[data-src='bot_group'] {
  border-left-color: var(--dsw-alias-state-warn-primary);
}
.fb-prompt-layer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  margin-bottom: 3px;
}
.fb-prompt-layer-body {
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}
@media (max-width: 720px) {
  .fb-preview-meta-grid {
    grid-template-columns: 1fr;
  }
  .fb-grp-children {
    margin-left: 12px;
    padding-left: 10px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .fb-grp-chevron,
  .fb-grp-bot-row,
  .fb-tag-btn {
    transition: none;
  }
}
`
