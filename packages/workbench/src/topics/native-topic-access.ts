import { NativeTaskError, type LarkNativeTasks } from '@workmate/channel-lark'
import type { NativeListRow } from '../storage/native-topic-repo.js'

// A failed or inconclusive scope check must stop the whole batch, including
// background continuation. Only a fresh explicit sync may clear the block.
export class NativeScopeError extends NativeTaskError {}

// The local connection guard can stop a read before the SDK sends it.
export class NativeSyncInterrupted extends NativeTaskError {}

export async function readScope<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (err) {
    if (err instanceof NativeSyncInterrupted) throw err
    const detail = err instanceof NativeTaskError ? err.message : '无法确认飞书共享范围'
    throw new NativeScopeError(detail)
  }
}

export async function verifyList(api: LarkNativeTasks, row: NativeListRow, listId: string) {
  const list = await readScope(() => api.getList(listId))
  const self = (member: { type?: string; id?: string }) =>
    member.type === 'app' && member.id === row.app_id
  if (!Array.isArray(list?.members) || list.members.some((member) => !member)) {
    throw new NativeScopeError('清单成员信息不完整，请核对本群只读权限')
  }
  const members = list.members.filter((member) => !self(member))
  if (list?.guid !== listId || !list.owner || !self(list.owner) ||
      members.length !== 1 || members[0]?.type !== 'chat' ||
      members[0].id !== row.chat_id || members[0].role !== 'viewer') {
    throw new NativeScopeError('无法确认原清单归属或本群只读权限，请检查清单成员后重试')
  }
  const url = list.url && URL.parse(list.url)
  if (!url || url.origin !== 'https://applink.feishu.cn' || url.pathname !== '/client/todo/task_list' ||
      url.searchParams.get('guid') !== listId || url.username || url.password) {
    throw new NativeScopeError('未能确认飞书返回的清单链接，请稍后重试')
  }
  return url.origin + url.pathname + '?guid=' + encodeURIComponent(listId)
}
