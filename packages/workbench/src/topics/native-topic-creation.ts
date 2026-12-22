import { createHash, randomUUID } from 'node:crypto'
import { NativeTaskError, type LarkNativeTasks, type NativeTaskInput } from '@workmate/channel-lark'
import { readScope, verifyList } from './native-topic-access.js'
import type { NativeListRow, NativeTaskRow, NativeTopicRepo } from '../storage/native-topic-repo.js'

// Leave room for the SDK request timeout inside Feishu's five-minute window.
const REPLAY_WINDOW_MS = 4 * 60_000

function confirmMissing(label: string, code: string): never {
  throw new NativeTaskError(
    '未查到' + label + '。请管理员在飞书核对，包括已改名的记录。仅在确认未创建后发送 /tasks native retry ' +
    code + '。若原记录已存在，请恢复原名和访问权限后发送 /tasks native。',
  )
}

export async function ensureList(
  api: LarkNativeTasks, row: NativeListRow, repo: NativeTopicRepo, retryCode?: string,
) {
  if (row.list_guid) return row.list_guid
  if (row.creating) {
    const found = await api.findList(row.list_name, row.app_id)
    if (found) {
      await verifyList(api, row, found)
      repo.saveList(row.chat_id, found)
      return found
    }
    // Tasklists have no idempotency key. An empty scan cannot authorize a new write.
    if (!retryCode || retryCode !== row.retry_code) {
      confirmMissing('清单「' + row.list_name + '」', repo.confirmListMissing(row.chat_id))
    }
  }
  let guid: string | undefined
  try {
    guid = await api.createList(row.list_name, row.chat_id, () => repo.claimList(row, retryCode))
  } catch (err) {
    if (err instanceof NativeTaskError && err.rejected) repo.saveList(row.chat_id, null)
    throw err
  }
  if (!guid) throw new NativeTaskError('未收到清单标识，请发送 /tasks native 核对创建结果')
  repo.saveList(row.chat_id, guid)
  return guid
}

function requireConfirmation(repo: NativeTopicRepo, task: NativeTaskRow): never {
  const label = task.attempt_summary ? '任务「' + task.attempt_summary + '」' : '旧版任务'
  confirmMissing(label, repo.confirmTaskMissing(task))
}

export async function ensureTask(
  api: LarkNativeTasks, repo: NativeTopicRepo, row: NativeTaskRow, input: NativeTaskInput,
  list: NativeListRow, checkOwner: () => void, retryCode?: string,
) {
  if (row.task_guid) return row.task_guid
  if (row.creating) {
    const found = await readScope(() => api.findTask(input.listId, row.create_token))
    if (found) {
      repo.saveTask(row, found)
      return found
    }
  }

  const replay = Boolean(row.creating && !retryCode)
  const token = replay ? row.attempt_token : randomUUID()
  if (!token) requireConfirmation(repo, row)
  await verifyList(api, list, input.listId)
  let guid: string | undefined
  try {
    guid = await api.createTask(input, token, (body) => {
      checkOwner()
      const hash = createHash('sha256').update(JSON.stringify([list.bot_id, list.app_id, body])).digest('hex')
      if (replay) {
        const age = Date.now() - (row.attempted_at_ms ?? 0)
        if (row.retry_code || row.attempt_hash !== hash || age < 0 || age >= REPLAY_WINDOW_MS) {
          requireConfirmation(repo, row)
        }
        // A replay must never extend the original deadline or change parameters.
        return
      }
      repo.claimTask(row, { token, hash, summary: input.summary, ownerApp: input.ownerApp, retryCode })
    })
  } catch (err) {
    // A rejected replay says nothing about the earlier, ambiguous request.
    if (!replay && err instanceof NativeTaskError && err.rejected) repo.saveTask(row, null)
    throw err
  }
  if (!guid) throw new NativeTaskError('未收到任务标识，请发送 /tasks native 核对创建结果')
  repo.saveTask(row, guid)
  return guid
}
