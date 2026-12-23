import { TAB_MAINTAINER_REQUIRED, type ChatTopicBoardRecord, type TopicBoardRepo } from '../storage/topic-board-repo.js'
import { formatBoardOperationError, type TopicBoardService } from '../topics/topic-board-service.js'
import type { ChatTopicSurfaceState } from '../topics/topic-surface-state.js'

export function tabHandoffConflict(
  repo: TopicBoardRepo, board: ChatTopicBoardRecord | undefined, botId: string, remaining: ChatTopicSurfaceState,
): string | undefined {
  if (!remaining.anyChatTabEnabled || (!board?.chatTabId && !board?.chatTabUrl)) return
  const actor = repo.pendingTabOperation(board.chatId)?.actor ?? repo.tabActor(board.chatId)
  if (actor?.botId === botId) return TAB_MAINTAINER_REQUIRED
}

/** Disabling or deleting a binding only cleans up a recorded Tab with no successor. */
export async function removeUnusedChatTab(
  service: Pick<TopicBoardService, 'removeChatTab'> | undefined,
  board: ChatTopicBoardRecord | undefined,
  remaining: ChatTopicSurfaceState,
  botId: string,
): Promise<string | undefined> {
  if (remaining.anyChatTabEnabled || (!board?.chatTabId && !board?.chatTabUrl)) return
  if (!service?.removeChatTab) return '看板服务不可用，群标签页尚未清理'
  try {
    const result = await service.removeChatTab(board.chatId, botId, 'if-unused')
    if (!result.ok) return result.error || '群标签页尚未清理'
  } catch (err) {
    return `移除群标签页失败：${formatBoardOperationError(err)}`
  }
}
