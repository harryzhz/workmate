import { randomBytes } from 'node:crypto'
import { describeLarkApiError, LarkTabReceiptError, type LarkBotTransport, type LarkChatTab } from '@workmate/channel-lark'
import type { ChatTopicBoardRecord, PendingTabOperation, TabActor, TopicBoardRepo } from '../storage/topic-board-repo.js'
import { WORKMATE_CHAT_BOARD_PATH } from './topic-board-viewer.js'

const PENDING_CREATE =
  '群标签页创建结果仍待核对，请稍后重试。若确认始终未创建，请管理员使用 workmate group verify-tab 核对。'
export const PENDING_DELETE =
  '群标签页删除结果仍待核对。原标签可见时请重试关闭或解绑，已删除时请管理员使用 workmate group verify-tab 核对。'

function canConfirmAbsent(pending: PendingTabOperation): boolean {
  return pending.operation !== 'delete' && pending.operation !== 'update' &&
    !pending.accepted && !pending.receiptId && !pending.updateUrl
}

export function pendingTabMessage(pending: PendingTabOperation): string {
  if (pending.operation === 'delete') return PENDING_DELETE
  if (canConfirmAbsent(pending)) return PENDING_CREATE
  return '群标签页已有成功回执或已核实原标签，暂未查到。请等待原标签可见后重试同步或清理，不能确认未创建。'
}

export function checkTabActor(expected: TabActor | undefined, current: TabActor): void {
  if (expected && (expected.chatId !== current.chatId || expected.botId !== current.botId || expected.appId !== current.appId)) {
    throw new Error('群标签页的群聊或飞书应用已变更，请使用原群绑定的原应用重试')
  }
}

// Only documented request/permission rejections prove that creation did not run.
// https://open.feishu.cn/document/server-docs/group/chat-tab/create
const CREATE_REJECTIONS = new Set([
  '99991672', '232001', '232006', '232009', '232010', '232011', '232024', '232025',
  '232033', '232034', '232046', '232047', '232048', '232050', '232051', '232055', '232056',
])

export function findBoardTab(
  tabs: readonly LarkChatTab[], chatId: string, origin: string,
  saved?: ChatTopicBoardRecord, pending?: PendingTabOperation,
): LarkChatTab | undefined {
  const target = URL.parse(origin)
  const expectedUrl = (url?: string) => Boolean(url && pending &&
    (url === pending.url || (pending.operation !== 'delete' && url === pending.updateUrl)))
  const candidates = tabs.filter(tab => {
    if (tab.tabType !== 'url' || !tab.url) return false
    const link = URL.parse(tab.url)
    if (!link || !['http:', 'https:'].includes(link.protocol) || link.username || link.password ||
        link.pathname !== WORKMATE_CHAT_BOARD_PATH || link.searchParams.getAll('chat').length !== 1 ||
        link.searchParams.get('chat') !== chatId) return false
    if (link.origin === target?.origin || expectedUrl(tab.url)) return true
    // Older installations could persist the exact URL without a tab ID.
    return tab.url === saved?.chatTabUrl && (!saved.chatTabId || saved.chatTabId === tab.tabId)
  })
  if (candidates.length > 1) throw new Error('群中存在多个看板链接，请核对后重试')
  const tab = candidates[0]
  if (tab && !tab.tabId.trim()) throw new Error('飞书未返回群标签页 ID，请稍后重试')
  if (!pending) return tab
  // An ID that now points elsewhere is a conflict, never evidence of absence.
  const originalId = pending.receiptId
  const changed = originalId && tabs.some(item => item.tabId === originalId && item !== tab)
  if (changed || (tab && (!expectedUrl(tab.url) || (originalId && tab.tabId !== originalId)))) {
    throw new Error('群标签页与上次写入目标不符，请核对后重试')
  }
  return tab
}

export async function createBoardTab(
  repo: TopicBoardRepo, transport: LarkBotTransport, actor: TabActor,
  target: { tabName: string; url: string; isBuiltIn: boolean },
): Promise<LarkChatTab | undefined> {
  const { chatId, botId } = actor
  const previous = repo.getBoard(chatId)
  const entry = { operation: 'create' as const, actor, url: target.url }
  repo.beginTabWrite(chatId, botId, entry)
  let receipt: LarkChatTab | undefined
  try {
    receipt = await transport.createChatTab(chatId, target)
  } catch (err) {
    if (err instanceof LarkTabReceiptError) {
      repo.savePendingTab(chatId, { ...entry, accepted: true })
      throw new Error(err.message + '，请核对后重试同步或清理，不能确认未创建。', { cause: err })
    }
    if (CREATE_REJECTIONS.has(describeLarkApiError(err).code ?? '')) {
      repo.rejectTabCreation(chatId, previous)
      throw err
    }
    throw new Error(PENDING_CREATE, { cause: err })
  }
  repo.savePendingTab(chatId, { ...entry, accepted: true, receiptId: receipt?.tabId })
  return receipt
}

export type TabConfirmation = { operation: 'create' | 'delete'; code: string }

// Only the admin route can reach this step, after a fresh read on both requests.
export function verifyMissingTab(
  repo: TopicBoardRepo, actor: TabActor, pending: PendingTabOperation, nowMs: number, confirm?: TabConfirmation,
) {
  const { chatId, botId, appId } = actor
  const deleting = pending.operation === 'delete'
  if (!deleting && !canConfirmAbsent(pending)) {
    return { ok: false, error: pendingTabMessage(pending) }
  }
  const operation: TabConfirmation['operation'] = deleting ? 'delete' : 'create'
  if (!confirm) {
    const verification = { code: randomBytes(6).toString('hex'), operation, botId, appId, expiresAtMs: nowMs + 600_000 }
    repo.savePendingTab(chatId, { ...pending, verification })
    return {
      ok: true, operation, confirmationCode: verification.code,
      message: deleting
        ? '暂未查到原标签。请在飞书确认原标签已删除，10 分钟内用 --confirm-deleted 加确认码重查。'
        : '暂未查到目标。请核实原请求没有生效，确认后在 10 分钟内用 --confirm-absent 加确认码重查。',
    }
  }
  const check = pending.verification
  if (!check || confirm.operation !== operation || check.operation !== operation || check.code !== confirm.code ||
      check.expiresAtMs <= nowMs || check.botId !== botId || check.appId !== appId) {
    return { ok: false, error: '核对操作不符、确认码无效或已过期，请重新核对群标签页' }
  }
  repo.clearBoardTab(chatId, { botId, lastError: null, updatedAtMs: nowMs })
  return { ok: true, operation, message: '已解除此次待核对状态。未操作远端标签页，请重试原操作。' }
}
