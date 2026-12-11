export const COLLAB_TASK_DRAWER_CSS = `/* Collaboration Task Sessions list accents & Dual-View CollabTaskDrawer (100% --dsw-* semantic tokens) */
.fb-ct-eyebrow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.fb-ct-running-ind {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary);
}
.fb-ct-subbar {
  gap: 12px;
}
.fb-ct-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 24px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
}
.fb-ct-member-filters {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
}
.fb-ct-member-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease, box-shadow 110ms ease;
}
.fb-ct-member-chip[aria-pressed='true'] {
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2), var(--dsw-elevation-soft);
}
.fb-ct-member-ops {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.fb-ct-member-ops .fb-sp-toggle-all {
  margin-right: 0;
}
.fb-ct-stream {
  gap: 20px;
}

/* Turn block: borderless editorial rhythm separated by calm hairlines */
.fb-ct-turn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 18px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-ct-turn:last-child {
  padding-bottom: 0;
  border-bottom: none;
}
.fb-ct-turn-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 24px;
}
.fb-ct-turn-who {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.fb-ct-turn-name {
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-ct-role-pill {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 18px;
  font-weight: 500;
}
.fb-ct-turn-meta {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-open-icon {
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
  transition: background 110ms ease, color 110ms ease;
}
.fb-ct-scope-note {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-turn-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Indented collapsible peer ask sub-block */
.fb-ct-ask {
  margin-left: 8px;
  padding-left: 12px;
  border-left: 1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, transparent);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-ct-ask[data-standalone] {
  margin-left: 0;
}
.fb-ct-ask-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 30px;
  padding: 4px 8px;
  margin-left: -4px;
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
.fb-ct-ask-caret {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-ask-label {
  flex: none;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-ct-ask-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-ask-right {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-ask-status {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.fb-ct-ask-status[data-tone='info'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.fb-ct-ask-status[data-tone='warning'] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-ct-ask-status[data-tone='danger'] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.fb-ct-ask-body {
  padding: 4px 0 6px 4px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-ct-ask-stream {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-ct-ask-fallback {
  font-size: 12.5px;
  line-height: 19px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-ask-foot {
  display: flex;
  justify-content: flex-end;
}

/* Lightweight horizontal handoff / guard divider */
.fb-ct-event {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
}
.fb-ct-event-line {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
}
.fb-ct-event-rule {
  flex: 1;
  height: 0.5px;
  background: var(--dsw-alias-border-l2);
}
.fb-ct-event-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 18px;
}
.fb-ct-event-action {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-ct-event-sep,
.fb-ct-event-time {
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-event-route {
  color: var(--dsw-alias-label-secondary);
}
.fb-ct-event-summary {
  max-width: min(100%, 640px);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

/* Cross-host degraded collaboration node */
.fb-ct-cross-host {
  padding: 10px 14px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px dashed var(--dsw-alias-border-l2);
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fb-ct-cross-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  line-height: 18px;
}
.fb-ct-cross-icon {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-cross-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-ct-cross-badge {
  padding: 0 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
}
.fb-ct-time {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-ct-cross-summary {
  font-size: 12.5px;
  line-height: 19px;
  color: var(--dsw-alias-label-secondary);
}

/* Artifact links & inline action links */
.fb-ct-artifacts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.fb-ct-cross-host .fb-ct-artifacts {
  justify-content: flex-start;
}
.fb-ct-artifact-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 280px;
  height: 22px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 5px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  line-height: 16px;
  text-decoration: none;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-ct-artifact-kind {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-weight: 500;
}
.fb-ct-artifact-val {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-ct-inline-link {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease;
}
.fb-ct-loading-more {
  padding: 8px 0 4px;
  text-align: center;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

/* SessionsView collab task team filter pill inside view-bar */
.fb-ct-team-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  max-width: 200px;
  padding: 0 8px;
  border: none;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease;
}
.fb-ct-team-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-ct-task-status {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary);
}
.fb-ct-peer-task-btn {
  margin-left: auto;
}

@media (hover: hover) {
  .fb-ct-member-chip:hover:not([aria-pressed='true']),
  .fb-ct-open-icon:hover,
  .fb-ct-ask-toggle:hover,
  .fb-ct-artifact-chip:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
  .fb-ct-inline-link:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
  }
  .fb-ct-team-chip:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
  }
}
.fb-ct-member-chip:focus-visible,
.fb-ct-open-icon:focus-visible,
.fb-ct-ask-toggle:focus-visible,
.fb-ct-artifact-chip:focus-visible,
.fb-ct-inline-link:focus-visible,
.fb-ct-team-chip:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
`
