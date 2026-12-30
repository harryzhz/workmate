import { randomUUID } from 'node:crypto'
import {
  buildRouteKey, isUserAllowedForP2p, type InboundLarkMessage, type LarkBotConfig,
  type SendLarkReplyOptions, type SendLarkReplyResult,
} from '@workmate/channel-lark'
import { directApps } from '../apps.js'
import type { AgentDecision } from '../session-coordinator.js'
import type { LarkManagedSession } from '../types.js'
import type { LarkBridgeStore } from '../store.js'
import { appsEnabled, type AppsStore } from './policy.js'
import { appsReplyAnchor, confirmedParts } from './audience.js'

type Store = AppsStore & Pick<LarkBridgeStore, 'db'>
type Mode = SendLarkReplyOptions['replyMode']
export interface AppsBodyReceipt {
  seq: number
  routeKey: string
  replyMode: Mode
  receipts: readonly SendLarkReplyResult[]
}

// Kept out of the session DTO. Only the original direct, human request may issue
// this record. Neither a managed session nor its msg: route is authorization.
export interface AppsMessageOrigin extends Pick<InboundLarkMessage,
  'botId' | 'chatId' | 'larkAppId' | 'messageId' | 'rootId' | 'threadId' | 'replyAnchorMessageId'> {
  key: string
  senderOpenId: string
  chatType: 'p2p' | 'group'
  replyMode: Mode
  body?: { seq: number; ids: string[]; threadId?: string }
}

function messageRoute(msg: Pick<AppsMessageOrigin, 'larkAppId' | 'chatId' | 'messageId'>) {
  return buildRouteKey(msg.larkAppId, msg.chatId, 'msg:' + msg.messageId)
}

export function appsMessageOrigin(bot: LarkBotConfig, msg: InboundLarkMessage,
  decision: AgentDecision, store: AppsStore): AppsMessageOrigin | undefined {
  if (decision.sessionMode !== 'per_message' || !msg.messageId || !msg.senderOpenId?.trim() ||
      (msg.chatType !== 'group' && msg.chatType !== 'p2p') || (decision.trigger === 'p2p') !== (msg.chatType === 'p2p') ||
      decision.routeKey !== messageRoute(msg) || directApps(bot, msg, decision, store) !== 'explicit') return
  const { botId, chatId, chatType, larkAppId, messageId, senderOpenId, threadId, rootId, replyAnchorMessageId } = msg
  return { key: randomUUID(), botId, chatId, chatType, larkAppId, messageId, senderOpenId,
    threadId, rootId, replyAnchorMessageId, replyMode: decision.replyMode }
}

function allowed(store: AppsStore, origin: AppsMessageOrigin) {
  const bot = store.getBot(origin.botId)
  return !!bot && !!origin.larkAppId && !!origin.senderOpenId && appsEnabled(bot, origin, store) &&
    (origin.chatType === 'group' || (origin.chatType === 'p2p' && isUserAllowedForP2p(bot, origin.senderOpenId, 'user')))
}

export function readMessageOrigin(store: Store, session: string, managed?: LarkManagedSession) {
  if (!managed || managed.archivedAtMs !== undefined || managed.sessionId !== session) return
  const row = store.db.prepare(`SELECT apps_origin FROM managed_sessions
    WHERE session_id=? AND archived_at_ms IS NULL AND json_valid(apps_origin)`).get(session)
  if (typeof row?.apps_origin !== 'string') return
  const origin: AppsMessageOrigin = JSON.parse(row.apps_origin)
  if (!origin?.key || !origin.messageId || managed.botId !== origin.botId || managed.chatId !== origin.chatId ||
      managed.routeKey !== messageRoute(origin) || (managed.trigger === 'p2p') !== (origin.chatType === 'p2p') ||
      !allowed(store, origin)) return
  const body = origin.body
  if (body && (!Number.isSafeInteger(body.seq) || body.seq < 0 || !Array.isArray(body.ids) ||
      !body.ids.length || body.ids.some(id => !id || typeof id !== 'string'))) return
  return origin
}

export function matchesMessage(origin: AppsMessageOrigin, msg: InboundLarkMessage, replyMode: Mode) {
  return msg.senderType === 'user' && !msg.localBusSynthetic && !msg.localBusAutomationOrigin &&
    origin.botId === msg.botId && origin.larkAppId === msg.larkAppId && origin.chatId === msg.chatId &&
    origin.chatType === msg.chatType && origin.messageId === msg.messageId && origin.senderOpenId === msg.senderOpenId &&
    origin.rootId === msg.rootId && origin.threadId === msg.threadId && origin.replyAnchorMessageId === msg.replyAnchorMessageId &&
    origin.replyMode === replyMode
}

// The first verified body fixes the sequence, platform thread and all body IDs.
// A later check must present that exact receipt even if the new envelope looks valid.
export function confirmMessage(store: Store, session: string, origin: AppsMessageOrigin, msg: InboundLarkMessage,
  proof: AppsBodyReceipt, recalled: (ids: string[]) => boolean) {
  const { seq, replyMode, receipts, routeKey } = proof
  if (!Number.isSafeInteger(seq) || seq < 0 || routeKey !== messageRoute(origin) || !matchesMessage(origin, msg, replyMode)) return false
  const ids = confirmedParts(msg, replyMode, receipts)
  if (!ids) return false
  const threadId = receipts[0]?.threadId
  const body = origin.body
  if (body) return body.seq === seq && body.threadId === threadId && body.ids.length === ids.length &&
    ids.every((id, i) => id === body.ids[i])
  // Running jobs recheck these same IDs alongside all later receipts in current().
  if (recalled([msg.messageId, appsReplyAnchor(msg, replyMode), appsReplyAnchor(msg, replyMode, receipts[0]), ...ids])) return false
  return store.db.prepare(`UPDATE managed_sessions SET apps_origin = json_set(apps_origin, '$.body', json(?))
    WHERE session_id=? AND archived_at_ms IS NULL AND json_extract(apps_origin, '$.key')=?
      AND json_type(apps_origin, '$.body') IS NULL AND NOT EXISTS (
        SELECT 1 FROM session_bindings WHERE session_id=?)`)
    .run(JSON.stringify({ seq, ids, threadId }), session, origin.key, session).changes === 1
}

// Re-enabling a group or restoring an allowlist may not reissue an old single-use grant.
export function revokeUnavailableOrigins(store: Store, botId: string, chatId?: string) {
  const audiences = store.db.prepare(`SELECT DISTINCT chat_id, json_extract(apps_origin, '$.chatType') AS kind,
      json_extract(apps_origin, '$.larkAppId') AS app,
      CASE WHEN json_extract(apps_origin, '$.chatType')='p2p' THEN json_extract(apps_origin, '$.senderOpenId') END AS sender
    FROM managed_sessions WHERE bot_id=? AND apps_origin IS NOT NULL AND (? IS NULL OR chat_id=?)`)
    .all(botId, chatId ?? null, chatId ?? null)
  if (!audiences.length) return
  const bot = store.getBot(botId)
  const denied = audiences.flatMap(row => {
    const chat = String(row.chat_id)
    const origin = { botId, chatId: chat, chatType: String(row.kind), larkAppId: String(row.app) }
    if (!bot || !appsEnabled(bot, origin, store)) return [chat]
    return row.kind === 'p2p' && !isUserAllowedForP2p(bot, String(row.sender), 'user') ? [chat] : []
  })
  if (denied.length) store.db.prepare(`UPDATE managed_sessions SET apps_origin = NULL
    WHERE bot_id=? AND apps_origin IS NOT NULL AND chat_id IN (SELECT value FROM json_each(?))`)
    .run(botId, JSON.stringify(denied))
}
