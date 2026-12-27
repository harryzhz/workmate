import type { InboundLarkMessage, PreviewCardReceipt } from '@workmate/channel-lark'
import type { BridgeDatabase } from '../storage/database.js'
import { recallWrites } from '../storage/recall-writes.js'

type Source = Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType' | 'larkAppId' | 'messageId'>

export function samePreviewReceipt(current: PreviewCardReceipt | 'claimed' | undefined, card: PreviewCardReceipt) {
  return !!current && current !== 'claimed' && current.messageId === card.messageId &&
    current.previewHash === card.previewHash && current.chatId === card.chatId && current.larkAppId === card.larkAppId
}

// Only the DELETE request can produce a self-recall. The GET before it must
// remain fully cancellable. A restart never inherits this short-lived exception.
export class PreviewRetirements {
  // Every entry owns one of the bounded, deadline-limited receipt watches.
  private readonly deleting = new Map<string, PreviewCardReceipt>()

  constructor(private readonly db: BridgeDatabase) {}

  private key(id: string, msg: Source) {
    return JSON.stringify([id, msg.botId, msg.chatType, msg.chatId, msg.larkAppId, msg.messageId])
  }

  pending(id: string, msg: Source, card: PreviewCardReceipt) {
    return samePreviewReceipt(this.deleting.get(this.key(id, msg)), card)
  }

  begin(id: string, msg: Source, card: PreviewCardReceipt, signal: AbortSignal, recalled: () => boolean) {
    const key = this.key(id, msg)
    if (this.deleting.has(key)) throw Error('预览卡正在清理')
    // The database can be closed in the same tick as shutdown. Do not
    // depend on a rejected SDK promise getting another microtask first.
    const cancel = () => {
      if (recalled()) this.settle(id, msg, card, 'withdrawn')
    }
    this.deleting.set(key, card)
    signal.addEventListener('abort', cancel, { once: true })
    return () => {
      signal.removeEventListener('abort', cancel)
      this.deleting.delete(key)
    }
  }

  // Shutdown can snapshot the turn before DELETE settles. Only touch that
  // exact receipt in an existing row. Never recreate or replace a claimed turn.
  settle(id: string, msg: Source, card: PreviewCardReceipt, outcome: 'removed' | 'withdrawn') {
    if (!this.db.isOpen || !id) return
    const scope = [id, msg.botId, msg.chatId, msg.messageId, msg.larkAppId, msg.chatType, card.messageId, card.previewHash]
    const where = `id = ? AND bot_id = ? AND chat_id = ? AND message_id = ?
      AND json_valid(inbound_msg_json) AND json_extract(inbound_msg_json, '$.larkAppId') = ?
      AND json_extract(inbound_msg_json, '$.chatType') = ?
      AND json_extract(inbound_msg_json, '$.pageDelivery.early.messageId') = ?
      AND json_extract(inbound_msg_json, '$.pageDelivery.early.previewHash') = ?`
    if (!this.db.prepare(`SELECT 1 FROM pending_turns WHERE ${where}`).get(...scope)) return
    if (outcome === 'withdrawn') {
      recallWrites(this.db).pending_turns.apply([id])
      return
    }
    this.db.prepare(`UPDATE pending_turns
      SET inbound_msg_json = json_set(inbound_msg_json, '$.pageDelivery.early', 'claimed')
      WHERE ${where}`).run(...scope)
  }
}
