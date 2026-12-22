import type { Client } from '@larksuiteoapi/node-sdk'
import { describeLarkApiError } from './lark-logger.js'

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

function requestError(code?: string): NativeTaskError {
  if (code === '99991672') {
    return new NativeTaskError('飞书应用缺少任务权限（99991672），请开通并发布 task:tasklist:write、task:section:write、task:task:write 后重试', true)
  }
  if (code === '1470403' || code === '1470404') {
    return new NativeTaskError('无法访问原清单、分组或任务，请恢复访问权限后重试', true)
  }
  const number = code && /^\d{3,9}$/.test(code) ? '（' + code + '）' : ''
  return new NativeTaskError('飞书任务接口未确认操作' + number + '，请稍后重试', code === '1470400')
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

  private async call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, data?: unknown): Promise<T> {
    this.signal.throwIfAborted()
    this.check()
    let result: { code?: number; data?: T }
    try {
      result = await this.client.request({
        method, url: '/open-apis/task/v2/' + path, timeout: 15_000, signal: this.signal,
        ...(method === 'GET' ? { params: data } : { data }),
      })
    } catch (error) {
      throw requestError(describeLarkApiError(error).code)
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

  async createList(name: string, chatId: string) {
    const result = await this.call<{ tasklist?: NativeTaskList }>('POST', 'tasklists', {
      name, members: [{ id: chatId, type: 'chat', role: 'viewer' }],
    })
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
        if (item.name !== name || item.owner?.type !== 'app' || item.owner.id !== appId) continue
        if (found || !item.guid) throw new NativeTaskError('存在同名清单，无法确认原清单')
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

  async createTask(input: NativeTaskInput) {
    const result = await this.call<{ task?: NativeTask }>('POST', 'tasks', {
      summary: input.summary,
      completed_at: input.completedAt,
      tasklists: [{ tasklist_guid: input.listId, section_guid: input.sectionId }],
      ...(input.ownerApp ? { members: [assignee(input.ownerApp)] } : {}),
      ...(input.link ? { origin: {
        platform_i18n_name: { zh_cn: 'WorkMate', en_us: 'WorkMate' },
        href: { title: '返回原话题', url: input.link },
      } } : {}),
      client_token: input.token,
      extra: input.token,
    })
    return result.task?.guid
  }

  async getTask(id: string) {
    const result = await this.call<{ task?: NativeTask }>('GET', 'tasks/' + encodeURIComponent(id))
    if (result.task?.guid !== id) throw requestError()
    return result.task
  }

  async findTask(listId: string, token: string) {
    for await (const page of this.pages<NativeTask>('tasklists/' + encodeURIComponent(listId) + '/tasks')) {
      for (const item of page) {
        if (!item.guid) throw requestError()
        if ((await this.getTask(item.guid)).extra === token) return item.guid
      }
    }
    return undefined
  }

  async patchTask(id: string, task: { summary?: string; completed_at?: string; description?: string }) {
    await this.call('PATCH', 'tasks/' + encodeURIComponent(id), { task, update_fields: Object.keys(task) })
  }

  async moveTask(id: string, listId: string, sectionId: string) {
    await this.call('POST', 'tasks/' + encodeURIComponent(id) + '/add_tasklist', {
      tasklist_guid: listId, section_guid: sectionId,
    })
  }

  async setAssignee(id: string, appId: string, add: boolean) {
    await this.call('POST', 'tasks/' + encodeURIComponent(id) + (add ? '/add_members' : '/remove_members'), {
      members: [assignee(appId)],
    })
  }
}
