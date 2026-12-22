import { asRecord, asString } from '@workmate/runtime-shared-stdio'
import type { CodexApprovalDecision, CodexModelInfo, CodexSandboxMode } from './types.js'

export function extractCodexNotificationThreadId(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined
  const rec = params as Record<string, unknown>
  const direct =
    typeof rec.threadId === 'string'
      ? rec.threadId
      : typeof rec.thread_id === 'string'
        ? rec.thread_id
        : undefined
  if (direct?.trim()) return direct.trim()
  const turn =
    rec.turn && typeof rec.turn === 'object' ? (rec.turn as Record<string, unknown>) : undefined
  if (typeof turn?.threadId === 'string' && turn.threadId.trim()) return turn.threadId.trim()
  if (typeof turn?.thread_id === 'string' && turn.thread_id.trim()) return turn.thread_id.trim()
  const thread =
    rec.thread && typeof rec.thread === 'object'
      ? (rec.thread as Record<string, unknown>)
      : undefined
  if (typeof thread?.id === 'string' && thread.id.trim()) return thread.id.trim()
  return undefined
}

// thread/start can report an effort without the current collaboration mode.
// Rejoin that same thread only if a later turn needs to clear the override.
export type ThreadEffortOverride = 'read-mode' | {
  readonly mode: string
  readonly settings: { readonly model: string; readonly developer_instructions: string | null }
}

export function threadEffortOverride(
  response: unknown,
  requestedEffort?: string,
): ThreadEffortOverride | undefined {
  const data = asRecord(response)
  const collaboration = asRecord(data?.collaborationMode)
  const settings = asRecord(collaboration?.settings)
  const effort =
    settings?.reasoning_effort ??
    data?.reasoningEffort ??
    data?.effort ??
    asRecord(data?.thread)?.reasoningEffort ??
    requestedEffort
  if (!asString(effort)) return undefined
  const mode = asString(collaboration?.mode)
  const model = asString(settings?.model)
  const instructions = settings?.developer_instructions
  if (!mode || !model || (instructions !== null && typeof instructions !== 'string')) {
    return 'read-mode'
  }
  return {
    ...collaboration,
    mode,
    settings: { ...settings, model, developer_instructions: instructions },
  }
}

export function sandboxPolicyForTurn(sandbox?: CodexSandboxMode): Record<string, unknown> | undefined {
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' }
  if (sandbox === 'workspace-write') return { type: 'workspaceWrite' }
  if (sandbox === 'read-only') return { type: 'readOnly' }
  return undefined
}

export function mapApprovalResponse(method: string, decision: CodexApprovalDecision): unknown {
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    if (decision === 'allow-session') return { decision: 'approved_for_session' }
    if (decision === 'allow-once') return { decision: 'approved' }
    return { decision: 'denied' }
  }
  if (method === 'item/permissions/requestApproval') {
    return decision === 'reject'
      ? { permissions: {}, scope: 'turn', decision: 'decline' }
      : { permissions: {}, scope: 'turn' }
  }
  if (decision === 'allow-session') return { decision: 'acceptForSession' }
  if (decision === 'allow-once') return { decision: 'accept' }
  return { decision: 'decline' }
}

function effortId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (!value || typeof value !== 'object') return undefined
  const entry = value as Record<string, unknown>
  const id = entry.reasoningEffort ?? entry.reasoning_effort ?? entry.effort
  return typeof id === 'string' ? id.trim() || undefined : undefined
}

/** Missing metadata allows a fallback. An explicit empty list disables the picker. */
export function parseCodexReasoning(item: Record<string, unknown>): {
  readonly reasoningEfforts?: readonly string[]
  readonly defaultEffort?: string
} {
  const raw = [
    item.supportedReasoningEfforts,
    item.supported_reasoning_efforts,
    item.supported_reasoning_levels,
  ].find(Array.isArray)
  const defaultEffort =
    effortId(item.defaultReasoningEffort) ??
    effortId(item.default_reasoning_effort) ??
    effortId(item.default_reasoning_level)
  const efforts = raw?.map(effortId).filter((id): id is string => id !== undefined)
  return {
    ...(efforts ? { reasoningEfforts: [...new Set(efforts)] } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

export function parseModelList(result: unknown): { models: CodexModelInfo[]; nextCursor?: string } {
  const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const data = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : []
  const models: CodexModelInfo[] = []
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (item.hidden === true || item.visibility === 'hidden') continue
    const id =
      typeof item.id === 'string' && item.id
        ? item.id
        : typeof item.model === 'string' && item.model
          ? item.model
          : typeof item.slug === 'string' && item.slug
            ? item.slug
            : ''
    if (!id) continue
    const name =
      typeof item.displayName === 'string' && item.displayName.trim()
        ? item.displayName.trim()
        : typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : id
    const { reasoningEfforts, defaultEffort } = parseCodexReasoning(item)
    const rawWindow =
      typeof item.contextWindow === 'number'
        ? item.contextWindow
        : typeof item.context_window === 'number'
          ? item.context_window
          : undefined
    const contextWindow =
      rawWindow !== undefined && Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : undefined
    models.push({
      id,
      name,
      supportedReasoningEfforts: reasoningEfforts ?? [],
      ...(reasoningEfforts !== undefined ? { reasoningEffortsDeclared: true } : {}),
      ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(item.isDefault === true ? { isDefault: true } : {}),
    })
  }
  const nextCursor =
    typeof record.nextCursor === 'string' && record.nextCursor.length > 0
      ? record.nextCursor
      : undefined
  return { models, ...(nextCursor ? { nextCursor } : {}) }
}
