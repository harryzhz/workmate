import { randomBytes } from 'node:crypto'
import { describeLarkApiError, LarkTabReceiptError, type LarkBotTransport, type LarkChatTab } from '@workmate/channel-lark'
import { tabUpdateDigest, type TabActor, type TabCheck, type TabTarget, type TabUpdate, type TopicBoardRepo } from '../storage/topic-board-repo.js'
import { WORKMATE_CHAT_BOARD_PATH } from './topic-board-viewer.js'

const PENDING_CREATE =
  '群标签页创建结果仍待核对，请稍后重试。若确认始终未创建，请管理员使用 workmate group verify-tab 核对。'
export const PENDING_DELETE =
  '群标签页删除结果仍待核对。原标签可见时请重试关闭或解绑，已删除时请管理员使用 workmate group verify-tab 核对。'

function verificationOperation(target: TabTarget): TabCheck['operation'] | undefined {
  if (target.operation === 'confirmed') return 'external-delete'
  if (target.operation === 'confirmed-update') return 'update-external-delete'
  if (target.operation === 'legacy') return target.receiptId?.trim() ? 'legacy-external-delete' : undefined
  if (target.operation === 'delete') return 'delete'
  if (target.operation === 'update' || target.accepted || target.receiptId || target.updateUrl) return undefined
  return 'create'
}

export function missingTabMessage(target: TabTarget): string {
  switch (verificationOperation(target)) {
    case 'delete': return PENDING_DELETE
    case 'create': return PENDING_CREATE
    case 'legacy-external-delete':
      return '旧版群标签页未保存原应用，已保留原目标。若已在飞书手动删除，请管理员运行 workmate group verify-tab 核对旧记录。'
    case 'update-external-delete':
    case 'external-delete':
      return '暂未查到已确认的群标签页，已保留原目标。若已在飞书手动删除，请管理员用原伙伴运行 workmate group verify-tab 核对。'
    default:
      return '群标签页已有成功回执或已核实原标签，暂未查到。请等待原标签可见后重试同步或清理，不能确认未创建。'
  }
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

function boardLink(url: string | undefined, chatId: string): URL | undefined {
  const link = url && URL.parse(url)
  if (!link || !['http:', 'https:'].includes(link.protocol) || link.username || link.password ||
      link.pathname !== WORKMATE_CHAT_BOARD_PATH || link.searchParams.getAll('chat').length !== 1 ||
      link.searchParams.get('chat') !== chatId) return undefined
  return link
}

// A completed write still owns its exact Tab. Only first discovery may choose by origin.
export function readTabTarget(repo: TopicBoardRepo, chatId: string): TabTarget | undefined {
  const target = storedTabTarget(repo, chatId)
  if (!target?.actor || !target.receiptId) return target
  const outstanding = repo.outstandingTabUpdates(chatId)
  // Before the ledger existed, only the in-flight request itself was persisted.
  if (!outstanding.length && (target.operation === 'confirmed-update' || target.operation === 'update') &&
      !target.accepted && target.updateUrl) {
    outstanding.push(tabUpdateDigest(target.actor, target.receiptId, target.updateUrl))
  }
  return outstanding.length ? { ...target, outstanding } : target
}

function storedTabTarget(repo: TopicBoardRepo, chatId: string): TabTarget | undefined {
  const pending = repo.pendingTabOperation(chatId)
  const actor = repo.tabActor(chatId)
  if (pending) {
    if (pending.actor) checkTabActor(actor, pending.actor)
    // A pending write alone does not prove that this ID was ever confirmed.
    if (pending.operation === 'update' && actor && pending.actor && pending.receiptId?.trim() && pending.updateUrl) {
      const saved = repo.getBoard(chatId)
      // Older single-step updates started at the last confirmed address.
      const confirmedUrl = pending.confirmedUrl ?? pending.url
      if (saved?.chatTabId === pending.receiptId && saved.chatTabUrl === confirmedUrl &&
          boardLink(confirmedUrl, chatId) && boardLink(pending.url, chatId) && boardLink(pending.updateUrl, chatId)) {
        return {
          ...pending, operation: 'confirmed-update', actor, receiptId: pending.receiptId,
          confirmedUrl, updateUrl: pending.updateUrl,
        }
      }
    }
    if (actor && !pending.actor) return { ...pending, actor }
    return pending
  }
  const saved = repo.getBoard(chatId)
  const url = saved?.chatTabUrl
  const receiptId = saved?.chatTabId
  if (actor) {
    if (!receiptId || !url || !boardLink(url, chatId)) throw new Error('已确认的群标签页目标不完整，请核对原记录')
    return { operation: 'confirmed', actor, receiptId, url }
  }
  // Historical records do not prove an app identity. Only an exact, valid URL can be upgraded.
  if (url && boardLink(url, chatId)) return { operation: 'legacy', receiptId, url }
  return undefined
}

export function checkTabTarget(repo: TopicBoardRepo, actor: TabActor, target?: TabTarget): void {
  const current = readTabTarget(repo, actor.chatId)
  checkTabActor(current?.actor, actor)
  // Old chains without a recorded base can still recover by an exact live match.
  // A conflicting stored base, however, must never be silently downgraded.
  if (current?.operation === 'update' && repo.tabActor(actor.chatId) &&
      (current.confirmedUrl !== undefined || repo.getBoard(actor.chatId)?.chatTabId !== current.receiptId)) {
    throw new Error('待更新的群标签页与已确认的原目标不符，请核对后重试')
  }
  if (!sameUpdates(current, target) || current?.operation !== target?.operation || current?.url !== target?.url ||
      current?.receiptId !== target?.receiptId || current?.actor?.appId !== target?.actor?.appId ||
      confirmedAddress(current) !== confirmedAddress(target) || updateAddress(current) !== updateAddress(target) ||
      (current && target && verificationOperation(current) !== verificationOperation(target))) {
    throw new Error('群标签页目标已变更，请重新核对后重试')
  }
}

// Only a confirmed target can pass its proof to the next uniquely matched update.
export function confirmedAddress(target?: TabTarget): string | undefined {
  if (target?.operation === 'confirmed') return target.url
  if (target?.operation === 'confirmed-update') return target.confirmedUrl
  return undefined
}

export function updateAddress(target?: TabTarget): string | undefined {
  return target && 'updateUrl' in target ? target.updateUrl : undefined
}

function updateEvidence(target?: TabTarget | TabCheck) {
  if (target?.operation === 'update' || target?.operation === 'confirmed-update' ||
      target?.operation === 'update-external-delete') {
    return { accepted: target.accepted, inlineUpgradeName: target.inlineUpgradeName }
  }
}

function sameUpdates(a?: TabTarget | TabCheck, b?: TabTarget): boolean {
  const left = updateEvidence(a)
  const right = updateEvidence(b)
  return left?.accepted === right?.accepted && left?.inlineUpgradeName === right?.inlineUpgradeName &&
    JSON.stringify(a?.outstanding) === JSON.stringify(b?.outstanding)
}

function outstandingIndex(target: TabTarget | undefined, url: string): number {
  if (!target?.actor || !target.receiptId || !target.outstanding) return -1
  return target.outstanding.indexOf(tabUpdateDigest(target.actor, target.receiptId, url))
}

export function matchesInlineTab(tab: LarkChatTab, name: string): boolean {
  return tab.tabType === 'url' && tab.tabName === name && tab.isBuiltIn === true
}

// A later move can time out before the original upgrade lands at its starting URL.
function unresolvedUpgrade(target: TabTarget | undefined, tab: LarkChatTab): string | undefined {
  if (!target || target.url !== tab.url || target.receiptId !== tab.tabId) return undefined
  const proof = updateEvidence(target)
  if (proof?.accepted && updateAddress(target) === tab.url) return undefined
  return proof?.inlineUpgradeName
}

// Both the preflight read and final readback can prove one transition, never all identical retries.
export function remainingUpdates(target: TabTarget | undefined, tab: LarkChatTab, name: string): readonly string[] {
  const updates = target?.outstanding ?? []
  if (!updates.length || tab.tabType !== 'url' || !tab.url || tab.tabId !== target?.receiptId) return updates
  // A different dispatched URL proves arrival even if the tab was renamed or its opening mode changed.
  if (tab.url === target.url) {
    if (unresolvedUpgrade(target, tab) !== name || !matchesInlineTab(tab, name)) return updates
  } else if (tab.url === updateAddress(target) && updateEvidence(target)?.accepted) return updates
  const index = outstandingIndex(target, tab.url)
  return index < 0 ? updates : updates.filter((_, i) => i !== index)
}

// A later repair may be refused. Keep the address we actually saw, not its proposed replacement.
export function recordTabArrival(
  repo: TopicBoardRepo, target: TabTarget | undefined, tab: LarkChatTab, name: string,
): readonly string[] {
  const outstanding = remainingUpdates(target, tab, name)
  if (!target?.actor || !target.outstanding || outstanding.length === target.outstanding.length || !tab.url) {
    return outstanding
  }
  const requested = updateAddress(target)
  const latest = tab.url === requested
  const proof = updateEvidence(target)
  repo.recordTabArrival({
    operation: 'update', actor: target.actor, receiptId: tab.tabId, confirmedUrl: confirmedAddress(target),
    url: latest ? target.url : tab.url, updateUrl: requested ?? tab.url,
    accepted: !requested || latest || proof?.accepted,
    inlineUpgradeName: latest ? proof?.inlineUpgradeName : undefined,
  }, outstanding)
  return outstanding
}

export function findBoardTab(
  tabs: readonly LarkChatTab[], chatId: string, origin: string, target?: TabTarget,
): LarkChatTab | undefined {
  const currentOrigin = URL.parse(origin)?.origin
  const expectedUrl = (url?: string) => Boolean(url && target &&
    (url === target.url || url === updateAddress(target) || outstandingIndex(target, url) >= 0))
  const candidates = tabs.filter(tab => {
    if (tab.tabType !== 'url') return false
    const link = boardLink(tab.url, chatId)
    return link && (link.origin === currentOrigin || expectedUrl(tab.url) || tab.url === confirmedAddress(target))
  })
  if (candidates.length > 1) throw new Error('群中存在多个看板链接，请核对后重试')
  const tab = candidates[0]
  if (tab && !tab.tabId.trim()) throw new Error('飞书未返回群标签页 ID，请稍后重试')
  if (!target) return tab
  // An ID that now points elsewhere is a conflict, never evidence of absence.
  const originalId = target.receiptId
  const changed = originalId && tabs.some(item => item.tabId === originalId && item !== tab)
  if (changed || (tab && (!expectedUrl(tab.url) || (originalId && tab.tabId !== originalId)))) {
    throw new Error('群标签页与上次写入目标不符，请核对后重试')
  }
  return tab
}

export async function updateRemoteBoardTab(
  repo: TopicBoardRepo, transport: LarkBotTransport, actor: TabActor, original: TabTarget | undefined,
  matched: LarkChatTab, target: { tabName: string; url: string; isBuiltIn: boolean },
): Promise<LarkChatTab | undefined> {
  if (!matched.url) throw new Error('原群标签页地址不完整')
  const changed = matched.isBuiltIn === false || (matched.tabName.trim() !== '' && matched.tabName !== target.tabName)
  const upgrade = target.isBuiltIn && !matchesInlineTab(matched, target.tabName) &&
    ((matched.url === target.url && changed) || unresolvedUpgrade(original, matched) === target.tabName)
  const entry: TabUpdate = {
    operation: 'update', actor, url: matched.url, receiptId: matched.tabId,
    updateUrl: target.url, confirmedUrl: confirmedAddress(original),
    ...(upgrade ? { inlineUpgradeName: target.tabName } : {}),
  }
  const outstanding = recordTabArrival(repo, original, matched, target.tabName)
  const settle = repo.beginTabUpdate(entry, outstanding)
  let receipt: LarkChatTab | undefined
  try {
    receipt = await transport.updateChatTab(actor.chatId, { ...target, tabId: matched.tabId })
  } catch (err) {
    // An explicit permission rejection cannot produce a delayed write.
    if (describeLarkApiError(err).code === '99991672') settle('rejected')
    throw err
  }
  if (receipt?.tabId === matched.tabId && receipt.url === target.url &&
      (matched.url !== target.url || matchesInlineTab(receipt, target.tabName))) settle('accepted')
  return receipt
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
  repo: TopicBoardRepo, actor: TabActor, target: TabTarget, nowMs: number,
  check?: TabCheck, confirm?: TabConfirmation,
) {
  const operation = verificationOperation(target)
  if (!operation) return { ok: false, error: missingTabMessage(target) }
  if (!confirm) {
    const code = randomBytes(6).toString('hex')
    repo.saveTabCheck({
      ...actor, code, operation, url: target.url, receiptId: target.receiptId,
      confirmedUrl: confirmedAddress(target), updateUrl: updateAddress(target),
      ...updateEvidence(target), outstanding: target.outstanding, expiresAtMs: nowMs + 600_000,
    })
    const message = {
      'legacy-external-delete': '旧版记录未保存原飞书应用，无法核实历史应用。请管理员确认本群旧标签已手动删除，10 分钟内用同一伙伴和应用加 --confirm-deleted 及确认码重查。只清除本地记录。',
      'update-external-delete': '更新结果未确认，更新前后的地址均未查到。请确认原标签已在飞书手动删除，10 分钟内用 --confirm-deleted 加确认码重查。',
      'external-delete': '本次未由 WorkMate 发起删除。请确认原标签已在飞书手动删除，10 分钟内用 --confirm-deleted 加确认码重查。',
      delete: '暂未查到原标签。请在飞书确认原标签已删除，10 分钟内用 --confirm-deleted 加确认码重查。',
      create: '暂未查到目标。请核实原请求没有生效，确认后在 10 分钟内用 --confirm-absent 加确认码重查。',
    }
    return { ok: true, operation, confirmationCode: code, message: message[operation] }
  }
  const confirmation = operation === 'create' ? 'create' : 'delete'
  if (!check || !sameUpdates(check, target) || confirm.operation !== confirmation || check.operation !== operation || check.code !== confirm.code ||
      check.expiresAtMs <= nowMs || check.botId !== actor.botId || check.appId !== actor.appId ||
      check.chatId !== actor.chatId || check.confirmedUrl !== confirmedAddress(target) ||
      check.updateUrl !== updateAddress(target) ||
      check.url !== target.url || check.receiptId !== target.receiptId) {
    return { ok: false, error: '核对操作不符、确认码无效或已过期，请重新核对群标签页' }
  }
  repo.clearBoardTab(actor.chatId, { botId: actor.botId, lastError: null, updatedAtMs: nowMs })
  return { ok: true, operation, message: '已解除此次待核对状态。未操作远端标签页，请重试原操作。' }
}
