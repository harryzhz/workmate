import {
  isGroupEnabled, NativeTaskError, type LarkBotTransport, type LarkNativeTasks,
} from '@workmate/channel-lark'
import type { NativeListRow, NativeRetry, SectionIds } from '../storage/native-topic-repo.js'
import type { LarkBridgeStore } from '../store.js'
import { NativeScopeError, NativeSyncInterrupted, verifyList } from './native-topic-access.js'
import { ensureList } from './native-topic-creation.js'
import { ensureSections, syncTask } from './native-topic-sync.js'
import type { TopicService } from './topic-service.js'

const BATCH_SIZE = 10
const RETRY = '飞书应用、连接或群成员状态已变化，请恢复原应用和权限后重试'

interface NativeHost {
  store: LarkBridgeStore
  topics: TopicService
  getTransport(botId: string): LarkBotTransport | undefined
  isDraining?(): boolean
  warn(message: string): void
}

interface Run {
  controller: AbortController
  explicit: boolean
  retry?: NativeRetry
  result: Promise<string>
}

function readable(error: unknown): string {
  return error instanceof NativeTaskError ? error.message : '本地保存或同步失败，请稍后重试'
}

function sectionsOf(row: NativeListRow): SectionIds {
  if (!row.active_guid || !row.waiting_guid || !row.done_guid) {
    throw new NativeTaskError('清单尚未初始化，请使用 /tasks native 重试')
  }
  return { active: row.active_guid, waiting: row.waiting_guid, done: row.done_guid }
}

export class NativeTopicService {
  private readonly runs = new Map<string, Run>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(private readonly host: NativeHost) {
    this.unsubscribe = host.topics.onTopicChanged(({ chatId, topicAnchor, kind }) => {
      if (kind === 'summary_updated') return
      if (host.store.nativeTopicRepo.enqueue(chatId, topicAnchor)) this.schedule(chatId)
    })
  }

  dispose() {
    this.disposed = true
    this.unsubscribe()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const run of this.runs.values()) run.controller.abort()
    this.runs.clear()
  }

  // Discovery after restart may resume previously enabled groups only.
  resume(botId: string, chatIds: readonly string[]) {
    if (this.disposed) return
    try {
      const repo = this.host.store.nativeTopicRepo
      const joined = new Set(chatIds)
      for (const chatId of repo.chatsToResume(botId)) {
        if (!joined.has(chatId)) continue
        repo.retryFailed(chatId, botId)
        this.schedule(chatId)
      }
    } catch (err) {
      this.host.warn(readable(err))
    }
  }

  async command(chatId: string, botId: string, off: boolean, retry?: NativeRetry): Promise<string> {
    if (this.disposed) return '同步服务已停止，请稍后重试'
    try {
      const repo = this.host.store.nativeTopicRepo
      if (off) {
        repo.disable(chatId)
        this.cancelTimer(chatId)
        this.runs.get(chatId)?.controller.abort()
        return '已停止本群原生任务同步，飞书清单和已有任务已保留。'
      }
      const bot = this.host.store.getBot(botId)
      if (!bot?.enabled || !this.eligible(chatId, botId)) throw new NativeTaskError(RETRY)
      if (retry?.kind === 'not-applied' && repo.get(chatId)?.bot_id !== botId) {
        return '请使用原清单的数字伙伴核对负责人变更。'
      }
      const current = this.runs.get(chatId)
      if (current?.controller.signal.aborted) return '正在停止原同步，请稍后重试'
      if (current?.explicit) {
        if (retry && (current.retry?.kind !== retry.kind || current.retry.code !== retry.code)) {
          return '正在同步，请完成后再核对重试。'
        }
        return await current.result
      }
      if (current) {
        await current.result
        if (current.controller.signal.aborted || !repo.get(chatId)?.enabled) return '本次同步已停止。'
        return await this.command(chatId, botId, false, retry)
      }
      if (retry) {
        const row = repo.get(chatId)
        const match = row?.list_guid
          ? row.enabled && !row.blocked && repo.taskForRetry(chatId, retry)
          : retry.kind === 'create' && row?.creating && row.retry_code === retry.code
        if (!row || !match) return '确认码无效或已过期，请发送 /tasks native 重新核对。'
        return await this.start(row, true, retry)
      }
      return await this.start(repo.reserve(chatId, botId, bot.larkAppId), true)
    } catch (err) {
      return '未能完成原生清单操作。' + readable(err)
    }
  }

  private eligible(chatId: string, botId: string) {
    const { store } = this.host
    const bot = store.getBot(botId)
    return bot?.enabled && isGroupEnabled(bot, store.getEffectiveGroup(botId, chatId)) &&
      store.hasSyncedChatsForBot(botId) && store.isBotInChat(botId, chatId)
  }

  private cancelTimer(chatId: string) {
    clearTimeout(this.timers.get(chatId))
    this.timers.delete(chatId)
  }

  private schedule(chatId: string) {
    if (this.disposed || this.timers.has(chatId) || this.runs.has(chatId)) return
    const timer = setTimeout(() => {
      this.timers.delete(chatId)
      try {
        const row = this.host.store.nativeTopicRepo.get(chatId)
        if (!row?.enabled || row.blocked || this.disposed) return
        void this.start(row, false).catch((err) => this.host.warn(readable(err)))
      } catch (err) {
        this.host.warn(readable(err))
      }
    }, 500)
    timer.unref?.()
    this.timers.set(chatId, timer)
  }

  private start(row: NativeListRow, explicit: boolean, retry?: NativeRetry): Promise<string> {
    const chatId = row.chat_id
    this.cancelTimer(chatId)
    const controller = new AbortController()
    const { signal } = controller
    const repo = this.host.store.nativeTopicRepo
    let continueBatch = false
    const result = Promise.resolve().then(async () => {
      const message = await this.sync(row, signal, explicit, retry)
      continueBatch = true
      return message
    }).catch((err) => {
      if (signal.aborted) return '本次同步已停止。'
      const detail = readable(err)
      repo.setError(chatId, detail, err instanceof NativeScopeError)
      this.host.warn(detail)
      return '原生清单同步未完成。' + detail
    }).finally(() => {
      this.runs.delete(chatId)
      if (!signal.aborted && continueBatch && repo.pending(chatId, 1).length) this.schedule(chatId)
    })
    this.runs.set(chatId, { controller, explicit, result, retry })
    return result
  }

  private async sync(row: NativeListRow, signal: AbortSignal, explicit: boolean, retry?: NativeRetry): Promise<string> {
    const { store } = this.host
    const { chat_id: chatId, bot_id: botId, app_id: appId } = row
    const repo = store.nativeTopicRepo
    const transport = this.host.getTransport(botId)
    if (!transport) throw new NativeTaskError(RETRY)
    const bound = Boolean(store.getGroup(botId, chatId))
    let requireEnabled = Boolean(row.enabled) || !explicit
    const check = () => {
      signal.throwIfAborted()
      if (this.disposed || this.host.isDraining?.() || this.host.getTransport(botId) !== transport ||
          (bound && !store.getGroup(botId, chatId)) ||
          transport.state.botId !== botId || transport.state.larkAppId !== appId ||
          store.getBot(botId)?.larkAppId !== appId || !this.eligible(chatId, botId) ||
          (requireEnabled && !repo.get(chatId)?.enabled)) throw new NativeSyncInterrupted(RETRY)
    }
    check()
    const api = transport.nativeTasks(signal, check)
    const taskRetry = row.list_guid ? retry : undefined
    const listId = await ensureList(api, row, repo, retry?.kind === 'create' ? retry.code : undefined)
    await verifyList(api, row, listId)
    const initialize = explicit && !taskRetry
    const sections = initialize ? await ensureSections(api, row, listId) : sectionsOf(row)
    check()
    if (initialize) {
      repo.enable(chatId, sections)
      requireEnabled = true
    }
    const failure = await this.processBatch(api, row, listId, sections, check, taskRetry)
    const url = await verifyList(api, row, listId)
    check()
    const count = repo.outstanding(chatId)
    const status = failure ? '本次同步未完成。' + failure
      : count ? '已开启本群原生清单，仍有 ' + count + ' 项待同步。' : '本群原生任务清单已同步。'
    return [status, url, '首次挂载请在群顶点击 + → 添加标签页 → 粘贴清单链接，在桌面端切换看板。'].join('\n')
  }

  private async processBatch(
    api: LarkNativeTasks, list: NativeListRow, listId: string, sections: SectionIds,
    check: () => void, retry?: NativeRetry,
  ): Promise<string | undefined> {
    const repo = this.host.store.nativeTopicRepo
    const chatId = list.chat_id
    const targeted = retry && repo.taskForRetry(chatId, retry)
    if (retry && !targeted) throw new NativeTaskError('确认码无效，请重新核对')
    const failures: string[] = []
    for (const task of targeted ? [targeted] : repo.pending(chatId, BATCH_SIZE)) {
      check()
      try {
        await syncTask(api, this.host.store, task, list, listId, sections, check, retry)
      } catch (err) {
        // A concurrent disconnect must not mask an observed sharing failure.
        if (err instanceof NativeScopeError || err instanceof NativeSyncInterrupted) throw err
        check()
        failures.push(readable(err))
        repo.finish(task, false)
        continue
      }
      check()
      repo.finish(task, true)
    }
    const failure = [...new Set(failures)].join('\n') || undefined
    if (failure) {
      this.host.warn(failure)
      repo.setError(chatId, failure)
    } else if (!repo.outstanding(chatId)) repo.setError(chatId, null)
    return failure
  }
}
