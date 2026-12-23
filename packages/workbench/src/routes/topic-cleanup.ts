import type { ChatTopicBoardRecord, TopicBoardRepo } from '../storage/topic-board-repo.js'
import { formatBoardOperationError, type TopicBoardService } from '../topics/topic-board-service.js'
import { pendingTabMessage } from '../topics/topic-tab-reconciliation.js'
import type { ChatTopicSurfaceState } from '../topics/topic-surface-state.js'

/** Disabling or deleting a binding only cleans up a recorded Tab with no successor. */
export async function removeUnusedChatTab(
  service: Pick<TopicBoardService, 'removeChatTab'> | undefined,
  board: ChatTopicBoardRecord | undefined,
  remaining: ChatTopicSurfaceState,
  botId: string,
  unbinding?: TopicBoardRepo,
): Promise<string | undefined> {
  if (!board?.chatTabId && !board?.chatTabUrl) return
  if (remaining.anyChatTabEnabled) {
    // Keep the original binding available for verification even if a successor arrived.
    const pending = unbinding?.pendingTabOperation(board.chatId)
    if (pending?.actor?.botId === botId) return pendingTabMessage(pending)
    return
  }
  if (!service?.removeChatTab) return '看板服务不可用，群标签页尚未清理'
  try {
    const result = await service.removeChatTab(board.chatId, botId, 'if-unused')
    if (!result.ok) return result.error || '群标签页尚未清理'
  } catch (err) {
    return `移除群标签页失败：${formatBoardOperationError(err)}`
  }
}
