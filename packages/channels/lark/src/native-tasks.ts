import type { Client } from '@larksuiteoapi/node-sdk'
import { describeLarkApiError, isLarkRateLimitError } from './lark-logger.js'

interface Member {
  readonly type?: string
  readonly id?: string
  readonly role?: string
}

export interface NativeTaskList {
  readonly guid?: string
  readonly name?: string
  readonly url?: string
  readonly owner?: Member
  readonly members?: readonly Member[]
}

export interface NativeSection {
  readonly guid?: string
  readonly name?: string
  readonly is_default?: boolean
}

export interface NativeTask {
  readonly guid?: string
  readonly summary?: string
  readonly description?: string
  readonly completed_at?: string
  readonly extra?: string
  readonly members?: readonly Member[]
  readonly tasklists?: readonly { tasklist_guid?: string; section_guid?: string }[]
  readonly origin?: { href?: { url?: string } }
}

interface Page<T> {
  items?: T[]
  has_more?: boolean
  page_token?: string
}

export class NativeTaskError extends Error {
  constructor(message: string, readonly rejected = false) {
    super(message)
  }
}

function requestError(code?: string, error?: unknown): NativeTaskError {
  if (isLarkRateLimitError(error ?? { code })) {
    return new NativeTaskError('飞书任务接口已限流，请稍后重试', true)
  }
  const transport = error as { code?: string; response?: { status?: number } } | undefined
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(transport?.code ?? '')) {
    return new NativeTaskError('无法连接飞书任务接口，请检查网络后重试', true)
  }
  if (code === '99991672') {
    return new NativeTaskError('飞书应用缺少任务权限（99991672），请开通并发布 task:tasklist:write、task:section:write、task:task:write 后重试', true)
  }
  if (code === '1470403' || code === '1470404') {
    return new NativeTaskError('无法访问原清单、分组或任务，请恢复访问权限后重试', true)
  }
  if (code === '1470610' || code === '1470611') {
    return new NativeTaskError('任务成员数量已达飞书限制，请检查成员后重试', true)
  }
  if ([400, 401, 403, 404].includes(transport?.response?.status ?? 0)) {
    return new NativeTaskError('飞书拒绝了任务请求，请核对参数和权限', true)
  }
  const number = code && /^\d{3,9}$/.test(code) ? '（' + code + '）' : ''
  return new NativeTaskError('飞书任务接口未确认操作' + number + '，请用 /tasks native 重新核对', code === '1470400')
}

function assignee(id: string) {
  return { id, type: 'app', role: 'assignee' }
}

export interface NativeTaskInput {
  summary: string
  completedAt: string
  listId: string
  sectionId: string
  ownerApp?: string
  link?: string
  token: string
}

/** Uses only the transport's application identity. Never expose SDK errors or tenant data in replies. */
export class LarkNativeTasks {
  constructor(
    private readonly client: Pick<Client, 'request'>,
    private readonly signal: AbortSignal,
    private readonly check: () => void,
  ) {}

  private async call<T>(
    method: 'GET' | 'POST' | 'PATCH', path: string, data?: unknown, onDispatch?: () => void,
  ): Promise<T> {
    this.signal.throwIfAborted()
    this.check()
    // The caller persists the attempt only once all local checks have passed.
    onDispatch?.()
    let result: { code?: number; data?: T }
    try {
      result = await this.client.request({
        method, url: '/open-apis/task/v2/' + path, timeout: 15_000, signal: this.signal,
        ...(method === 'GET' ? { params: data } : { data }),
      })
    } catch (error) {
      throw requestError(describeLarkApiError(error).code, error)
    }
    if (result?.code !== 0 || !result.data) throw requestError(String(result?.code))
    return result.data
  }

  private async *pages<T>(path: string, params: Record<string, string> = {}) {
    const seen = new Set<string>()
    let token: string | undefined
    for (let i = 0; i < 100; i++) {
      const page: Page<T> = await this.call('GET', path, {
        ...params, page_size: 100, ...(token ? { page_token: token } : {}),
      })
      if (!Array.isArray(page.items) || typeof page.has_more !== 'boolean') throw requestError()
      yield page.items
      if (!page.has_more) return
      token = page.page_token
      if (!token || seen.has(token)) throw requestError()
      seen.add(token)
    }
    throw new NativeTaskError('清单分页超过安全上限，未能核实已有记录')
  }

  async createList(name: string, chatId: string, onDispatch: () => void) {
    const result = await this.call<{ tasklist?: NativeTaskList }>('POST', 'tasklists', {
      name, members: [{ id: chatId, type: 'chat', role: 'viewer' }],
    }, onDispatch)
    return result.tasklist?.guid
  }

  async getList(id: string) {
    const result = await this.call<{ tasklist?: NativeTaskList }>('GET', 'tasklists/' + encodeURIComponent(id))
    return result.tasklist
  }

  async findList(name: string, appId: string) {
    let found: string | undefined
    for await (const page of this.pages<NativeTaskList>('tasklists')) {
      for (const item of page) {
        if (!item.guid || !item.name) throw requestError()
        if (item.name !== name) continue
        if (found || item.owner?.type !== 'app' || item.owner.id !== appId) {
          throw new NativeTaskError('存在同名清单或归属冲突，无法确认原清单')
        }
        found = item.guid
      }
    }
    return found
  }

  async sections(listId: string) {
    const result: NativeSection[] = []
    for await (const page of this.pages<NativeSection>('sections', {
      resource_type: 'tasklist', resource_id: listId,
    })) result.push(...page)
    return result
  }

  async createSection(listId: string, name: string) {
    await this.call('POST', 'sections', { resource_type: 'tasklist', resource_id: listId, name })
  }

  async renameSection(id: string, name: string) {
    await this.call('PATCH', 'sections/' + encodeURIComponent(id), {
      section: { name }, update_fields: ['name'],
    })
  }

  async createTask(input: NativeTaskInput, clientToken: string, onDispatch: (body: string) => void) {
    const data = {
      summary: input.summary,
      completed_at: input.completedAt,
      tasklists: [{ tasklist_guid: input.listId, section_guid: input.sectionId }],
      ...(input.ownerApp ? { members: [assignee(input.ownerApp)] } : {}),
      ...(input.link ? { origin: {
        platform_i18n_name: { zh_cn: 'WorkMate', en_us: 'WorkMate' },
        href: { title: '返回原话题', url: input.link },
      } } : {}),
      client_token: clientToken,
      extra: input.token,
    }
    const result = await this.call<{ task?: NativeTask }>('POST', 'tasks', data, () => onDispatch(JSON.stringify(data)))
    return result.task?.guid
  }

  async getTask(id: string) {
    const result = await this.call<{ task?: NativeTask }>('GET', 'tasks/' + encodeURIComponent(id))
    if (result.task?.guid !== id) throw requestError()
    return result.task
  }

  async findTask(listId: string, token: string) {
    let found: string | undefined
    for await (const page of this.pages<NativeTask>('tasklists/' + encodeURIComponent(listId) + '/tasks')) {
      for (const item of page) {
        if (!item.guid) throw requestError()
        const detail = await this.getTask(item.guid)
        if (detail.extra !== token) continue
        if (detail.tasklists?.length !== 1 || detail.tasklists[0]?.tasklist_guid !== listId) {
          throw new NativeTaskError('任务归属已变化，无法确认原任务')
        }
        if (found) throw new NativeTaskError('同一话题存在多个任务，无法确认原任务')
        found = item.guid
      }
    }
    return found
  }

  async patchTask(id: string, task: { summary?: string; completed_at?: string; description?: string }) {
    await this.call('PATCH', 'tasks/' + encodeURIComponent(id), { task, update_fields: Object.keys(task) })
  }

  async moveTask(id: string, listId: string, sectionId: string) {
    await this.call('POST', 'tasks/' + encodeURIComponent(id) + '/add_tasklist', {
      tasklist_guid: listId, section_guid: sectionId,
    })
  }

  async setAssignee(id: string, appId: string, operation: 'add' | 'remove', onDispatch: () => void) {
    await this.call('POST', 'tasks/' + encodeURIComponent(id) + '/' + operation + '_members', {
      members: [assignee(appId)],
    }, onDispatch)
  }
}
