import type { GroupReplyMode, InboundLarkMessage, PreviewCardReceipt } from '@workmate/channel-lark'
import type { LarkPendingTurn } from '../types.js'
import type { RecalledTopics } from './recalled-topics.js'
import type { BridgeDatabase } from './database.js'
import { flushRecallEntries, RecallWriteRetry } from './recall-write-retry.js'

// Snapshot only routing identifiers and the verified version, never text or a grant.
export function previewReceiptKey(msg: InboundLarkMessage, mode: GroupReplyMode, card: PreviewCardReceipt) {
  return JSON.stringify([msg.botId, msg.larkAppId, msg.chatType, msg.chatId, msg.messageId, msg.senderOpenId,
    msg.senderType, msg.rootId, msg.threadId, msg.replyAnchorMessageId, mode,
    card.messageId, card.previewHash, card.chatId, card.larkAppId, card.parentId, card.rootId, card.threadId,
    card.privateBotId ?? (msg.chatType === 'p2p' ? msg.botId : undefined)])
}

type Source = Pick<LarkPendingTurn, 'botId' | 'chatId' | 'messageId' | 'inboundMsg' | 'replyMode'>

function matches(turn: Source, key: string) {
  const msg = turn.inboundMsg
  const card = msg?.appsDelivery?.early
  return !!msg && !!card && card !== 'claimed' && turn.botId === msg.botId && turn.chatId === msg.chatId &&
    turn.messageId === msg.messageId && previewReceiptKey(msg, turn.replyMode, card) === key
}

type Decision = { key: string; outcome: 'removed' | 'withdrawn' }

export class PreviewReceiptWrites {
  // At most one decision per pending turn. Never enqueue a new send or DELETE request.
  private readonly pending = new Map<string, Decision>()
  private readonly retry: RecallWriteRetry

  constructor(private readonly db: BridgeDatabase, private readonly topics: RecalledTopics) {
    this.retry = new RecallWriteRetry(() => {
      flushRecallEntries(this.pending, (id, decision) => this.write(id, decision))
    }, 'Apps预览卡清理结果暂未写入，已保留回合决定并安排重试', db, () => topics.publish())
  }

  settle(id: string, key: string, outcome: Decision['outcome']) {
    if (!this.db.isOpen || !id) return
    const previous = this.pending.get(id)
    if (previous && (previous.key !== key || previous.outcome === 'withdrawn')) return
    this.pending.set(id, { key, outcome })
    this.flush()
  }

  // Re-read the latest snapshot on every attempt. A stale ACK can neither
  // recreate a claimed row nor mutate a new recipient, card or version.
  private write(id: string, { key, outcome }: Decision) {
    const row = this.db.prepare(`SELECT bot_id, chat_id, message_id, reply_mode, inbound_msg_json
      FROM pending_turns WHERE id = ? AND json_valid(inbound_msg_json)`).get(id)
    if (!row || typeof row.inbound_msg_json !== 'string') return
    const snapshot = row.inbound_msg_json
    const turn = {
      botId: row.bot_id as string, chatId: row.chat_id as string, messageId: row.message_id as string,
      replyMode: row.reply_mode as GroupReplyMode, inboundMsg: JSON.parse(snapshot) as Source['inboundMsg'],
    }
    if (!matches(turn, key)) return
    const action = outcome === 'withdrawn' ? 'DELETE FROM pending_turns' :
      `UPDATE pending_turns SET inbound_msg_json = json_set(inbound_msg_json, '$.appsDelivery.early', 'claimed')`
    const write = () => {
      const result = this.db.prepare(`${action}
        WHERE id = ? AND bot_id = ? AND chat_id = ? AND message_id = ? AND reply_mode = ? AND inbound_msg_json = ?`)
        .run(id, turn.botId, turn.chatId, turn.messageId, turn.replyMode, snapshot)
      if (!result.changes) throw Error('Apps回合快照已更新')
    }
    if (outcome === 'withdrawn') this.topics.remove([id], write)
    else write()
  }

  // Hot reload can read the snapshot before the writer becomes available.
  reconcile(turn: LarkPendingTurn): LarkPendingTurn | undefined {
    const decision = this.pending.get(turn.id)
    const msg = turn.inboundMsg
    if (!decision || !msg?.appsDelivery || !matches(turn, decision.key)) return turn
    if (decision.outcome === 'withdrawn') return
    return { ...turn, inboundMsg: { ...msg, appsDelivery: { ...msg.appsDelivery, early: 'claimed' } } }
  }

  withdrawn(id: string) { return this.pending.get(id)?.outcome === 'withdrawn' }

  forget(id: string) {
    if (this.pending.delete(id) && !this.pending.size) this.retry.reset()
  }

  flush() { if (this.pending.size) this.retry.flush() }
  close() { this.retry.close() }
}
