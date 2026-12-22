import { randomBytes } from 'node:crypto'
import { describeLarkApiError, type LarkBotTransport, type LarkChatTab } from '@workmate/channel-lark'
import type { ChatTopicBoardRecord, PendingTabCreation, TopicBoardRepo } from '../storage/topic-board-repo.js'
import { WORKMATE_CHAT_BOARD_PATH } from './topic-board-viewer.js'

const PENDING_TAB_MESSAGE =
  '群标签页创建结果仍待核对，请稍后重试。若确认始终未创建，请管理员使用 workmate group verify-tab 核对。'

function hasCreationEvidence(pending: PendingTabCreation): boolean {
  return Boolean(pending.accepted || pending.receiptId || pending.updateUrl)
}

export function pendingTabMessage(pending: PendingTabCreation): string {
  return hasCreationEvidence(pending)
    ? '群标签页已有成功回执或已核实原标签，暂未查到。请等待原标签可见后重试同步或清理，不能确认未创建。'
    : PENDING_TAB_MESSAGE
}

// Only documented request/permission rejections prove that creation did not run.
// https://open.feishu.cn/document/server-docs/group/chat-tab/create
const CREATE_REJECTIONS = new Set([
  '99991672', '232001', '232006', '232009', '232010', '232011', '232024', '232025',
  '232033', '232034', '232046', '232047', '232048', '232050', '232051', '232055', '232056',
])

export function findBoardTab(
  tabs: readonly LarkChatTab[], chatId: string, origin: string,
  saved?: ChatTopicBoardRecord, pending?: PendingTabCreation,
): LarkChatTab | undefined {
  const target = URL.parse(origin)
  const candidates = tabs.filter(tab => {
    if (tab.tabType !== 'url' || !tab.url) return false
    const link = URL.parse(tab.url)
    if (!link || !['http:', 'https:'].includes(link.protocol) || link.username || link.password ||
        link.pathname !== WORKMATE_CHAT_BOARD_PATH || link.searchParams.getAll('chat').length !== 1 ||
        link.searchParams.get('chat') !== chatId) return false
    if (link.origin === target?.origin || tab.url === pending?.url || tab.url === pending?.updateUrl) return true
    // Older installations could persist the exact URL without a tab ID.
    return tab.url === saved?.chatTabUrl && (!saved.chatTabId || saved.chatTabId === tab.tabId)
  })
  if (candidates.length > 1) throw new Error('群中存在多个看板链接，请核对后重试')
  const tab = candidates[0]
  if (tab && !tab.tabId.trim()) throw new Error('飞书未返回群标签页 ID，请稍后重试')
  if (pending && tab) {
    const expectedUrl = tab.url === pending.url || tab.url === pending.updateUrl
    if (!expectedUrl || (pending.receiptId && tab.tabId !== pending.receiptId)) {
      throw new Error('群标签页与上次写入目标不符，请核对后重试')
    }
  }
  return tab
}

export async function createBoardTab(
  repo: TopicBoardRepo, transport: LarkBotTransport, chatId: string, botId: string,
  target: { tabName: string; url: string; isBuiltIn: boolean },
): Promise<LarkChatTab | undefined> {
  const previous = repo.getBoard(chatId)
  repo.beginTabWrite(chatId, botId, { url: target.url })
  let receipt: LarkChatTab | undefined
  try {
    receipt = await transport.createChatTab(chatId, target)
  } catch (err) {
    if (CREATE_REJECTIONS.has(describeLarkApiError(err).code ?? '')) {
      repo.rejectTabCreation(chatId, previous)
      throw err
    }
    throw new Error(PENDING_TAB_MESSAGE, { cause: err })
  }
  repo.savePendingTab(chatId, { url: target.url, accepted: true, receiptId: receipt?.tabId })
  return receipt
}

// Issue a short-lived confirmation only to the admin endpoint after an empty read.
// An explicit confirmation repeats the same read and never issues a remote write.
export function verifyMissingTab(
  repo: TopicBoardRepo, chatId: string, botId: string, appId: string,
  pending: PendingTabCreation, nowMs: number, code?: string,
) {
  if (hasCreationEvidence(pending)) return { ok: false, error: pendingTabMessage(pending) }
  if (code === undefined) {
    const verification = { code: randomBytes(6).toString('hex'), botId, appId, expiresAtMs: nowMs + 600_000 }
    repo.savePendingTab(chatId, { ...pending, verification })
    return {
      ok: true, confirmationCode: verification.code,
      message: '暂未查到目标。请核实原请求没有生效，确认后在 10 分钟内用 --confirm-absent 加确认码重查。未确认前不会重建或清除目标。',
    }
  }
  const check = pending.verification
  if (!check || check.code !== code || check.expiresAtMs <= nowMs || check.botId !== botId || check.appId !== appId) {
    return { ok: false, error: '确认码无效或已过期，请重新核对群标签页' }
  }
  repo.clearBoardTab(chatId, { botId, lastError: null, updatedAtMs: nowMs })
  return { ok: true, message: '已解除此次待核对状态。未操作远端标签页，请重试原操作。' }
}
