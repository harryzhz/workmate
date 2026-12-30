import { AUTOMATION_AND_UPDATES_CSS } from './styles/automation-and-updates.js'
import { COCKPIT_AND_ROUTING_CSS } from './styles/cockpit-and-routing.js'
import { COLLAB_TASK_DRAWER_CSS } from './styles/collab-task-drawer.js'
import { COLLAB_TEAMS_CSS } from './styles/collab-teams.js'
import { DIALOGS_BASE_CSS } from './styles/dialogs-base.js'
import { DREAMING_DRAWER_CSS } from './styles/dreaming-drawer.js'
import { INTERACTIVE_AND_RESPONSIVE_CSS } from './styles/interactive-and-responsive.js'
import { LAYOUT_AND_FIELDS_CSS } from './styles/layout-and-fields.js'
import { LIVE_CSS } from './styles/live.js'
import { MEMORY_CSS } from './styles/memory.js'
import { RUNTIME_QUOTA_CSS } from './styles/runtime-quota.js'
import { TASKS_CSS } from './styles/tasks.js'
import { TASK_DETAIL_CSS } from './styles/task-detail.js'

const STYLE_ELEMENT_ID = 'workmate-styles'

/**
 * Composed WorkMate UI stylesheet assembled from domain-scoped modules.
 * Cascade invariant: `DIALOGS_BASE_CSS` (`.fb-schedule-dialog` shared shell) must
 * precede specialized modal overrides in `MEMORY_CSS` and `AUTOMATION_AND_UPDATES_CSS`.
 */
export const WORKMATE_UI_CSS = [
  '',
  LAYOUT_AND_FIELDS_CSS,
  DIALOGS_BASE_CSS,
  LIVE_CSS,
  MEMORY_CSS,
  DREAMING_DRAWER_CSS,
  COLLAB_TASK_DRAWER_CSS,
  AUTOMATION_AND_UPDATES_CSS,
  COCKPIT_AND_ROUTING_CSS,
  RUNTIME_QUOTA_CSS,
  COLLAB_TEAMS_CSS,
  TASKS_CSS,
  TASK_DETAIL_CSS,
  INTERACTIVE_AND_RESPONSIVE_CSS,
  '',
].join('\n')

export function ensureLarkUiStyles(): void {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(STYLE_ELEMENT_ID)
  if (existing) {
    if (existing.textContent !== WORKMATE_UI_CSS) existing.textContent = WORKMATE_UI_CSS
    return
  }
  const el = document.createElement('style')
  el.id = STYLE_ELEMENT_ID
  el.textContent = WORKMATE_UI_CSS
  document.head.appendChild(el)
}
