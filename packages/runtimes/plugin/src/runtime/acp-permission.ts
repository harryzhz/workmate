import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PermissionPresetService } from '@deepseek-ai/dsh-permission-presets'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { AcpPermissionOutcome, AcpPermissionRequest } from '@workmate/runtime-acp'
import { asRecord, type JsonRecord } from '@workmate/runtime-shared-stdio'
import type { ExternalAgent } from '../external-agent.js'

const FULL_ACCESS = 'danger-full-access'

function hasFullAccess(ctx: Context, session: ExternalAgent['session'], approval: ApprovalService): boolean {
  try {
    const presets: PermissionPresetService | undefined = ctx.get('permissionPresets')
    // A delegated Auto session can also have full sandbox access and policy "never".
    if (presets?.current(session) !== FULL_ACCESS) return false
    const spec = presets.resolve(FULL_ACCESS)
    if (spec.sandbox !== FULL_ACCESS || spec.approval !== 'never') return false
    // DSH resolves a session override before its configured default. Missing policy means ask.
    return (approval.overrideOf(session) ?? approval.config?.policy) === 'never'
  } catch {
    // A partially activated host may throw while reading its permission projection.
    ctx.logger?.warn?.('[workmate-runtimes] ACP permission preset unavailable, deferring to host approval')
    return false
  }
}

function onlyKeys(record: JsonRecord, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key))
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTaskProgressCall(name: string, args: JsonRecord): boolean {
  switch (name) {
    case 'manage_task':
      if (args.Action === 'list') return onlyKeys(args, ['Action'])
      return args.Action === 'status' && nonBlank(args.TaskId) && onlyKeys(args, ['Action', 'TaskId'])
    case 'schedule':
      return onlyKeys(args, ['DurationSeconds', 'Prompt', 'TimerCondition', 'IsDaemon', 'ExactTiming']) &&
        nonBlank(args.Prompt) && typeof args.DurationSeconds === 'number' &&
        Number.isSafeInteger(args.DurationSeconds) && args.DurationSeconds > 0 &&
        (args.TimerCondition === undefined || nonBlank(args.TimerCondition)) &&
        (args.IsDaemon === undefined || args.IsDaemon === false) &&
        (args.ExactTiming === undefined || args.ExactTiming === false)
    case 'update_steps':
      return onlyKeys(args, ['steps']) && Array.isArray(args.steps) && args.steps.length <= 12 &&
        args.steps.every((item) => {
          const step = asRecord(item)
          return step && onlyKeys(step, ['title', 'status']) && nonBlank(step.title) &&
            typeof step.status === 'string' &&
            ['pending', 'in_progress', 'done', 'skipped', 'failed'].includes(step.status)
        })
    default:
      return false
  }
}

function isAgyTaskRequest(request: AcpPermissionRequest, externalId: string | undefined): boolean {
  const root = asRecord(request.rawParams)
  if (!root || !nonBlank(externalId) || root.sessionId !== externalId) return false
  if (!onlyKeys(root, ['sessionId', 'title', 'subject', 'toolCall', 'options'])) return false
  const subject = asRecord(root.subject)
  if (root.subject !== undefined && (
    subject?.type !== 'tool_call' || root.toolCall !== undefined || !onlyKeys(subject, ['type', 'toolCall'])
  )) return false

  // Display names may come from a title or another runtime's metadata. Check the actual call.
  const tool = asRecord(subject ? subject.toolCall : root.toolCall)
  if (!tool || !nonBlank(tool.toolCallId) || tool.name !== request.toolName) return false
  if (
    !onlyKeys(tool, ['toolCallId', 'sessionUpdate', 'kind', 'name', 'title', 'status', 'args', 'rawInput']) ||
    (tool.kind !== 'other' && tool.kind !== 'custom') ||
    (tool.sessionUpdate !== undefined && tool.sessionUpdate !== 'tool_call') ||
    (tool.status !== undefined && tool.status !== 'pending')
  ) return false
  const args = asRecord(tool.args ?? tool.rawInput)
  if (!args || !isTaskProgressCall(request.toolName, args)) return false
  return tool.args === undefined || tool.rawInput === undefined || isDeepStrictEqual(tool.args, tool.rawInput)
}

function explicitAllowOnce(request: AcpPermissionRequest): string | undefined {
  const raw = asRecord(request.rawParams)?.options
  if (!Array.isArray(raw) || raw.length !== request.options.length) return undefined
  let once: string | undefined
  // Hot-reloaded ACP clients can still supply a synthetic kind for incomplete options.
  for (const option of raw) {
    const entry = asRecord(option)
    if (!entry || !onlyKeys(entry, ['kind', 'optionId', 'name'])) return undefined
    if (!nonBlank(entry.kind) || !nonBlank(entry.optionId) || !nonBlank(entry.name)) return undefined
    const { kind, optionId } = entry
    if (!['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(kind)) return undefined
    if (kind !== 'allow_once') continue
    // Only the wire ids for a one-shot AGY grant are understood here.
    if (once || (optionId !== 'allow' && optionId !== 'allow_once')) return undefined
    once = optionId
  }
  return once
}

export async function bridgeAcpPermission(
  ctx: Context,
  agent: ExternalAgent,
  request: AcpPermissionRequest,
  signal: AbortSignal,
  externalId: string | undefined,
): Promise<AcpPermissionOutcome> {
  if (signal.aborted) return { outcome: 'cancelled' }
  const approval = ctx.get('approval')
  if (typeof approval?.request !== 'function' || (request.sessionId && request.sessionId !== externalId)) {
    return { outcome: 'cancelled' }
  }

  // A duplicate id can turn even a rejection into a grant on the wire.
  const ids = new Set<string>()
  for (const { optionId } of request.options) {
    if (!optionId || optionId !== optionId.trim() || ids.has(optionId)) return { outcome: 'cancelled' }
    ids.add(optionId)
  }

  const runtime = agent.runtime
  if ((runtime?.parentRuntimeId ?? runtime?.id) === 'agy' && isAgyTaskRequest(request, externalId)) {
    const optionId = explicitAllowOnce(request)
    if (optionId && hasFullAccess(ctx, agent.session, approval) && !signal.aborted) {
      return { outcome: 'selected', optionId }
    }
  }
  if (signal.aborted) return { outcome: 'cancelled' }
  const outcome = await approval.request({
    agent,
    toolName: request.toolName,
    ...(request.callId ? { callId: brandString<ToolCallId>(request.callId) } : {}),
    reason: request.reason,
    signal,
  })
  if (signal.aborted || outcome === 'cancelled') return { outcome: 'cancelled' }
  if (outcome === 'allowed-once') {
    const scope = ctx.get('workmateApprovalScope')?.consumeGrantScope(
      String(agent.session.id), request.toolName, request.callId,
    )
    const always = scope === 'session' && request.options.find((o) => o.kind === 'allow_always')
    const grant = always || request.options.find((o) => o.kind === 'allow_once')
    if (grant) return { outcome: 'selected', optionId: grant.optionId }
  }
  const reject = request.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
  if (!reject || /^(?:allow(?:_once|_always)?|approve|yes)$/i.test(reject.optionId)) return { outcome: 'cancelled' }
  return { outcome: 'selected', optionId: reject.optionId }
}
