import type { PreviewCardReceipt } from '@workmate/channel-lark'
import type { BridgeDatabase } from '../storage/database.js'
import { watchCardDeletion } from '../storage/outbound-card-repo.js'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import { recallWrites } from '../storage/recall-writes.js'
import type { CardDelivery } from './preview-card.js'

type PreviewSource = Pick<CardDelivery, 'msg' | 'replyMode'> & { turnId?: string }

// Only the DELETE request can produce a self-recall. The GET before it must
// remain fully cancellable. A restart never inherits this short-lived exception.
export class PreviewRetirements {
  // Every entry owns one of the bounded, deadline-limited receipt watches.
  private readonly deleting = new Map<string, string>()

  constructor(private readonly db: BridgeDatabase) {}

  pending(id: string, key: string) {
    return this.deleting.get(id) === key
  }

  // A background job outlives its turn. Keep its exact receipt until the final
  // send settles, so an administrator can still cancel after a late owner echo.
  track(input: PreviewSource, card: PreviewCardReceipt) {
    const { turnId } = input
    const key = previewReceiptKey(input.msg, input.replyMode, card)
    const current = () => input.turnId === turnId && previewReceiptKey(input.msg, input.replyMode, card) === key
    let removed = false
    return {
      messageId: card.messageId, current,
      matches: (id: string | undefined, version: string) => !!turnId && id === turnId && version === key && current(),
      selfDelete: () => !!turnId && (removed || this.pending(turnId, key)) && current(),
      confirm: () => {
        if (!turnId || !this.pending(turnId, key) || !current()) return false
        removed = true
        return true
      },
    }
  }

  begin(id: string, key: string, card: PreviewCardReceipt, signal: AbortSignal, recalled: () => boolean) {
    if (this.deleting.has(id)) throw Error('预览卡正在清理')
    // The database can be closed in the same tick as shutdown. Do not
    // depend on a rejected SDK promise getting another microtask first.
    const cancel = () => {
      if (recalled()) this.settle(id, key, 'withdrawn')
    }
    const releaseCard = watchCardDeletion(this.db, card)
    this.deleting.set(id, key)
    signal.addEventListener('abort', cancel, { once: true })
    return () => {
      signal.removeEventListener('abort', cancel)
      this.deleting.delete(id)
      releaseCard()
    }
  }

  settle(id: string, key: string, outcome: 'removed' | 'withdrawn') {
    recallWrites(this.db).previews.settle(id, key, outcome)
  }
}

export type JobPreview = ReturnType<PreviewRetirements['track']>
