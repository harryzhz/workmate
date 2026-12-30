import type { InboundLarkMessage, LarkBotConfig } from '@workmate/channel-lark'
import type { AgentDecision } from '../session-coordinator.js'
import type { LarkPendingTurn } from '../types.js'

export type AppsTurn = Pick<AgentDecision, 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'> & {
  /** Persist only a claim or verified platform receipt, never the draft or its capability. */
  readonly early?: 'claimed' | import('./delivery.js').PreviewCardReceipt
  readonly mode: 'explicit' | 'auto' | 'empty' | 'batch-text'
}

// A coalesced answer keeps the apps's text restrictions, but grants no single-answer capability.
export function isPinnedApps(apps?: AppsTurn) {
  return !!apps && apps.mode !== 'batch-text'
}

export function isExplicitApps(mode?: AppsTurn['mode']): mode is 'explicit' | 'empty' {
  return mode === 'explicit' || mode === 'empty'
}

// Stored with the original inbound envelope. No program, apps ID or session ticket is persisted here.
export function appsTurn(mode: AppsTurn['mode'], decision: AgentDecision): AppsTurn {
  const { agentPreset, runtimeProfileId, model, reasoningEffort } = decision
  return { mode, agentPreset, runtimeProfileId, model, reasoningEffort }
}

export function sameAppsRecipient(turn: Pick<LarkPendingTurn, 'botId' | 'chatId' | 'messageId' | 'inboundMsg' | 'replyMode'>,
  bot: LarkBotConfig | undefined, msg: InboundLarkMessage | undefined, mode: LarkPendingTurn['replyMode']) {
  const original = turn.inboundMsg
  return !!original && !!msg && !!bot?.enabled && msg.senderType === 'user' && !!msg.senderOpenId &&
    bot.id === turn.botId && msg.botId === bot.id && original.botId === bot.id &&
    msg.larkAppId === bot.larkAppId && original.larkAppId === bot.larkAppId &&
    msg.chatId === turn.chatId && original.chatId === turn.chatId && msg.chatType === original.chatType &&
    msg.messageId === turn.messageId && original.messageId === turn.messageId &&
    msg.senderOpenId === original.senderOpenId && msg.rootId === original.rootId && msg.threadId === original.threadId &&
    msg.replyAnchorMessageId === original.replyAnchorMessageId && mode === turn.replyMode
}

// Only a group with a verified chat ID can share a recall between receiving applications.
export function appsRecallMatches(msg: Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType'>,
  botId: string, chatId?: string) {
  if (chatId && msg.chatId !== chatId) return false
  return msg.botId === botId || (!!chatId && msg.chatType === 'group')
}
