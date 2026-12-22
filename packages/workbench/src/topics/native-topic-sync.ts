import {
  buildFeishuThreadAppLink, NativeTaskError, redactSecretsAndPii,
  type LarkNativeTasks, type NativeSection, type NativeTask, type NativeTaskInput,
} from '@workmate/channel-lark'
import type { NativeListRow, NativeTaskRow, NativeTopicRepo, SectionIds } from '../storage/native-topic-repo.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'

const COLUMNS = { active: '进行中', waiting: '待确认', done: '已完成' } as const

export async function ensureList(api: LarkNativeTasks, row: NativeListRow, repo: NativeTopicRepo) {
  if (row.list_guid) return row.list_guid
  // Tasklist creation has no client_token. Commit the intent before sending.
  // An ambiguous response can only be recovered by matching the owned list.
  if (row.creating || !repo.claimList(row.chat_id)) {
    const found = await api.findList(row.list_name, row.app_id)
    if (!found) throw new NativeTaskError('上次创建清单的结果尚未确认，未重复创建，请稍后重试')
    repo.saveList(row.chat_id, found)
    return found
  }
  let guid: string | undefined
  try {
    guid = await api.createList(row.list_name, row.chat_id)
  } catch (err) {
    if (err instanceof NativeTaskError && err.rejected) repo.saveList(row.chat_id, null)
    throw err
  }
  if (!guid) throw new NativeTaskError('飞书未返回清单标识，请稍后重试')
  repo.saveList(row.chat_id, guid)
  return guid
}

export async function verifyList(api: LarkNativeTasks, row: NativeListRow, listId: string) {
  const list = await api.getList(listId)
  const self = (member: { type?: string; id?: string }) =>
    member.type === 'app' && member.id === row.app_id
  const members = list?.members?.filter((member) => !self(member))
  if (list?.guid !== listId || !list.owner || !self(list.owner) ||
      members?.length !== 1 || members[0]?.type !== 'chat' ||
      members[0].id !== row.chat_id || members[0].role !== 'viewer') {
    throw new NativeTaskError('无法确认原清单归属或本群只读权限，请检查清单成员后重试')
  }
  const url = list.url && URL.parse(list.url)
  if (!url || url.origin !== 'https://applink.feishu.cn' || url.pathname !== '/client/todo/task_list' ||
      url.searchParams.get('guid') !== listId || url.username || url.password) {
    throw new NativeTaskError('未能确认飞书返回的清单链接，请稍后重试')
  }
  return url.origin + url.pathname + '?guid=' + encodeURIComponent(listId)
}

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
  if (active.name !== COLUMNS.active) await api.renameSection(active.guid, COLUMNS.active)
  for (const status of ['waiting', 'done'] as const) {
    const name = COLUMNS[status]
    const existing = findColumn(sections, name, status === 'waiting' ? row.waiting_guid : row.done_guid)
    if (!existing) await api.createSection(listId, name)
    else if (existing.guid && existing.name !== name) await api.renameSection(existing.guid, name)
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

async function ensureTask(api: LarkNativeTasks, repo: NativeTopicRepo, row: NativeTaskRow, input: NativeTaskInput) {
  if (row.task_guid) return row.task_guid
  let guid: string | undefined
  if (row.creating || !repo.claimTask(row)) {
    // Feishu's idempotency window is shorter than an offline restart. Recover
    // lost acknowledgements by the opaque marker, never by title or session ID.
    guid = await api.findTask(input.listId, input.token)
  } else {
    try {
      guid = await api.createTask(input)
    } catch (err) {
      if (err instanceof NativeTaskError && err.rejected) repo.saveTask(row, null)
      throw err
    }
  }
  if (!guid) throw new NativeTaskError('飞书任务创建结果尚未确认，未重复创建，请稍后重试')
  repo.saveTask(row, guid)
  return guid
}

function inspectTask(task: NativeTask, input: NativeTaskInput) {
  const lists = task.tasklists
  if (task.extra !== input.token || lists?.length !== 1 || lists[0]?.tasklist_guid !== input.listId) {
    throw new NativeTaskError('无法核实任务与原清单的对应关系，已停止更新该任务')
  }
  const owners = task.members ?? []
  if (owners.some((m) => m.role !== 'assignee' || m.type !== 'app' || !m.id)) {
    throw new NativeTaskError('任务有额外成员，请核对后重试')
  }
  const patches: { summary?: string; completed_at?: string; description?: string } = {}
  if (task.summary !== input.summary) patches.summary = input.summary
  if ((task.completed_at || '0') !== input.completedAt) patches.completed_at = input.completedAt
  // The immutable origin can be missing on a not-yet-materialized thread.
  if (input.link && task.origin?.href?.url !== input.link && task.description !== input.link) {
    patches.description = input.link
  }
  const apps = owners.map((m) => m.id!)
  const remove = apps.filter((id) => id !== input.ownerApp)
  const add = input.ownerApp && !apps.includes(input.ownerApp) ? input.ownerApp : undefined
  const move = lists[0].section_guid !== input.sectionId
  return { patches, remove, add, move, changed: Boolean(move || remove.length || add || Object.keys(patches).length) }
}

export async function syncTask(
  api: LarkNativeTasks, store: LarkBridgeStore, row: NativeTaskRow, listId: string, sections: SectionIds,
) {
  const topic = store.topicRepo.getTopic(row.chat_id, row.topic_anchor)
  if (!topic) return
  const input = taskInput(store, row, topic, listId, sections)
  const id = await ensureTask(api, store.nativeTopicRepo, row, input)
  const diff = inspectTask(await api.getTask(id), input)
  if (!diff.changed) return
  for (const app of diff.remove) await api.setAssignee(id, app, false)
  if (diff.add) {
    const latest = store.topicRepo.getTopic(row.chat_id, row.topic_anchor)
    if (!latest || verifiedOwner(store, latest) !== diff.add) throw new NativeTaskError('责任伙伴已变化，请重试')
    await api.setAssignee(id, diff.add, true)
  }
  if (Object.keys(diff.patches).length) await api.patchTask(id, diff.patches)
  if (diff.move) await api.moveTask(id, listId, input.sectionId)
  if (inspectTask(await api.getTask(id), input).changed) {
    throw new NativeTaskError('飞书未确认任务内容、负责人或分组，请重试')
  }
}
