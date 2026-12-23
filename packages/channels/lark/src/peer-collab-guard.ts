import {
  DEFAULT_COLLAB_MAX_HOPS,
  type CollabPeerEntry,
  type GroupCollabConfig,
  type PeerCollabTurnMeta,
} from './peer-collab-types.js'
import { escapeXmlAttr } from './xml-attr.js'

export interface BotMentionGuardGroupLike {
  readonly collab?: GroupCollabConfig
  readonly listener?: {
    readonly enabled: boolean
    readonly senderTypes: readonly ('user' | 'bot')[]
    readonly senderFilterMode: 'all_except_excluded' | 'include_only'
    readonly senderOpenIds: readonly string[]
    readonly memberOverrides: Readonly<Record<string, boolean>>
  }
}

export interface BotMentionGuardMessageLike {
  readonly messageId: string
  readonly rootId?: string
  readonly threadId?: string
  readonly senderOpenId?: string
  readonly senderType: 'user' | 'bot'
}

export type BotDirectMentionVerdict =
  | {
      readonly kind: 'allow_peer_collab'
      readonly peer: CollabPeerEntry
      readonly meta: PeerCollabTurnMeta
    }
  | {
      readonly kind: 'fallthrough_to_listener'
    }
  | {
      readonly kind: 'block'
      readonly reason:
        | 'bot_mention_blocked'
        | 'peer_collab_sender_not_allowed'
        | 'peer_collab_hop_limit'
    }

export const TOP_LEVEL_PEER_COLLAB_ANCHOR_PREFIX = 'chat:'
export const TOP_LEVEL_PEER_COLLAB_ANCHOR_SUFFIX = ':top'

export function formatTopLevelPeerCollabAnchor(chatId: string): string {
  return `${TOP_LEVEL_PEER_COLLAB_ANCHOR_PREFIX}${chatId.trim()}${TOP_LEVEL_PEER_COLLAB_ANCHOR_SUFFIX}`
}

export function isTopLevelPeerCollabAnchor(anchor: string): boolean {
  const clean = anchor.trim()
  return (
    clean.startsWith(TOP_LEVEL_PEER_COLLAB_ANCHOR_PREFIX) &&
    clean.endsWith(TOP_LEVEL_PEER_COLLAB_ANCHOR_SUFFIX) &&
    clean.length >
      TOP_LEVEL_PEER_COLLAB_ANCHOR_PREFIX.length + TOP_LEVEL_PEER_COLLAB_ANCHOR_SUFFIX.length
  )
}

/**
 * Canonical thread anchor used to scope peer-collaboration hop counting and
 * human-message resets within a group conversation.
 *
 * For non-thread top-level group bot mentions (no `rootId` and no `threadId`),
 * falls back to a chat-wide top-level anchor (`chat:<chatId>:top`) so top-level
 * bot-to-bot mentions cannot reset their own hop counter on every message ID.
 */
export function resolvePeerCollabThreadAnchor(
  msg: Pick<BotMentionGuardMessageLike, 'rootId' | 'threadId' | 'messageId'> & {
    readonly chatId?: string
  },
): string {
  const threaded = msg.rootId?.trim() || msg.threadId?.trim()
  if (threaded) return threaded
  const chatId = msg.chatId?.trim()
  if (chatId) return formatTopLevelPeerCollabAnchor(chatId)
  return msg.messageId.trim()
}

export function findCollabPeer(
  collab: GroupCollabConfig | undefined,
  senderOpenId: string | undefined,
): CollabPeerEntry | undefined {
  if (!collab?.enabled) return undefined
  const cleanId = senderOpenId?.trim()
  if (!cleanId) return undefined
  return collab.peers.find((peer) => peer.openId === cleanId)
}

export function findAllowedCollabHandoffPeer(
  collab: GroupCollabConfig | undefined,
  senderOpenId: string | undefined,
): CollabPeerEntry | undefined {
  const peer = findCollabPeer(collab, senderOpenId)
  return peer && peer.allowHandoff !== false ? peer : undefined
}

/**
 * True when `senderOpenId` is a registered peer bot in an enabled collab group.
 * Used to exclude peer-collab bots from passive listener rules so they cannot
 * double-trigger via both peer-collab and passive listening.
 */
export function isCollabPeerSender(
  collab: GroupCollabConfig | undefined,
  senderOpenId: string | undefined,
): boolean {
  return Boolean(findCollabPeer(collab, senderOpenId))
}

function listenerAllowsBotSender(
  listener: NonNullable<BotMentionGuardGroupLike['listener']>,
  senderOpenId: string | undefined,
): boolean {
  if (!listener.enabled) return false
  if (senderOpenId && Object.prototype.hasOwnProperty.call(listener.memberOverrides, senderOpenId)) {
    return Boolean(listener.memberOverrides[senderOpenId])
  }
  if (listener.senderTypes.length > 0 && !listener.senderTypes.includes('bot')) {
    return false
  }
  if (listener.senderFilterMode === 'include_only') {
    return Boolean(senderOpenId && listener.senderOpenIds.includes(senderOpenId))
  }
  if (senderOpenId && listener.senderOpenIds.includes(senderOpenId)) {
    return false
  }
  return true
}

/**
 * Fail-closed gate for direct `@bot` mentions sent by another bot/app.
 *
 * - Default (collab disabled): blocks bot-to-bot direct mentions (`bot_mention_blocked`)
 *   to stop infinite mention loops in `post` / `text` reply modes, while letting
 *   explicitly configured bot-enabled passive listeners (e.g. alert/CI bots) fall through.
 * - Collab enabled: allows whitelisted peers with `allowHandoff !== false` up to
 *   `collab.maxHops` consecutive bot turns since the last human message, tagging the
 *   last allowed hop as `finalRound: true`.
 */
export function evaluateBotDirectMention(input: {
  readonly group?: BotMentionGuardGroupLike
  readonly msg: BotMentionGuardMessageLike
  readonly hopCount?: number
}): BotDirectMentionVerdict {
  const collab = input.group?.collab
  const senderOpenId = input.msg.senderOpenId?.trim() || undefined

  if (collab?.enabled && collab.peers.length > 0) {
    const peer = findCollabPeer(collab, senderOpenId)
    if (peer) {
      if (peer.allowHandoff === false) {
        return { kind: 'block', reason: 'peer_collab_sender_not_allowed' }
      }
      const maxHops = Math.max(1, Math.floor(collab.maxHops || DEFAULT_COLLAB_MAX_HOPS))
      const currentHops = Math.max(0, Math.floor(input.hopCount ?? 0))
      if (currentHops >= maxHops) {
        return { kind: 'block', reason: 'peer_collab_hop_limit' }
      }
      const nextHop = currentHops + 1
      return {
        kind: 'allow_peer_collab',
        peer,
        meta: {
          ...(senderOpenId ? { peerOpenId: senderOpenId } : {}),
          ...(peer.name ? { peerName: peer.name } : {}),
          hopCount: nextHop,
          maxHops,
          finalRound: nextHop >= maxHops,
        },
      }
    }
    if (input.group?.listener && listenerAllowsBotSender(input.group.listener, senderOpenId)) {
      return { kind: 'fallthrough_to_listener' }
    }
    return { kind: 'block', reason: 'peer_collab_sender_not_allowed' }
  }

  if (input.group?.listener && listenerAllowsBotSender(input.group.listener, senderOpenId)) {
    return { kind: 'fallthrough_to_listener' }
  }
  return { kind: 'block', reason: 'bot_mention_blocked' }
}

export const PEER_COLLAB_FINAL_ROUND_GUIDANCE =
  '本轮已达自动接力上限，禁止继续交棒、调用 `workmate peer handoff` 或 @ 其他智能体。请直接汇总结果和剩余工作，@ 已核实的人类发起人通知收尾；身份不明只用职责称谓。通知不等于要求确认，确需人介入时先说具体动作。'

export function composePeerCollabTurnReminder(meta: PeerCollabTurnMeta): string {
  const attrs = [
    `hop="${meta.hopCount}"`,
    `max_hops="${meta.maxHops}"`,
    ...(meta.finalRound ? ['final_round="true"'] : []),
    ...(meta.peerName ? [`from_peer="${escapeXmlAttr(meta.peerName)}"`] : []),
    ...(meta.peerOpenId ? [`from_open_id="${escapeXmlAttr(meta.peerOpenId)}"`] : []),
  ]
  const lines = [
    `<peer_collab ${attrs.join(' ')}>`,
    `当前消息由协作同伴（${meta.peerName || meta.peerOpenId || '同伴智能体'}）触发，属于本话题第 ${meta.hopCount}/${meta.maxHops} 轮智能体协作。`,
  ]
  if (meta.finalRound) {
    lines.push(`末轮收敛约束：${PEER_COLLAB_FINAL_ROUND_GUIDANCE}`)
  } else {
    lines.push(
      '协作收敛约束：若对方仅做确认、致谢或结论已收口无需补充，请直接调用 `workmate silence` 保持静默，切勿礼貌性互回；确需交棒给其他同伴时，在输出最终结论前运行 `workmate peer handoff --to <同伴> --summary "<摘要>"`（切勿在正文手写多个 @ 触发并发）。',
    )
  }
  lines.push('</peer_collab>')
  return lines.join('\n')
}
