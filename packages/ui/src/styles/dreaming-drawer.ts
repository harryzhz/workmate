export const DREAMING_DRAWER_CSS = `/* Dreaming History inside Memory Library + Right-side Session Preview Drawer (100% --dsw-* tokens) */
.fb-dream-workspace {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(200px, 17cqi, 248px) minmax(0, 1fr);
  background: var(--dsw-alias-bg-base);
}
.fb-dream-main {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
}
.fb-dream-topbar {
  gap: 12px;
}
.fb-dream-heading {
  min-width: 0;
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
}
.fb-dream-heading-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-dream-heading-sub {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-dream-search {
  width: 224px;
  flex: none;
}
.fb-dream-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.fb-dream-empty {
  padding: 64px 24px;
}
.fb-dream-timeline {
  padding: 16px clamp(18px, 3cqi, 32px) 32px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.fb-dream-date-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fb-dream-date-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-dream-date-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-dream-date-rel {
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
}
.fb-dream-date-meta {
  flex: none;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-dream-date-runs {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.fb-dream-run {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-dream-run:last-child {
  padding-bottom: 0;
  border-bottom: none;
}
.fb-dream-run-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.fb-dream-run-ident {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.fb-dream-run-ident > .fb-avatar {
  margin-top: 2px;
}
.fb-dream-run-head-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-dream-run-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  min-width: 0;
}
.fb-dream-run-name {
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-dream-metric {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.fb-dream-metric[data-tone='success'] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.fb-dream-metric[data-tone='info'] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.fb-dream-metric[data-tone='neutral'] {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.fb-dream-metric[data-tone='danger'] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.fb-dream-run-meta {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-dream-run-ops {
  flex: none;
  display: inline-flex;
  align-items: center;
}
.fb-dream-run-error {
  margin-left: 14px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-dream-stages {
  margin-left: 11px;
  padding-left: 12px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-dream-stage-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.fb-dream-stage-row[data-active] {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.fb-dream-stage-left {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.fb-dream-stage-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-label-tertiary);
}
.fb-dream-stage-dot[data-stage='ingest'] {
  background: var(--dsw-alias-state-business-primary);
}
.fb-dream-stage-dot[data-stage='deep_consolidate'] {
  background: var(--dsw-alias-state-done-primary);
}
.fb-dream-stage-dot[data-stage='proactive_audit'] {
  background: var(--dsw-alias-state-success-primary);
}
.fb-dream-stage-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-dream-stage-right {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-dream-stage-dur {
  font-size: 12px;
}
.fb-dream-stage-chevron {
  opacity: 0.65;
}

/* Right-side slide-over Session Preview Drawer */
.fb-sp-scrim {
  position: fixed;
  inset: 0;
  z-index: 48;
  background: transparent;
  pointer-events: none;
}
.fb-sp-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: clamp(480px, 46vw, 720px);
  max-width: calc(100vw - 24px);
  z-index: 49;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  box-shadow: -12px 0 36px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);
  padding-top: var(--dsh-frame-top-clearance, 0px);
  box-sizing: border-box;
  animation: fb-sp-slide-in 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes fb-sp-slide-in {
  from {
    transform: translateX(24px);
    opacity: 0.6;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}
.fb-sp-header {
  flex: none;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px 12px 20px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-sp-head-left {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-sp-eyebrow {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.fb-sp-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-sp-head-actions {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.fb-sp-icon-btn {
  width: 28px;
  padding: 0;
  justify-content: center;
}
.fb-sp-stages {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 16px 8px 20px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
  overflow-x: auto;
}
.fb-sp-stage-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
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
  transition: background 110ms ease, color 110ms ease;
}
.fb-sp-stage-pill[aria-selected='true'] {
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2), var(--dsw-elevation-soft);
}
.fb-sp-stage-dur {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-meta-bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 20px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-meta-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-sp-toggle-all {
  flex: none;
  padding: 2px 7px;
  margin-right: -7px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}
.fb-sp-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 28px;
}
.fb-sp-state {
  padding: 48px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-stream {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.fb-sp-user-bubble {
  padding: 10px 13px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fb-sp-user-label {
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-user-text {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.fb-sp-prompt {
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}
.fb-sp-prompt-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}
.fb-sp-prompt-tag {
  flex: none;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-sp-prompt-excerpt {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-prompt-body {
  margin: 0;
  padding: 10px 12px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1.65;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow-y: auto;
}
.fb-sp-traj {
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
  overflow: hidden;
}
.fb-sp-traj-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  height: 34px;
  padding: 0 11px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}
.fb-sp-traj-caret {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-traj-label {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.fb-sp-traj-meta {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-traj-list {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.fb-sp-tool {
  border-radius: var(--dsw-radius-sm);
  overflow: hidden;
}
.fb-sp-tool-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 28px;
  padding: 4px 7px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}
.fb-sp-tool-head:disabled {
  cursor: default;
}
.fb-sp-tool-chevron {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-tool-name {
  flex: none;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.fb-sp-tool-preview {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fb-sp-tool-err-badge {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 10.5px;
  line-height: 16px;
}
.fb-sp-tool-detail {
  margin: 2px 6px 6px 20px;
  padding: 8px 10px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-sp-tool-sec {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.fb-sp-tool-sec-label {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-pre {
  margin: 0;
  padding: 7px 9px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}
.fb-sp-pre[data-error] {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}
.fb-sp-reasoning {
  border-radius: var(--dsw-radius-sm);
}
.fb-sp-disclosure-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 7px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.fb-sp-disclosure-caret {
  display: inline-flex;
  align-items: center;
}
.fb-sp-muted {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.fb-sp-reasoning-body {
  margin: 4px 0 6px 10px;
  padding: 6px 10px;
  border-left: 1.5px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  line-height: 1.65;
  color: var(--dsw-alias-label-tertiary);
  white-space: pre-wrap;
  word-break: break-word;
}
.fb-sp-assistant {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fb-sp-markdown {
  font-size: 13.5px;
  line-height: 1.72;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}
.fb-sp-interrupted {
  font-size: 11.5px;
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-sp-status {
  padding: 8px 11px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.fb-sp-status[data-tone='error'] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.fb-sp-status[data-tone='warning'] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.fb-sp-truncated {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .fb-dream-stage-row:hover:not([data-active]),
  .fb-sp-stage-pill:hover:not([aria-selected='true']),
  .fb-sp-tool-head:hover:not(:disabled),
  .fb-sp-traj-head:hover,
  .fb-sp-prompt-head:hover,
  .fb-sp-disclosure-btn:hover,
  .fb-sp-toggle-all:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
  .fb-sp-toggle-all:hover {
    color: var(--dsw-alias-state-business-primary);
  }
}
.fb-dream-stage-row:focus-visible,
.fb-sp-stage-pill:focus-visible,
.fb-sp-tool-head:focus-visible,
.fb-sp-traj-head:focus-visible,
.fb-sp-prompt-head:focus-visible,
.fb-sp-disclosure-btn:focus-visible,
.fb-sp-toggle-all:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
@media (max-width: 1080px) {
  .fb-sp-scrim {
    background: color-mix(in srgb, var(--dsw-alias-bg-base) 56%, transparent);
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
    pointer-events: auto;
  }
}
@media (max-width: 780px) {
  .fb-sp-drawer {
    width: min(560px, calc(100vw - 16px));
  }
}
@container (max-width: 679px) {
  .fb-mem-frame:has(.fb-dream-workspace) {
    height: auto;
  }
  .fb-dream-workspace {
    height: auto;
    grid-template-columns: minmax(0, 1fr);
  }
  .fb-dream-search {
    width: 100%;
  }
  .fb-dream-topbar {
    flex-wrap: wrap;
  }
}
@media (prefers-reduced-motion: reduce) {
  .fb-sp-drawer {
    animation: none;
  }
}`
