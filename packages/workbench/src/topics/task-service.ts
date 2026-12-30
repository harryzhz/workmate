import { buildFeishuThreadAppLink, normalizeTopicTitle } from '@workmate/channel-lark'
import type { PendingToolApprovalView } from '../approval-policy.js'
import type { PendingUserQuestionView } from '../ask-user-model.js'
import type { LarkBridgeManager } from '../bridge-manager.js'
import { buildCrossBotGroupNameIndex, isReadableChatName } from '../storage/chat-target-resolver.js'
import { queryTasks, taskChatIds, waitingTaskCount, type TaskInteraction, type TaskQuery } from '../storage/task-query.js'

type Pending = PendingUserQuestionView | PendingToolApprovalView
type TaskHost = Pick<LarkBridgeManager, 'topics' | 'questions' | 'approvals' | 'store'>

function interactionTitle(item: Pending) {
  if ('toolName' in item) return normalizeTopicTitle(item.toolName) || '工具审批'
  const first = item.questions[0]
  return normalizeTopicTitle(first?.header || first?.question || '') || '交互提问'
}

function pendingItems(host: TaskHost) {
  return [...host.questions.listPending(), ...host.approvals.listPending()]
}

function collectInteractions(host: TaskHost, items: readonly Pending[]) {
  const requests: TaskInteraction[] = []
  const byTask = new Map<string, Pending[]>()
  for (const item of items) {
    const anchor = host.topics.pendingTopicAnchor(item)
    const id = ('questions' in item ? 'question:' : 'approval:') + item.id
    requests.push({
      id, anchor, queued: 'queued' in item && item.queued, chatId: item.chatId, botId: item.botId,
      source: item.chatType === 'group' ? 'group:' + item.chatId : 'p2p',
      updatedAtMs: item.createdAtMs,
      title: interactionTitle(item),
    })
    // The unlinked key also covers topics pruned between card delivery and settlement.
    byTask.set(id, [item])
    if (!anchor) continue
    const key = JSON.stringify([item.chatId, anchor])
    const group = byTask.get(key) ?? []
    group.push(item)
    byTask.set(key, group)
  }
  return { requests, byTask }
}

function taskNames(host: TaskHost, items: readonly Pending[]) {
  const store = host.store
  const groups = buildCrossBotGroupNameIndex(store.listGroups(), store.configRepo.getDiscoveredChats().values())
  const sources = new Map<string, string>()
  const bots = new Map<string, string>()
  const botLabel = (name: string, id: string) => isReadableChatName(name, id) ? name.trim() : '未命名伙伴'
  for (const bot of store.listBots()) bots.set(bot.id, botLabel(bot.name, bot.id))
  for (const item of items) {
    if (!bots.has(item.botId)) bots.set(item.botId, botLabel(item.botName, item.botId))
    if (item.chatType === 'p2p') {
      sources.set('p2p', '私聊')
      continue
    }
    if (!groups.has(item.chatId) && isReadableChatName(item.chatName, item.chatId)) {
      groups.set(item.chatId, item.chatName!.trim())
    }
    sources.set('group:' + item.chatId, groups.get(item.chatId) ?? '未命名群聊')
  }
  for (const chatId of taskChatIds(store.db)) sources.set('group:' + chatId, groups.get(chatId) ?? '未命名群聊')
  return { sources, bots }
}

export function taskBadge(host: TaskHost) {
  return waitingTaskCount(host.store.db, pendingItems(host).map(item => ({
    chatId: item.chatId, queued: 'queued' in item && item.queued, anchor: host.topics.pendingTopicAnchor(item),
  })))
}

export function taskPage(host: TaskHost, query: TaskQuery) {
  const interactions = pendingItems(host)
  const pending = collectInteractions(host, interactions)
  const { sources, bots } = taskNames(host, interactions)
  const { rows, counts, waitingTotal } = queryTasks(host.store.db, query, pending.requests, sources, bots)
  const project = ({ id, title, updatedAtMs, topic, botId, source }: typeof rows[number]) => {
    const botName = bots.get(botId) ?? '已移除的伙伴'
    const chatName = sources.get(source)!
    const items = (pending.byTask.get(id) ?? []).map(item => {
      const { sessionUrl, requesterOpenId, cardMessageId, ...view } = item
      return {
        ...view, chatName, botName: bots.get(item.botId) ?? '已移除的伙伴',
        requesterName: isReadableChatName(item.requesterName, requesterOpenId) ? item.requesterName : undefined,
      }
    })
    return {
      id, title, updatedAtMs, source, botId, botName, chatName,
      status: topic?.status ?? (items.some(item => 'queued' in item && item.queued) ? 'active' : 'waiting'), turnCount: topic?.turnCount ?? 0,
      questions: items.filter(item => 'questions' in item),
      approvals: items.filter(item => 'toolName' in item),
      ...(topic ? { topic: {
        ...topic, chatName, ownerBotName: botName,
        threadUrl: buildFeishuThreadAppLink(topic.chatId, topic.threadId),
      } } : {}),
    }
  }
  const selected = rows.find(row => !row.visible)
  const tasks = rows.filter(row => row.visible).map(project)
  return {
    counts, waitingTotal, tasks,
    ...(selected ? { selectedTask: tasks.find(task => task.id === selected.id) ?? project(selected) } : {}),
    sources: Array.from(sources, ([value, label]) => ({ value, label })),
    bots: Array.from(bots, ([id, name]) => ({ id, name })),
  }
}
