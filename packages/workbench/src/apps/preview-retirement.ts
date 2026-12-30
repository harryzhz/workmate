import type { PreviewCardReceipt } from '@workmate/channel-lark'
import type { BridgeDatabase } from '../storage/database.js'
import { watchCardDeletion } from '../storage/outbound-card-repo.js'
import { recallWrites } from '../storage/recall-writes.js'

// Only the DELETE request can produce a self-recall. The GET before it must
// remain fully cancellable. A restart never inherits this short-lived exception.
export class PreviewRetirements {
  // Every entry owns one of the bounded, deadline-limited receipt watches.
  private readonly deleting = new Map<string, string>()

  constructor(private readonly db: BridgeDatabase) {}

  pending(id: string, key: string) {
    return this.deleting.get(id) === key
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
