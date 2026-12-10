import {
  MAX_REMINDER_CHAIN_DEPTH,
  MAX_REMINDER_CHAIN_WINDOW_MS,
  MIN_CHAINED_REMINDER_BACKOFF_SECONDS,
  type LarkReminderItem,
  type LarkReminderOrigin,
} from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'

export interface ReminderChainMetadata {
  readonly rootReminderId: string
  readonly parentReminderId: string
  readonly chainDepth: number
  readonly chainStartedAtMs: number
}

export function parseReminderTargetIso(
  input: { readonly at?: string; readonly afterSeconds?: number },
  nowMs = Date.now(),
): string {
  if (input.afterSeconds !== undefined) {
    if (!Number.isFinite(input.afterSeconds) || input.afterSeconds <= 0) {
      throw new Error('afterSeconds 必须为正数')
    }
    return new Date(nowMs + Math.round(input.afterSeconds * 1000)).toISOString()
  }
  const raw = input.at?.trim() ?? ''
  if (!raw) throw new Error('必须提供触发时间（at 或 afterSeconds）')
  // Support "YYYY-MM-DD HH:mm" in local timezone as well as full ISO strings
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(:\d{2})?$/.test(raw)
    ? raw.replace(/\s+/, 'T')
    : raw
  const parsedMs = Date.parse(normalized)
  if (!Number.isFinite(parsedMs)) {
    throw new Error(`无法解析触发时间 "${raw}"，请使用 YYYY-MM-DD HH:mm 或 ISO 格式`)
  }
  if (parsedMs <= nowMs - 5_000) {
    throw new Error('提醒触发时间必须在当前时间之后')
  }
  return new Date(parsedMs).toISOString()
}

export function formatFriendlyLocalTime(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function validateReminderChainAndDedup(input: {
  readonly store: LarkBridgeStore
  readonly activeReminderIdForSession?: string
  readonly sourceSessionId?: string
  readonly origin: LarkReminderOrigin
  readonly rawScheduledAt: string
  readonly scheduledAt: string
  readonly nowMs: number
}): {
  readonly parent?: LarkReminderItem
  readonly chainMeta?: ReminderChainMetadata
} {
  const { store, activeReminderIdForSession, sourceSessionId, origin, rawScheduledAt, scheduledAt, nowMs } =
    input
  let parent: LarkReminderItem | undefined
  if (sourceSessionId) {
    parent = activeReminderIdForSession
      ? store.getReminder(activeReminderIdForSession)
      : store.listReminders('all').find((r) => r.lastSessionId === sourceSessionId)
  }

  let chainMeta: ReminderChainMetadata | undefined
  if (parent) {
    const nextDepth = (parent.chainDepth ?? 0) + 1
    const rootReminderId = parent.rootReminderId ?? parent.id
    // Anchor chain window at first trigger time (not early creation time) so reminders
    // scheduled days/weeks ahead (e.g. "next week") can still be deferred once they fire.
    const parentScheduledMs = Date.parse(parent.scheduledAt)
    const chainStartedAtMs =
      parent.chainStartedAtMs ??
      (Number.isFinite(parentScheduledMs)
        ? Math.max(parent.createdAtMs, parentScheduledMs)
        : parent.createdAtMs)

    if (nextDepth > MAX_REMINDER_CHAIN_DEPTH) {
      throw new Error(
        `已达到单次提醒链式续查上限（最多 ${MAX_REMINDER_CHAIN_DEPTH} 次续查），禁止继续自动轮询；若事项仍未闭环请直接提醒负责人处理，或改用周期性任务（workmate schedule）`,
      )
    }

    const maxWindowMs = MAX_REMINDER_CHAIN_WINDOW_MS
    const rawScheduledMs = Date.parse(rawScheduledAt)
    const scheduledMs = Date.parse(scheduledAt)
    if (rawScheduledMs - chainStartedAtMs > maxWindowMs) {
      const days = Math.round(maxWindowMs / (24 * 3_600_000))
      throw new Error(
        `该提醒链已超过最长自动续查窗口（${days} 天），禁止继续自动续查；请直接向负责人同步现状并由人工决定后续动作`,
      )
    }

    const backoffSchedule = MIN_CHAINED_REMINDER_BACKOFF_SECONDS
    const minBackoffSec =
      backoffSchedule[Math.min(nextDepth - 1, backoffSchedule.length - 1)] ?? 600
    if (scheduledMs - nowMs < minBackoffSec * 1000 - 5_000) {
      const minMins = Math.round(minBackoffSec / 60)
      throw new Error(
        `第 ${nextDepth} 次链式续查间隔不得短于 ${minMins} 分钟（指数退避保护），请拉大复查间隔或直接向负责人汇报`,
      )
    }

    chainMeta = {
      rootReminderId,
      parentReminderId: parent.id,
      chainDepth: nextDepth,
      chainStartedAtMs,
    }
  }

  if (origin.chatType === 'group' && origin.chatId && origin.replyToMessageId) {
    const duplicate = store
      .listReminders('active')
      .find(
        (r) =>
          (r.status === 'scheduled' || r.status === 'pending_confirm') &&
          r.id !== parent?.id &&
          r.origin.botId === origin.botId &&
          r.origin.chatId === origin.chatId &&
          r.origin.replyToMessageId === origin.replyToMessageId,
      )
    if (duplicate) {
      throw new Error(
        `当前话题已存在待触发提醒 ${duplicate.id}「${duplicate.title}」（${formatFriendlyLocalTime(duplicate.scheduledAt)}），请使用 workmate reminder update ${duplicate.id} 更新或先取消原提醒，禁止重复创建`,
      )
    }
  }

  return {
    ...(parent ? { parent } : {}),
    ...(chainMeta ? { chainMeta } : {}),
  }
}
