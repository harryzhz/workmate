import {
  buildFeishuThreadAppLink, NativeTaskError, redactSecretsAndPii,
  type LarkNativeTasks, type NativeSection, type NativeTask, type NativeTaskInput,
} from '@workmate/channel-lark'
import type { NativeAssigneeChange, NativeListRow, NativeTaskRow, NativeTopicRepo, SectionIds } from '../storage/native-topic-repo.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'
import { NativeScopeError, readScope, verifyList } from './native-topic-access.js'
import { ensureTask } from './native-topic-creation.js'

const COLUMNS = { active: '进行中', waiting: '待确认', done: '已完成' } as const

function findColumn(sections: NativeSection[], name: string, savedId?: string | null) {
  const matches = sections.filter((s) => s.name === name)
  if (matches.length > 1) throw new NativeTaskError('清单存在重名分组，请核对后重试')
  const matched = savedId ? sections.find((s) => s.guid === savedId) : matches[0]
  if (savedId && (!matched || (matches.length && matches[0] !== matched))) {
    throw new NativeTaskError('原清单分组已变化，请恢复分组后重试')
  }
  return matched
}

export async function ensureSections(api: LarkNativeTasks, row: NativeListRow, listId: string): Promise<SectionIds> {
  const sections = await api.sections(listId)
  const initial = sections.filter((s) => s.is_default)
  const active = initial[0]
  if (initial.length !== 1 || !active?.guid || (row.active_guid && row.active_guid !== active.guid)) {
    throw new NativeTaskError('无法确认清单默认分组')
  }
  findColumn(sections, COLUMNS.active, active.guid)
  if (active.name !== COLUMNS.active) {
    await verifyList(api, row, listId)
    await api.renameSection(active.guid, COLUMNS.active)
  }
  for (const status of ['waiting', 'done'] as const) {
    const name = COLUMNS[status]
    const existing = findColumn(sections, name, status === 'waiting' ? row.waiting_guid : row.done_guid)
    if (existing?.name === name) continue
    await verifyList(api, row, listId)
    if (!existing) await api.createSection(listId, name)
    else if (existing.guid) await api.renameSection(existing.guid, name)
  }
  const confirmed = await api.sections(listId)
  const ids = {
    active: findColumn(confirmed, COLUMNS.active)?.guid,
    waiting: findColumn(confirmed, COLUMNS.waiting)?.guid,
    done: findColumn(confirmed, COLUMNS.done)?.guid,
  }
  if (ids.active !== active.guid || !ids.waiting || !ids.done || new Set(Object.values(ids)).size !== 3) {
    throw new NativeTaskError('未能确认清单的三个分组，请重试')
  }
  return { active: active.guid, waiting: ids.waiting, done: ids.done }
}

function verifiedOwner(store: LarkBridgeStore, topic: ChatTopicRecord) {
  const owner = store.getBot(topic.ownerBotId)
  if (!owner?.enabled || !store.isBotInChat(owner.id, topic.chatId)) return undefined
  if (!store.hasSyncedChatsForBot(owner.id)) {
    throw new NativeTaskError('责任伙伴的群名单尚未同步，请稍后重试')
  }
  return owner.larkAppId
}

function taskInput(store: LarkBridgeStore, row: NativeTaskRow, topic: ChatTopicRecord, listId: string, sections: SectionIds): NativeTaskInput {
  const title = redactSecretsAndPii(topic.title)
    .replace(/(?:https?:\/\/|file:\/\/|\/(?:Users|home)\/)\S+/gi, '[链接已隐藏]')
    .replace(/(?:ticket|session|launchToken)\s*[=:]\s*\S+|\bsession-[\da-f-]{16,}/gi, '[已隐藏]')
    .replace(/(?:cli|om|ou|on|oc|omt)_[a-zA-Z0-9_-]+/g, '[标识已隐藏]')
  return {
    listId, sectionId: sections[topic.status], token: row.create_token,
    summary: title || '未命名话题',
    completedAt: topic.status === 'done' ? String(topic.closedAtMs ?? topic.updatedAtMs) : '0',
    ownerApp: verifiedOwner(store, topic),
    link: buildFeishuThreadAppLink(topic.chatId, topic.threadId),
  }
}

function pendingAddition(
  change: NativeAssigneeChange | undefined, confirmed: string | null,
  taskId: string, listId: string, list: NativeListRow,
) {
  if (!change) return undefined
  const previous = change.operation === 'remove' ? change.target_app : null
  if (change.task_guid !== taskId || change.list_guid !== listId || change.bot_id !== list.bot_id ||
      change.app_id !== list.app_id || previous !== confirmed) {
    throw new NativeScopeError('负责人变更记录与任务或应用不符，请核对后重试')
  }
  return change.operation === 'add' ? change.target_app : undefined
}

function inspectTask(task: NativeTask, input: NativeTaskInput, confirmed: string | null, pendingAdd?: string) {
  const lists = task.tasklists
  if (task.extra !== input.token || !Array.isArray(lists) || lists.length !== 1 || lists[0]?.tasklist_guid !== input.listId) {
    throw new NativeScopeError('无法核实任务与原清单的对应关系，已停止更新该任务')
  }
  const owners = task.members
  if (!Array.isArray(owners) || owners.length > 1 || owners.some((m) => !m || m.role !== 'assignee' || m.type !== 'app' ||
      !m.id || (m.id !== input.ownerApp && m.id !== confirmed && m.id !== pendingAdd))) {
    throw new NativeScopeError('任务有额外成员，请核对后重试')
  }
  const patches: { summary?: string; completed_at?: string; description?: string } = {}
  if (task.summary !== input.summary) patches.summary = input.summary
  if ((task.completed_at || '0') !== input.completedAt) patches.completed_at = input.completedAt
  // The immutable origin can be missing on a not-yet-materialized thread.
  if (input.link && task.origin?.href?.url !== input.link && task.description !== input.link) {
    patches.description = input.link
  }
  const assigned = owners[0]?.id
  const assignee = assigned && assigned !== input.ownerApp
    ? { operation: 'remove' as const, target_app: assigned }
    : !assigned && input.ownerApp
      ? { operation: 'add' as const, target_app: input.ownerApp }
      : undefined
  const move = lists[0].section_guid !== input.sectionId
  return { patches, assignee, move, assigned: assigned ?? null }
}

async function changeAssignee(
  api: LarkNativeTasks, repo: NativeTopicRepo, row: NativeTaskRow, change: Omit<NativeAssigneeChange, 'change_id'>,
) {
  let changeId: string | undefined
  try {
    await api.setAssignee(change.task_guid, change.target_app, change.operation, () => {
      changeId = repo.beginAssigneeChange(row, change)
    })
  } catch (err) {
    if (changeId && err instanceof NativeTaskError && err.rejected) repo.discardAssigneeChange(row, changeId)
    throw err
  }
}

export async function syncTask(
  api: LarkNativeTasks, store: LarkBridgeStore, row: NativeTaskRow,
  list: NativeListRow, listId: string, sections: SectionIds, retryCode?: string,
) {
  const topic = store.topicRepo.getTopic(row.chat_id, row.topic_anchor)
  if (!topic) return
  const input = taskInput(store, row, topic, listId, sections)
  const verify = () => verifyList(api, list, listId)
  const checkOwner = () => {
    const latest = store.topicRepo.getTopic(row.chat_id, row.topic_anchor)
    if (!latest || verifiedOwner(store, latest) !== input.ownerApp) {
      throw new NativeTaskError('责任伙伴已变化，请重试')
    }
  }
  const repo = store.nativeTopicRepo
  const id = await ensureTask(api, repo, row, input, list, checkOwner, retryCode)
  // Each update requires fresh task details followed by a fresh list check.
  // These calls are not atomic with writes made by other Feishu clients.
  // At most one removal, addition, content patch and move, then a final read.
  const applied = new Set<string>()
  while (true) {
    const current = await readScope(() => api.getTask(id))
    const { confirmed, pending } = repo.assigneeState(row, id)
    const pendingAdd = pendingAddition(pending, confirmed, id, listId, list)
    const diff = inspectTask(current, input, confirmed, pendingAdd)
    await verify()
    checkOwner()

    // Settle only against a verified remote snapshot. A stale read immediately
    // after an acknowledged write must not discard the evidence for the next run.
    if (pending && applied.has(pending.operation) && diff.assigned !== (pendingAdd ?? null)) break
    if (pending || confirmed !== diff.assigned) {
      repo.recordAssignee(row, id, diff.assigned, pending?.change_id)
    }
    const action = diff.assignee?.operation ?? (Object.keys(diff.patches).length ? 'patch' : diff.move ? 'move' : undefined)
    if (!action) return
    if (applied.has(action)) break
    applied.add(action)
    if (diff.assignee) {
      await changeAssignee(api, repo, row, {
        task_guid: id, list_guid: listId, bot_id: list.bot_id, app_id: list.app_id, ...diff.assignee,
      })
    } else if (action === 'patch') {
      await api.patchTask(id, diff.patches)
    } else {
      await api.moveTask(id, listId, input.sectionId)
    }
  }
  throw new NativeTaskError('飞书未确认任务内容、负责人或分组，请重试')
}
