export const TASK_DETAIL_CSS = `
dialog.fb-task-detail {
  position: fixed;
  inset: 0 0 0 auto;
  box-sizing: border-box;
  width: min(505px, 100%);
  height: 100%;
  max-width: none;
  max-height: none;
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: 0;
  padding: 0;
  border: none;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  box-shadow: -8px 0 28px var(--dsw-alias-bg-mask-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  overflow-wrap: anywhere;
}
.fb-task-detail::backdrop { background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); }
.fb-task-detail > article {
  min-height: 100%;
  box-sizing: border-box;
  padding: calc(18px + var(--dsh-frame-top-clearance, 0px)) 28px 32px;
}
.fb-task-detail-row { display: flex; gap: 12px; align-items: center; justify-content: space-between; }
.fb-task-detail-row strong { font-size: 15px; font-weight: 550; }
.fb-task-detail-row + .fb-task-detail-row { margin-top: 14px; }
.fb-task-detail header { margin-bottom: 18px; }
.fb-task-detail h2 { margin: 0; font-size: 21px; line-height: 1.45; font-weight: 550; }
.fb-task-detail-origin { margin-top: 8px; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.fb-task-detail p { line-height: 1.75; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }
.fb-task-detail .fb-topic-rename-input { min-width: 0; }
.fb-task-detail [role='status'], .fb-task-detail [role='alert'] {
  margin-bottom: 12px; font-size: 13px; color: var(--dsw-alias-label-secondary);
}
.fb-task-detail [role='alert'] { color: var(--dsw-alias-state-error-primary); }
.fb-task-confirm, .fb-task-detail-links {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 20px;
  padding-top: 20px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.fb-task-detail-links { flex-direction: row; align-items: center; flex-wrap: wrap; }
.fb-task-detail-links:empty { display: none; }
.fb-task-detail-links > button:not(.fb-inline-jump) { margin-left: auto; }
.fb-approval-meta { font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.fb-approval-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.fb-approval-reject { color: var(--dsw-alias-state-error-primary); }
.fb-approval-reject:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
.fb-ask-list, .fb-ask-item, .fb-ask-options { display: flex; flex-direction: column; gap: 8px; }
.fb-ask-list { gap: 20px; }
.fb-ask-q, .fb-ask-detail { white-space: pre-wrap; }
.fb-ask-q { font-size: 15px; line-height: 22px; font-weight: 500; }
.fb-ask-kind, .fb-ask-required { margin-right: 6px; font-size: 12px; font-weight: 400; }
.fb-ask-kind { color: var(--dsw-alias-label-tertiary); }
.fb-ask-required { color: var(--dsw-alias-state-error-primary); }
.fb-ask-detail { font-size: 13px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
.fb-ask-chip .fb-ask-detail { display: block; margin-top: 2px; }
.fb-ask-chip {
  display: flex; align-items: center; gap: 10px; min-height: 43px; padding: 8px 11px; text-align: left;
  white-space: pre-wrap; overflow-wrap: anywhere; border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}
.fb-ask-chip::before {
  content: ''; box-sizing: border-box; flex: none; width: 15px; height: 15px;
  border: 1px solid var(--dsw-alias-label-tertiary); border-radius: 50%;
}
.fb-ask-options[data-multi] .fb-ask-chip::before { border-radius: 4px; }
.fb-ask-chip:disabled { opacity: 0.65; cursor: default; }
.fb-ask-chip:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.fb-ask-chip[aria-pressed='true'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 58%, var(--dsw-alias-bg-base));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 6%, transparent);
}
.fb-ask-chip[aria-pressed='true']::before {
  border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-primary);
  box-shadow: inset 0 0 0 3px var(--dsw-alias-bg-base);
}
.fb-ask-custom { width: 100%; max-width: 460px; }
.fb-ask-custom .fb-ask-custom-input { display: flex; width: 100%; box-sizing: border-box; }
.fb-ask-custom .fb-ask-custom-input input { flex: 1; min-width: 0; }
@media (max-width: 760px) {
  dialog.fb-task-detail { width: 100%; border: none; }
  .fb-task-detail > article { padding: calc(12px + var(--dsh-frame-top-clearance, 0px)) 20px 32px; }
  .fb-task-detail h2 { font-size: 20px; }
  .fb-task-detail button { min-height: 44px; }
}
@media (prefers-reduced-motion: no-preference) {
  .fb-task-detail[open] { animation: fb-sp-slide-in 180ms cubic-bezier(0.22, 1, 0.36, 1); }
}
`
