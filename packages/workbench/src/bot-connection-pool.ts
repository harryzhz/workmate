import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_NEW_BOT_PREFERRED_RUNTIME,
  LarkBotTransport,
  buildDefaultNewBotSettings,
  buildNewGroupGreetingText,
  buildOpenPlatformCallbackUrl,
  createReadyCardCallbackStatus,
  createUnknownCardCallbackStatus,
  isGroupEnabled,
  slugifyBotId,
  type BotAddedToChatEvent,
  type CardActionEvent,
  type CardActionResult,
  type DiscoveredLarkChat,
  type InboundLarkMessage,
  type LarkBaselineEventSyncOptions,
  type LarkBaselineEventSyncResult,
  type LarkBotConfig,
  type LarkBotProfile,
  type LarkBotStatus,
  type LarkCardCallbackStatus,
  type LarkChatMember,
  type LarkMessageReactionEvent,
  type LarkPlatformManager,
  type LarkQrJobView,
  type LarkUserSearchHit,
  type RecalledLarkMessageEvent,
  type SubstituteTarget,
  type TransportDiagnosticsSnapshot,
} from '@workmate/channel-lark'
import type { LarkDirectoryEnricher } from './directory-enrichment.js'
import { assertExistingWorkingDirectory } from './fs-browser.js'
import type { TelemetrySenderProfileRecord } from './observability-types.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import { SplitBrainDetector } from './split-brain-detector.js'
import type { LarkBridgeStore } from './store.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

const GROUP_MEMBER_SYNC_TTL_MS = 30 * 60_000
const GROUP_MEMBER_SYNC_ERROR_TTL_MS = 5 * 60_000
const MAX_GROUP_MEMBER_SYNC_ENTRIES = 500
const BOT_ADDED_EVENT_DEDUP_TTL_MS = 10 * 60_000
const BOT_ADDED_CHAT_COOLDOWN_MS = 60_000
const MAX_BOT_ADDED_DEDUP_ENTRIES = 500
const CARD_CALLBACK_RECHECK_TTL_MS = 60_000
const CARD_CALLBACK_RECHECK_TIMEOUT_MS = 2_000
const MAX_AUTO_CALLBACK_SYNC_APP_IDS = 200
const RAW_FEISHU_ID_RE = /^(?:ou|on|cli)_[a-zA-Z0-9_-]+$/

function isReadableMemberLabel(name: string | undefined, openId?: string): boolean {
  const clean = name?.trim() ?? ''
  if (!clean) return false
  if (openId && clean === openId.trim()) return false
  return !RAW_FEISHU_ID_RE.test(clean)
}

function normalizeOpenId(value: string | undefined): string | undefined {
  const clean = value?.trim()
  return clean && clean.startsWith('ou_') ? clean : undefined
}

export interface SeedDefaultCreatorAdminOptions {
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly creatorEmail?: string
  /**
   * True only when `creatorName` / `creatorEmail` are guaranteed to belong to
   * the Feishu app creator (e.g. Open Platform auto-create). When false (e.g.
   * importing an existing app created by another member), those hints are only
   * used if `creatorOpenId` itself was resolved from `creatorEmail`.
   */
  readonly creatorHintsMatchAppCreator?: boolean
  /**
   * Whether to retry `fetchBotProfile()` once when no cached `creatorOpenId` is
   * present (defaults to `true` so transient hydration failures during creation
   * do not permanently skip creator-admin seeding).
   */
  readonly allowProfileRetry?: boolean
}

export interface ManagedTransport {
  readonly config: LarkBotConfig
  readonly transport: LarkBotTransport
}

export interface BotConnectionPoolHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly platform: LarkPlatformManager
  readonly directoryEnricher: LarkDirectoryEnricher
  readonly isDisposed: () => boolean
  readonly isDraining?: () => boolean
  readonly onInboundMessage: (
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
  ) => Promise<void>
  readonly onMessageRecalled?: (
    botId: string,
    transport: LarkBotTransport,
    event: RecalledLarkMessageEvent,
  ) => Promise<void> | void
  readonly onMessageReactionCreated?: (
    botId: string,
    transport: LarkBotTransport,
    event: LarkMessageReactionEvent,
  ) => Promise<void> | void
  readonly onCardAction: (action: CardActionEvent) => Promise<CardActionResult | void>
  readonly onBotReady: (botId: string) => void
  readonly onBotReconnected?: (botId: string) => void
  readonly onChatsSynced?: (botId: string, chats: readonly DiscoveredLarkChat[]) => void
}

/**
 * Manages per-bot Lark WSClient connections, serialized `syncBot` transitions,
 * bot profile & member directory hydration, and cross-host split-brain detection.
 */
export class BotConnectionPool {
  readonly transports = new Map<string, ManagedTransport>()
  readonly splitBrain = new SplitBrainDetector()
  private readonly chatDiscoveries = new WeakMap<ManagedTransport, symbol>()
  private readonly botSyncQueues = new Map<string, Promise<void>>()
  private readonly preserveLocalDescriptionBots = new Set<string>()
  private readonly hydratedProfileBots = new Set<string>()
  private readonly profileAttemptedBots = new Set<string>()
  private readonly botCreatorOpenIds = new Map<string, string>()
  private readonly creatorAdminSeedInFlight = new Map<string, Promise<boolean>>()
  private readonly handledBotAddedEvents = new Map<string, number>()
  private readonly recentBotAddedChats = new Map<string, number>()
  private readonly autoCallbackSyncedAppIds = new Set<string>()
  private readonly callbackRefreshInFlight = new Map<
    string,
    Promise<LarkCardCallbackStatus | undefined>
  >()
  private readonly groupMemberSyncCache = new Map<
    string,
    {
      readonly syncedAtMs: number
      readonly ttlMs: number
      readonly includeAvatars: boolean
      readonly members: readonly LarkChatMember[]
    }
  >()
  private readonly groupMemberSyncInFlight = new Map<
    string,
    Promise<{ readonly members: readonly LarkChatMember[]; readonly updatedProfiles: number }>
  >()

  constructor(private readonly host: BotConnectionPoolHost) {}

  async startAllEnabled(mode: 'startup' | 'resume' = 'startup'): Promise<void> {
    const failures: unknown[] = []
    for (const bot of this.host.store.listBots()) {
      if (!bot.enabled) continue
      await this.startBot(bot).catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.host.ctx.logger.error(`[workmate] failed to start bot "${bot.name}": ${message}`)
        failures.push(err)
        this.host.store.recordEvent({ botId: bot.id, kind: 'error', summary: `启动失败：${message}` })
      })
    }
    if (mode === 'resume' && failures.length) {
      throw new AggregateError(failures, `有 ${failures.length} 个连接恢复失败`)
    }
  }

  async stopAll(): Promise<void> {
    const entries = [...this.transports.values()]
    this.transports.clear()
    await Promise.all(entries.map((m) => m.transport.stop().catch(() => {})))
    this.botSyncQueues.clear()
    this.preserveLocalDescriptionBots.clear()
    this.hydratedProfileBots.clear()
    this.profileAttemptedBots.clear()
    this.botCreatorOpenIds.clear()
    this.creatorAdminSeedInFlight.clear()
    this.handledBotAddedEvents.clear()
    this.recentBotAddedChats.clear()
    this.autoCallbackSyncedAppIds.clear()
    this.callbackRefreshInFlight.clear()
    this.groupMemberSyncCache.clear()
    this.groupMemberSyncInFlight.clear()
  }

  /**
   * Stops inbound WSClient delivery across all bots while retaining transport
   * entries and REST clients so in-flight turns can finish replying during drain.
   */
  async pauseAllInbound(): Promise<void> {
    // A late pause must not close a transport after recovery has already started.
    const results = await Promise.allSettled(
      [...this.transports.values()].map(async (entry) => {
        this.chatDiscoveries.delete(entry)
        const { transport } = entry
        if (typeof transport.pauseInbound === 'function') await transport.pauseInbound()
        else await transport.stop()
      }),
    )
    const failed = results.filter((result) => result.status === 'rejected')
    if (failed.length) {
      throw new AggregateError(failed.map((result) => result.reason), `有 ${failed.length} 个连接暂停失败`)
    }
  }

  /** Resumes inbound WSClient delivery for enabled bots after a cancelled drain. */
  async resumeAllInbound(): Promise<void> {
    await this.startAllEnabled('resume')
  }

  getTransport(botId: string): LarkBotTransport | undefined {
    return this.transports.get(botId)?.transport
  }

  transportFor(bot: LarkBotConfig): LarkBotTransport {
    return (
      this.transports.get(bot.id)?.transport ??
      new LarkBotTransport(
        bot,
        { onMessage: () => {} },
        { outboundMessageStore: this.host.store.outboundCardRepo },
      )
    )
  }

  getDiagnosticsSnapshot(botId: string): TransportDiagnosticsSnapshot | undefined {
    return this.transports.get(botId)?.transport.getDiagnosticsSnapshot?.()
  }

  isActiveTransport(botId: string, transport: LarkBotTransport): boolean {
    const managed = this.transports.get(botId)
    return !managed || managed.transport === transport
  }

  listBotStatuses(): LarkBotStatus[] {
    const bindings = this.host.store.listBindings()
    const consoleOrigin = this.host.platform.getConsoleOrigin?.()
    return this.host.store.listBots().map((bot) => {
      const state = this.transports.get(bot.id)?.transport.state
      const avatarUrl = state?.avatarUrl || bot.avatarUrl || undefined
      const rawCardCallback = state?.cardCallback
      const cardCallback = rawCardCallback
        ? {
            ...rawCardCallback,
            consoleUrl: consoleOrigin
              ? buildOpenPlatformCallbackUrl(bot.larkAppId, consoleOrigin)
              : rawCardCallback.consoleUrl,
          }
        : undefined
      return {
        botId: bot.id,
        larkAppId: bot.larkAppId,
        name: bot.name,
        ...(avatarUrl ? { avatarUrl } : {}),
        enabled: bot.enabled,
        connected: state?.connected ?? false,
        ...(state?.botOpenId ? { botOpenId: state.botOpenId } : {}),
        ...(state?.startedAtMs ? { startedAtMs: state.startedAtMs } : {}),
        ...(state?.lastEventAtMs ? { lastEventAtMs: state.lastEventAtMs } : {}),
        ...(state?.lastError ? { lastError: state.lastError } : {}),
        ...(cardCallback ? { cardCallback } : {}),
        activeBindings: bindings.filter((b) => b.botId === bot.id).length,
      }
    })
  }

  getCardCallbackStatus(botId: string): LarkCardCallbackStatus | undefined {
    const managed = this.transports.get(botId)
    const status = managed?.transport.getCardCallbackStatus?.() ?? managed?.transport.state.cardCallback
    if (!status || !managed) return status
    const consoleOrigin = this.host.platform.getConsoleOrigin?.()
    return consoleOrigin
      ? { ...status, consoleUrl: buildOpenPlatformCallbackUrl(managed.config.larkAppId, consoleOrigin) }
      : status
  }

  async ensureFreshCardCallbackStatus(botId: string): Promise<LarkCardCallbackStatus | undefined> {
    const managed = this.transports.get(botId)
    if (!managed) return undefined
    const cached = this.getCardCallbackStatus(botId)
    if (cached?.status === 'ready') return cached
    if (
      cached &&
      cached.status === 'missing' &&
      Date.now() - cached.checkedAtMs < CARD_CALLBACK_RECHECK_TTL_MS
    ) {
      return cached
    }
    const existingFlight = this.callbackRefreshInFlight.get(botId)
    if (existingFlight) return await existingFlight

    const refreshTask = (async (): Promise<LarkCardCallbackStatus | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), CARD_CALLBACK_RECHECK_TIMEOUT_MS)
        timer.unref?.()
      })
      try {
        await Promise.race([
          managed.transport.fetchBotProfile().catch(() => undefined),
          timeoutPromise,
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      let latest = this.getCardCallbackStatus(botId)
      if (!latest || latest.status === 'unknown') {
        const consoleStatus = await this.host.platform
          .inspectAppCallbackConfig?.(managed.config.larkAppId)
          .catch(() => undefined)
        if (consoleStatus) {
          managed.transport.setCardCallbackStatus?.(consoleStatus)
          latest = this.getCardCallbackStatus(botId) ?? consoleStatus
        }
      }
      return latest
    })()

    this.callbackRefreshInFlight.set(botId, refreshTask)
    try {
      return await refreshTask
    } finally {
      if (this.callbackRefreshInFlight.get(botId) === refreshTask) {
        this.callbackRefreshInFlight.delete(botId)
      }
    }
  }

  private rememberAutoCallbackSyncAttempt(larkAppId: string): void {
    if (this.autoCallbackSyncedAppIds.size >= MAX_AUTO_CALLBACK_SYNC_APP_IDS) {
      const oldest = this.autoCallbackSyncedAppIds.values().next().value
      if (oldest !== undefined) this.autoCallbackSyncedAppIds.delete(oldest)
    }
    this.autoCallbackSyncedAppIds.add(larkAppId)
  }

  private async maybeAutoConfigureCardCallback(
    botId: string,
    options: { readonly forceRetry?: boolean } = {},
  ): Promise<void> {
    if (this.host.isDisposed()) return
    const managed = this.transports.get(botId)
    if (!managed || !managed.config.enabled) return
    const { config: bot, transport } = managed

    let current = this.getCardCallbackStatus(botId)
    if (!current || current.status === 'unknown') {
      const consoleStatus = await this.host.platform
        .inspectAppCallbackConfig?.(bot.larkAppId)
        .catch(() => undefined)
      if (consoleStatus) {
        transport.setCardCallbackStatus?.(consoleStatus)
        current = this.getCardCallbackStatus(botId) ?? consoleStatus
      }
    }

    if (!current || current.status !== 'missing') return
    if (!options.forceRetry && this.autoCallbackSyncedAppIds.has(bot.larkAppId)) return

    const opStatus = await this.host.platform
      .inspectOpenPlatformSession?.()
      .catch(() => ({ authenticated: false as const }))
    if (!opStatus?.authenticated) {
      return
    }

    this.rememberAutoCallbackSyncAttempt(bot.larkAppId)
    const result = await this.host.platform
      .syncAppBaselineEvents(bot.larkAppId, {
        callbacksOnly: true,
        skipCustomWebhookOverwrite: true,
      })
      .catch((err): LarkBaselineEventSyncResult => ({
        synced: false,
        addedEvents: [],
        addedCallbacks: [],
        callbackReady: false,
        callbackError: err instanceof Error ? err.message : String(err),
        consoleCallbackUrl: this.host.platform.buildCallbackConfigUrl?.(bot.larkAppId),
      }))

    if (result.synced && result.callbackReady) {
      transport.setCardCallbackStatus?.(
        createReadyCardCallbackStatus(
          bot.larkAppId,
          current,
          this.host.platform.getConsoleOrigin?.(),
        ),
      )
      if (!result.skipped) {
        this.host.store.recordEvent({
          botId: bot.id,
          kind: 'lifecycle',
          summary: `已自动补配卡片回传交互（card.action.trigger）长连接回调${result.version ? `并发布版本 ${result.version}` : ''}`,
        })
      }
      return
    }

    const errorText = result.callbackError || result.message || '未能自动配置卡片回调'
    transport.setCardCallbackStatus?.({
      ...current,
      status: 'missing',
      checkedAtMs: Date.now(),
      autoSyncAttempted: true,
      autoSyncError: errorText,
      consoleUrl: result.consoleCallbackUrl || current.consoleUrl,
    })
    this.host.store.recordEvent({
      botId: bot.id,
      kind: 'lifecycle',
      summary: `卡片交互回调未就绪且自动补配未完成（${errorText}），请前往开放平台配置：${result.consoleCallbackUrl || current.consoleUrl}`,
    })
  }

  async syncBotBaselineEvents(
    botId: string,
    options: LarkBaselineEventSyncOptions = {},
  ): Promise<{
    readonly bot: LarkBotConfig
    readonly result: LarkBaselineEventSyncResult
    readonly cardCallback?: LarkCardCallbackStatus
  }> {
    const bot = this.host.store.getBot(botId)
    if (!bot) {
      throw new Error(`bot_not_found:${botId}`)
    }
    const result = await this.host.platform.syncAppBaselineEvents(bot.larkAppId, options)
    const managed = this.transports.get(botId)
    const consoleOrigin = this.host.platform.getConsoleOrigin?.()
    if (result.synced && result.callbackReady) {
      this.autoCallbackSyncedAppIds.delete(bot.larkAppId)
      const prev = this.getCardCallbackStatus(botId)
      const readyStatus = createReadyCardCallbackStatus(bot.larkAppId, prev, consoleOrigin)
      managed?.transport.setCardCallbackStatus?.(readyStatus)
      if (!result.skipped) {
        const addedParts: string[] = []
        if (result.addedEvents.length > 0) addedParts.push(`新增事件 ${result.addedEvents.length} 项`)
        if (result.addedCallbacks.length > 0 || result.callbackModeSwitched) {
          addedParts.push('已开启卡片回传交互（card.action.trigger）')
        }
        this.host.store.recordEvent({
          botId: bot.id,
          kind: 'lifecycle',
          summary: `已补齐飞书基线事件与卡片回调${addedParts.length > 0 ? `（${addedParts.join('，')}）` : ''}${result.version ? `并发布版本 ${result.version}` : ''}`,
        })
      }
      return {
        bot,
        result,
        cardCallback: this.getCardCallbackStatus(botId) ?? readyStatus,
      }
    }

    const refreshed =
      (await this.ensureFreshCardCallbackStatus(botId).catch(() => undefined)) ??
      createUnknownCardCallbackStatus(bot.larkAppId, consoleOrigin)
    const errText = result.callbackError || result.message
    const updatedStatus: LarkCardCallbackStatus =
      refreshed.status === 'ready'
        ? refreshed
        : {
            ...refreshed,
            checkedAtMs: Date.now(),
            autoSyncAttempted: true,
            ...(errText ? { autoSyncError: errText } : {}),
            consoleUrl: result.consoleCallbackUrl || refreshed.consoleUrl,
          }
    managed?.transport.setCardCallbackStatus?.(updatedStatus)
    return {
      bot,
      result,
      cardCallback: updatedStatus,
    }
  }

  async syncBot(
    botId: string,
    options: { readonly preserveLocalDescription?: boolean } = {},
  ): Promise<void> {
    const prev = this.botSyncQueues.get(botId) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(() => this.syncBotSerialized(botId, options))
    this.botSyncQueues.set(botId, run)
    try {
      await run
    } finally {
      if (this.botSyncQueues.get(botId) === run) {
        this.botSyncQueues.delete(botId)
      }
    }
  }

  async ensureBotProfileHydrated(botId: string): Promise<void> {
    if (this.hydratedProfileBots.has(botId)) return
    const bot = this.host.store.getBot(botId)
    if (!bot) return
    if (bot.avatarUrl.trim() && bot.description.trim()) {
      this.hydratedProfileBots.add(botId)
      return
    }
    this.hydratedProfileBots.add(botId)
    await this.syncBotProfile(botId).catch(() => undefined)
  }

  async syncBotProfile(botId: string): Promise<LarkBotProfile | undefined> {
    const bot = this.host.store.getBot(botId)
    if (!bot) return undefined
    const transport = this.transportFor(bot)
    const remote = await transport.fetchBotProfile()
    const fallback =
      !remote.description || !remote.avatarUrl
        ? await this.host.platform.fetchBotAppProfile(bot.larkAppId)
        : undefined
    const merged: LarkBotProfile = {
      ...(remote.openId ? { openId: remote.openId } : {}),
      ...(remote.name || fallback?.name ? { name: remote.name || fallback?.name } : {}),
      ...(remote.avatarUrl || fallback?.avatarUrl
        ? { avatarUrl: remote.avatarUrl || fallback?.avatarUrl }
        : {}),
      ...(remote.description || fallback?.description
        ? { description: remote.description || fallback?.description }
        : {}),
      ...(remote.creatorOpenId ? { creatorOpenId: remote.creatorOpenId } : {}),
    }
    this.hydratedProfileBots.add(botId)
    this.profileAttemptedBots.add(botId)
    const creatorOpenId = normalizeOpenId(merged.creatorOpenId)
    if (creatorOpenId) {
      this.botCreatorOpenIds.set(botId, creatorOpenId)
    }
    this.host.store.updateBotProfile(botId, merged)
    const refreshed = this.host.store.getBot(botId)
    if (
      creatorOpenId &&
      refreshed &&
      refreshed.adminUsers.length === 0 &&
      !refreshed.adminUsersInitialized
    ) {
      await this.ensureDefaultCreatorAdmin(botId, {
        creatorOpenId,
        allowProfileRetry: false,
      }).catch(() => false)
    }
    return merged
  }

  /**
   * Seeds the Feishu app creator as the bot's default administrator on initial
   * bot creation/import or for uninitialized legacy bots. Never overwrites
   * existing `adminUsers` and respects explicit clears (`adminUsersInitialized: true`).
   */
  async ensureDefaultCreatorAdmin(
    botId: string,
    options: SeedDefaultCreatorAdminOptions = {},
  ): Promise<boolean> {
    const existingFlight = this.creatorAdminSeedInFlight.get(botId)
    if (existingFlight) {
      if (!options.creatorOpenId && !options.creatorEmail) {
        return await existingFlight
      }
      await existingFlight.catch(() => false)
    }

    const task = this.runEnsureDefaultCreatorAdmin(botId, options)
    this.creatorAdminSeedInFlight.set(botId, task)
    try {
      return await task
    } finally {
      if (this.creatorAdminSeedInFlight.get(botId) === task) {
        this.creatorAdminSeedInFlight.delete(botId)
      }
    }
  }

  private async runEnsureDefaultCreatorAdmin(
    botId: string,
    options: SeedDefaultCreatorAdminOptions,
  ): Promise<boolean> {
    const bot = this.host.store.getBot(botId)
    if (!bot || bot.adminUsers.length > 0 || bot.adminUsersInitialized === true) return false

    const liveTransport = this.transports.get(botId)?.transport
    let creatorOpenId: string | undefined
    let source: 'explicit' | 'app_profile' | 'email_fallback' | undefined

    const explicitOpenId = normalizeOpenId(options.creatorOpenId)
    if (explicitOpenId) {
      creatorOpenId = explicitOpenId
      source = 'explicit'
    }

    if (!creatorOpenId) {
      const cached = normalizeOpenId(
        this.botCreatorOpenIds.get(botId) ?? liveTransport?.state.creatorOpenId,
      )
      if (cached) {
        creatorOpenId = cached
        source = 'app_profile'
      }
    }

    if (!creatorOpenId && options.allowProfileRetry !== false) {
      this.profileAttemptedBots.add(botId)
      const fetched = await this.transportFor(bot)
        .fetchBotProfile()
        .catch(() => undefined)
      const fetchedCreator = normalizeOpenId(fetched?.creatorOpenId)
      if (fetchedCreator) {
        this.botCreatorOpenIds.set(botId, fetchedCreator)
        creatorOpenId = fetchedCreator
        source = 'app_profile'
      }
    }

    if (!creatorOpenId && options.creatorEmail?.trim()) {
      const emailOpenId = await this.transportFor(bot)
        .resolveOpenIdByEmail(options.creatorEmail.trim())
        .catch(() => undefined)
      const normalized = normalizeOpenId(emailOpenId)
      if (normalized) {
        creatorOpenId = normalized
        source = 'email_fallback'
      }
    }

    if (!creatorOpenId) {
      this.host.store.recordEvent({
        botId,
        kind: 'lifecycle',
        summary:
          '未能自动解析应用创建人并设为默认管理员（可能缺少飞书应用自管理权限 application:application:self_manage 或通讯录权限），请在控制台「权限与代答」中手动添加管理员',
      })
      return false
    }

    const trustHints =
      source === 'email_fallback' || options.creatorHintsMatchAppCreator === true
    const fallbackName = trustHints ? options.creatorName?.trim() || undefined : undefined
    const fallbackEmail = trustHints ? options.creatorEmail?.trim() || undefined : undefined
    const resolved = await this.transportFor(bot)
      .resolveUserSummary(creatorOpenId, fallbackName)
      .catch(() => undefined)

    const resolvedName =
      resolved?.name && isReadableMemberLabel(resolved.name, creatorOpenId)
        ? resolved.name.trim()
        : fallbackName
    const resolvedEmail = resolved?.email?.trim() || fallbackEmail
    const resolvedAvatar = resolved?.avatarUrl?.trim() || undefined
    const initialProfile: SubstituteTarget | undefined =
      resolvedName || resolvedAvatar
        ? {
            openId: creatorOpenId,
            name: resolvedName ?? creatorOpenId,
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
            ...(resolvedAvatar ? { avatarUrl: resolvedAvatar } : {}),
          }
        : undefined

    const latest = this.host.store.getBot(botId)
    if (!latest || latest.adminUsers.length > 0 || latest.adminUsersInitialized === true) {
      return false
    }

    const updated = this.host.store.upsertBot({
      ...latest,
      adminUsers: [creatorOpenId],
      adminUserProfiles: initialProfile ? [initialProfile] : [],
      adminUsersInitialized: true,
    })
    if (
      initialProfile &&
      !initialProfile.avatarUrl &&
      isReadableMemberLabel(initialProfile.name, creatorOpenId)
    ) {
      await this.hydrateAdminUserProfiles(updated).catch(() => undefined)
    }

    const finalBot = this.host.store.getBot(botId) ?? updated
    const finalProfile = finalBot.adminUserProfiles.find((p) => p.openId === creatorOpenId)
    const label =
      finalProfile && isReadableMemberLabel(finalProfile.name, creatorOpenId)
        ? finalProfile.name.trim()
        : undefined
    this.host.store.recordEvent({
      botId,
      kind: 'lifecycle',
      summary: `已默认将应用创建人设为智能体管理员${label ? `（${label}）` : ''}`,
    })
    return true
  }

  async hydrateAllowedUserProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.hydrateUserProfiles(
      bot,
      bot.allowedUsers,
      bot.allowedUserProfiles,
      'allowedUserProfiles',
    )
  }

  async hydrateAdminUserProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.hydrateUserProfiles(
      bot,
      bot.adminUsers,
      bot.adminUserProfiles,
      'adminUserProfiles',
    )
  }

  async hydrateSubstituteSenderProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.hydrateUserProfiles(
      bot,
      bot.substituteMode.senderOpenIds,
      bot.substituteMode.senderProfiles,
      'substituteSenderProfiles',
    )
  }

  private persistGroupMemberProfiles(
    botId: string,
    members: readonly LarkChatMember[],
    nowMs = Date.now(),
  ): number {
    if (members.length === 0) return 0
    const records: TelemetrySenderProfileRecord[] = []
    for (const member of members) {
      const openId = member.openId?.trim()
      if (!openId) continue
      const readableName = isReadableMemberLabel(member.name, openId)
        ? member.name.trim()
        : ''
      const avatarUrl = member.avatarUrl?.trim() || ''
      const confirmedBot = member.memberType === 'bot' && Boolean(member.larkAppId?.trim())
      if (!readableName && !avatarUrl && !confirmedBot) continue
      records.push({
        botId,
        openId,
        ...(readableName ? { name: readableName } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(confirmedBot ? { senderType: 'bot' as const } : {}),
        updatedAtMs: nowMs,
      })
    }
    if (records.length === 0) return 0
    if (typeof this.host.store.upsertSenderProfilesBatch === 'function') {
      return this.host.store.upsertSenderProfilesBatch(records)
    }
    let updated = 0
    for (const rec of records) {
      if (this.host.store.upsertSenderProfile?.(rec)) updated += 1
    }
    return updated
  }

  private setGroupMemberSyncCache(
    key: string,
    entry: {
      readonly syncedAtMs: number
      readonly ttlMs: number
      readonly includeAvatars: boolean
      readonly members: readonly LarkChatMember[]
    },
  ): void {
    this.groupMemberSyncCache.delete(key)
    this.groupMemberSyncCache.set(key, entry)
    while (this.groupMemberSyncCache.size > MAX_GROUP_MEMBER_SYNC_ENTRIES) {
      const oldest = this.groupMemberSyncCache.keys().next().value
      if (oldest === undefined) break
      this.groupMemberSyncCache.delete(oldest)
    }
  }

  private async fetchAndPersistGroupMembers(
    bot: LarkBotConfig,
    chatId: string,
    includeAvatars: boolean,
  ): Promise<{ readonly members: LarkChatMember[]; readonly updatedProfiles: number }> {
    const uat = includeAvatars
      ? await this.host.platform.getValidUserAccessToken(bot.id, bot.larkAppId, bot.larkAppSecret)
      : undefined
    const members = await this.transportFor(bot).listChatMembersAndBots(chatId, {
      resolveUserDetails: includeAvatars,
      ...(uat ? { userAccessToken: uat } : {}),
      ...(includeAvatars
        ? {
            userDirectoryLookup: (queries) =>
              this.host.directoryEnricher.searchByQueries(queries, bot.id),
          }
        : {}),
      resolveBotAvatar: async (groupBot) => {
        const allBots = this.host.store.listBots()
        const peer = allBots.find((candidate) => {
          if (groupBot.larkAppId && candidate.larkAppId === groupBot.larkAppId) return true
          const st = this.transports.get(candidate.id)?.transport.state
          if (st?.botOpenId && st.botOpenId === groupBot.openId) return true
          if (st?.remoteBotName && st.remoteBotName === groupBot.name) return true
          return candidate.name === groupBot.name
        })
        if (peer) {
          if (includeAvatars && !peer.avatarUrl) {
            await this.ensureBotProfileHydrated(peer.id)
          }
          const refreshedPeer = this.host.store.getBot(peer.id) ?? peer
          const peerAvatar =
            this.transports.get(peer.id)?.transport.state.avatarUrl || refreshedPeer.avatarUrl
          if (peerAvatar) return peerAvatar
        }
        return includeAvatars
          ? this.host.directoryEnricher.resolveAppAvatar(groupBot.larkAppId)
          : undefined
      },
    })
    const nowMs = Date.now()
    const updatedProfiles = this.persistGroupMemberProfiles(bot.id, members, nowMs)
    this.setGroupMemberSyncCache(`${bot.id}:${chatId}`, {
      syncedAtMs: nowMs,
      ttlMs: GROUP_MEMBER_SYNC_TTL_MS,
      includeAvatars,
      members,
    })
    return { members, updatedProfiles }
  }

  async listGroupMembers(
    botId: string,
    chatId: string,
    options: { readonly includeAvatars?: boolean } = {},
  ): Promise<LarkChatMember[]> {
    const bot = this.host.store.getBot(botId)
    if (!bot) return []
    const includeAvatars = options.includeAvatars !== false
    const { members } = await this.fetchAndPersistGroupMembers(bot, chatId, includeAvatars)
    return members
  }

  /**
   * TTL-cached, concurrency-deduplicated group member & bot directory sync.
   * Persists discovered names/avatars into `telemetry_sender_profiles` so both
   * real-time turns and historical observability queries resolve bot/member names.
   */
  async ensureGroupMembersSynced(
    botId: string,
    chatId: string,
    options: { readonly includeAvatars?: boolean; readonly maxAgeMs?: number } = {},
  ): Promise<{ readonly members: readonly LarkChatMember[]; readonly updatedProfiles: number }> {
    const cleanBotId = botId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanBotId || !cleanChatId) return { members: [], updatedProfiles: 0 }
    const bot = this.host.store.getBot(cleanBotId)
    if (!bot) return { members: [], updatedProfiles: 0 }

    const includeAvatars = options.includeAvatars !== false
    const maxAgeMs = options.maxAgeMs ?? GROUP_MEMBER_SYNC_TTL_MS
    const cacheKey = `${cleanBotId}:${cleanChatId}`
    const nowMs = Date.now()
    const cached = this.groupMemberSyncCache.get(cacheKey)
    if (
      cached &&
      nowMs - cached.syncedAtMs < Math.min(cached.ttlMs, maxAgeMs) &&
      (!includeAvatars || cached.includeAvatars || cached.members.length === 0)
    ) {
      return { members: cached.members, updatedProfiles: 0 }
    }

    const existing = this.groupMemberSyncInFlight.get(cacheKey)
    if (existing) return existing

    const task = this.fetchAndPersistGroupMembers(bot, cleanChatId, includeAvatars)
      .catch(() => {
        this.setGroupMemberSyncCache(cacheKey, {
          syncedAtMs: Date.now(),
          ttlMs: GROUP_MEMBER_SYNC_ERROR_TTL_MS,
          includeAvatars,
          members: [],
        })
        return { members: [] as readonly LarkChatMember[], updatedProfiles: 0 }
      })
      .finally(() => {
        if (this.groupMemberSyncInFlight.get(cacheKey) === task) {
          this.groupMemberSyncInFlight.delete(cacheKey)
        }
      })

    this.groupMemberSyncInFlight.set(cacheKey, task)
    return task
  }

  /**
   * Resolves a group member or bot profile via a 3-tier lookup:
   * L1 in-memory transport cache -> L2 SQLite `telemetry_sender_profiles` -> L3 TTL-cached group sync.
   */
  async resolveGroupMemberProfile(
    botId: string,
    chatId: string,
    openId: string,
    options: { readonly includeAvatars?: boolean } = {},
  ): Promise<
    | {
        readonly openId: string
        readonly name?: string
        readonly avatarUrl?: string
        readonly memberType?: 'user' | 'bot'
        readonly larkAppId?: string
      }
    | undefined
  > {
    const cleanOpenId = openId.trim()
    if (!cleanOpenId) return undefined

    const liveCached = this.transports.get(botId)?.transport.getCachedUserProfile?.(cleanOpenId)
    if (liveCached && isReadableMemberLabel(liveCached.name, cleanOpenId)) {
      return {
        openId: cleanOpenId,
        name: liveCached.name!.trim(),
        ...(liveCached.avatarUrl ? { avatarUrl: liveCached.avatarUrl } : {}),
      }
    }

    const stored = this.host.store.getSenderProfile?.(botId, cleanOpenId)
    if (stored && isReadableMemberLabel(stored.name, cleanOpenId)) {
      return {
        openId: cleanOpenId,
        name: stored.name!.trim(),
        ...(stored.avatarUrl ? { avatarUrl: stored.avatarUrl } : {}),
        ...(stored.senderType ? { memberType: stored.senderType } : {}),
      }
    }

    if (!chatId.trim()) return undefined
    const { members } = await this.ensureGroupMembersSynced(botId, chatId, options)
    const matched = members.find((m) => m.openId === cleanOpenId)
    if (!matched) return undefined
    const readableName = isReadableMemberLabel(matched.name, cleanOpenId)
      ? matched.name.trim()
      : undefined
    if (!readableName && !matched.avatarUrl) return undefined
    return {
      openId: cleanOpenId,
      ...(readableName ? { name: readableName } : {}),
      ...(matched.avatarUrl ? { avatarUrl: matched.avatarUrl } : {}),
      memberType: matched.memberType,
      ...(matched.larkAppId ? { larkAppId: matched.larkAppId } : {}),
    }
  }

  async searchUsers(botId: string, query: string): Promise<LarkUserSearchHit[]> {
    const bot = this.host.store.getBot(botId)
    if (!bot) return []
    const uat = await this.host.platform.getValidUserAccessToken(
      bot.id,
      bot.larkAppId,
      bot.larkAppSecret,
    )
    return this.transportFor(bot).searchUsers(query, uat, (queries) =>
      this.host.directoryEnricher.searchByQueries(queries, bot.id),
    )
  }

  async syncJoinedChats(targetBotId?: string): Promise<DiscoveredLarkChat[]> {
    const entries = targetBotId
      ? [this.transports.get(targetBotId)].filter((v): v is ManagedTransport => Boolean(v))
      : [...this.transports.values()]
    const results = await Promise.allSettled(entries.map((entry) => this.discoverChats(entry)))
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length) {
      throw new Error(`有 ${failures.length} 个数字伙伴的群列表同步失败，请重试`, {
        cause: failures[0]!.reason,
      })
    }
    return results.flatMap((result) => result.status === 'fulfilled' ? result.value : [])
  }

  private async discoverChats(entry: ManagedTransport): Promise<DiscoveredLarkChat[]> {
    const { config, transport } = entry
    // A newer attempt invalidates its predecessor even if the newer attempt fails.
    const request = Symbol()
    this.chatDiscoveries.set(entry, request)
    const isCurrent = () => {
      if (this.chatDiscoveries.get(entry) !== request || this.transports.get(config.id) !== entry) {
        return false
      }
      if (this.host.isDisposed() || this.host.isDraining?.()) return false
      const bot = this.host.store.getBot(config.id)
      return bot?.enabled === true && bot.larkAppId === config.larkAppId
    }
    try {
      if (!isCurrent()) return []
      const chats = await transport.listJoinedChats(isCurrent)
      if (!isCurrent()) return []
      this.host.store.mergeDiscoveredChats(config.id, chats)
      this.host.onChatsSynced?.(config.id, chats)
      return chats
    } catch (error) {
      if (!isCurrent()) return []
      throw error
    } finally {
      if (this.chatDiscoveries.get(entry) === request) this.chatDiscoveries.delete(entry)
    }
  }

  private refreshJoinedChats(botId: string, transport: LarkBotTransport): void {
    if (this.transports.get(botId)?.transport !== transport) return
    void this.syncJoinedChats(botId).catch(() => {
      this.host.ctx.logger.warn('[workmate] 群列表同步失败，保留上次同步结果')
    })
  }

  async startAutoCreateBot(rawBody: Record<string, unknown>): Promise<LarkQrJobView> {
    const mode = rawBody.mode === 'device_flow' ? 'device_flow' : 'open_platform'
    const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : ''
    const description = typeof rawBody.description === 'string' ? rawBody.description.trim() : ''
    const requestedId = typeof rawBody.id === 'string' ? rawBody.id.trim() : ''
    const rawRole =
      rawBody.role && typeof rawBody.role === 'object' && !Array.isArray(rawBody.role)
        ? (rawBody.role as { enabled?: unknown; name?: unknown; systemPrompt?: unknown })
        : undefined
    const initialRole =
      rawRole &&
      (typeof rawRole.name === 'string' || typeof rawRole.systemPrompt === 'string')
        ? {
            enabled: rawRole.enabled !== false,
            name: typeof rawRole.name === 'string' ? rawRole.name.trim() : '',
            systemPrompt: typeof rawRole.systemPrompt === 'string' ? rawRole.systemPrompt.trim() : '',
          }
        : undefined
    const explicitAdminCli =
      typeof rawBody.adminCliControlEnabled === 'boolean'
        ? rawBody.adminCliControlEnabled
        : undefined
    const defaults = await this.resolveNewBotRuntimeDefaults(rawBody)

    return this.host.platform.startAutoCreateBot(
      {
        mode,
        ...(requestedId ? { id: requestedId } : {}),
        name,
        description,
      },
      async (created) => {
        const finalId = this.allocateUniqueBotId(created.id, created.larkAppId)
        const initialCreatorOpenId = normalizeOpenId(created.creatorOpenId)
        const saved = this.host.store.upsertBot({
          ...buildDefaultNewBotSettings({
            availableRuntimeIds: defaults.availableRuntimeIds,
            defaultAgentPreset: defaults.agentPreset,
            ...(defaults.runtimeProfileId ? { defaultProfileId: defaults.runtimeProfileId } : {}),
          }),
          id: finalId,
          name: created.name,
          description: created.description,
          larkAppId: created.larkAppId,
          larkAppSecret: created.larkAppSecret,
          enabled: true,
          ...(explicitAdminCli !== undefined ? { adminCliControlEnabled: explicitAdminCli } : {}),
          ...(initialCreatorOpenId ? { adminUsers: [initialCreatorOpenId] } : {}),
          defaultWorkingDir: defaults.defaultWorkingDir,
          workspaceName: defaults.workspaceName,
          agentPreset: defaults.agentPreset,
          ...(defaults.runtimeProfileId ? { runtimeProfileId: defaults.runtimeProfileId } : {}),
          ...(defaults.model ? { model: defaults.model } : {}),
          ...(defaults.reasoningEffort ? { reasoningEffort: defaults.reasoningEffort } : {}),
          ...(initialRole ? { role: initialRole } : {}),
        })
        try {
          await this.syncBot(saved.id)
          if (created.callbackConfigured === false) {
            void this.maybeAutoConfigureCardCallback(saved.id, { forceRetry: true }).catch(() => {})
          }
        } finally {
          if (initialCreatorOpenId) {
            const latest = this.host.store.getBot(saved.id) ?? saved
            await this.hydrateAdminUserProfiles(latest).catch(() => undefined)
            const hydrated = this.host.store.getBot(saved.id) ?? latest
            const profile = hydrated.adminUserProfiles.find(
              (p) => p.openId === initialCreatorOpenId,
            )
            const label =
              profile && isReadableMemberLabel(profile.name, initialCreatorOpenId)
                ? profile.name.trim()
                : undefined
            this.host.store.recordEvent({
              botId: saved.id,
              kind: 'lifecycle',
              summary: `已默认将应用创建人设为智能体管理员${label ? `（${label}）` : ''}`,
            })
          } else {
            await this.ensureDefaultCreatorAdmin(saved.id, {
              ...(created.creatorName ? { creatorName: created.creatorName } : {}),
              ...(created.creatorEmail ? { creatorEmail: created.creatorEmail } : {}),
              creatorHintsMatchAppCreator: true,
            }).catch(() => undefined)
          }
        }
      },
    )
  }

  async importExistingOpenPlatformBot(
    rawBody: Record<string, unknown>,
  ): Promise<{ readonly bot: LarkBotConfig; readonly eventSync?: LarkBaselineEventSyncResult }> {
    const larkAppId = typeof rawBody.larkAppId === 'string' ? rawBody.larkAppId.trim() : ''
    if (!larkAppId) throw new Error('请选择要接入的飞书应用')
    const existing = this.host.store.listBots().find((b) => b.larkAppId === larkAppId)
    if (existing) {
      throw new Error(`该飞书应用已接入为智能体「${existing.name}」`)
    }
    const defaults = await this.resolveNewBotRuntimeDefaults(rawBody)
    const creds = await this.host.platform.fetchOpenPlatformAppCredentials(larkAppId)
    const requestedId = typeof rawBody.id === 'string' ? rawBody.id.trim() : ''
    const requestedName = typeof rawBody.name === 'string' ? rawBody.name.trim() : ''
    const requestedDescription =
      typeof rawBody.description === 'string' ? rawBody.description.trim() : ''
    const shouldSyncEvents = rawBody.syncBaselineEvents === true
    const explicitAdminCli =
      typeof rawBody.adminCliControlEnabled === 'boolean'
        ? rawBody.adminCliControlEnabled
        : undefined
    const name = requestedName || creds.name || larkAppId
    const description = requestedDescription || creds.description || ''
    const baseId = requestedId || slugifyBotId(name, larkAppId)
    const finalId = this.allocateUniqueBotId(baseId, creds.appId)

    const saved = this.host.store.upsertBot({
      ...buildDefaultNewBotSettings({
        availableRuntimeIds: defaults.availableRuntimeIds,
        defaultAgentPreset: defaults.agentPreset,
        ...(defaults.runtimeProfileId ? { defaultProfileId: defaults.runtimeProfileId } : {}),
      }),
      id: finalId,
      name,
      description,
      avatarUrl: creds.avatarUrl ?? '',
      larkAppId: creds.appId,
      larkAppSecret: creds.appSecret,
      enabled: true,
      ...(explicitAdminCli !== undefined ? { adminCliControlEnabled: explicitAdminCli } : {}),
      defaultWorkingDir: defaults.defaultWorkingDir,
      workspaceName: defaults.workspaceName,
      agentPreset: defaults.agentPreset,
      ...(defaults.runtimeProfileId ? { runtimeProfileId: defaults.runtimeProfileId } : {}),
      ...(defaults.model ? { model: defaults.model } : {}),
      ...(defaults.reasoningEffort ? { reasoningEffort: defaults.reasoningEffort } : {}),
    })
    const cachedIdentity = this.host.platform.getCachedIdentity?.()
    let eventSync: LarkBaselineEventSyncResult | undefined
    try {
      await this.syncBot(saved.id)
      if (shouldSyncEvents) {
        eventSync = await this.host.platform.syncAppBaselineEvents(creds.appId)
        if (eventSync.synced && eventSync.callbackReady) {
          this.autoCallbackSyncedAppIds.delete(creds.appId)
          this.transports
            .get(saved.id)
            ?.transport.setCardCallbackStatus?.(
              createReadyCardCallbackStatus(
                creds.appId,
                this.getCardCallbackStatus(saved.id),
                this.host.platform.getConsoleOrigin?.(),
              ),
            )
        }
        if (eventSync.synced && !eventSync.skipped) {
          const detailParts: string[] = []
          if (eventSync.addedEvents.length > 0) {
            detailParts.push(`新增事件 ${eventSync.addedEvents.length} 项`)
          }
          if (eventSync.addedCallbacks.length > 0 || eventSync.callbackModeSwitched) {
            detailParts.push('已开启卡片回传交互')
          }
          this.host.store.recordEvent({
            botId: saved.id,
            kind: 'lifecycle',
            summary: `接入时已补齐基线事件${detailParts.length > 0 ? `（${detailParts.join('，')}）` : ''}${eventSync.version ? `并发布版本 ${eventSync.version}` : ''}`,
          })
        } else if (!eventSync.synced && (eventSync.callbackError || eventSync.message)) {
          this.host.store.recordEvent({
            botId: saved.id,
            kind: 'lifecycle',
            summary: `接入时基线事件/回调未完全补齐：${eventSync.callbackError || eventSync.message}`,
          })
        }
      }
      if (!saved.description.trim() || !saved.avatarUrl.trim()) {
        await this.ensureBotProfileHydrated(saved.id)
      }
    } finally {
      await this.ensureDefaultCreatorAdmin(saved.id, {
        ...(cachedIdentity?.userName ? { creatorName: cachedIdentity.userName } : {}),
        ...(cachedIdentity?.email ? { creatorEmail: cachedIdentity.email } : {}),
        creatorHintsMatchAppCreator: false,
      }).catch(() => undefined)
    }
    return {
      bot: this.host.store.getBot(saved.id) ?? saved,
      ...(eventSync ? { eventSync } : {}),
    }
  }

  private async syncBotSerialized(
    botId: string,
    options: { readonly preserveLocalDescription?: boolean } = {},
  ): Promise<void> {
    const existing = this.transports.get(botId)
    if (existing) {
      this.transports.delete(botId)
      await existing.transport.stop().catch(() => {})
    }
    const bot = this.host.store.getBot(botId)
    if (!bot) {
      this.botCreatorOpenIds.delete(botId)
      this.hydratedProfileBots.delete(botId)
      this.profileAttemptedBots.delete(botId)
      return
    }
    if (existing && existing.config.larkAppId !== bot.larkAppId) {
      this.botCreatorOpenIds.delete(botId)
      this.hydratedProfileBots.delete(botId)
      this.profileAttemptedBots.delete(botId)
    }
    if (this.host.isDisposed()) return
    await this.host.workspaces.syncBot(bot)
    await this.host.workspaces.reconcileBindings()
    if (bot.enabled && !this.host.isDisposed()) {
      if (options.preserveLocalDescription) {
        this.preserveLocalDescriptionBots.add(botId)
      }
      try {
        await this.startBot(bot)
      } finally {
        this.preserveLocalDescriptionBots.delete(botId)
      }
    }
  }

  private async startBot(bot: LarkBotConfig): Promise<void> {
    if (this.host.isDisposed()) return
    const prev = this.transports.get(bot.id)
    if (prev) {
      this.transports.delete(bot.id)
      await prev.transport.stop().catch(() => {})
    }
    if (this.host.isDisposed()) return

    const transport: LarkBotTransport = new LarkBotTransport(
      bot,
      {
        onMessage: (msg) => this.host.onInboundMessage(bot.id, transport, msg),
      onMessageRecalled: (event) => this.host.onMessageRecalled?.(bot.id, transport, event),
      onMessageReactionCreated: (event) =>
        this.host.onMessageReactionCreated?.(bot.id, transport, event),
      onCardAction: (action) => this.host.onCardAction(action),
      onChatMembershipChange: () => {
        this.refreshJoinedChats(bot.id, transport)
      },
      onBotAddedToChat: async (event) => {
        await this.handleBotAddedToChat(bot.id, transport, event)
      },
      onExternalSelfMessage: (ev) => {
        const currentBot = this.host.store.getBot(bot.id) ?? bot
        const { shouldAudit, alert } = this.splitBrain.recordExternalSelfMessage(
          ev,
          currentBot.name,
        )
        this.host.ctx.logger.warn(
          `[workmate][bot=${bot.id}] split-brain detected: observed external self message ${ev.messageId} in chat ${ev.chatId} (count=${alert.observedCount})`,
        )
        if (shouldAudit) {
          this.host.store.recordEvent({
            botId: bot.id,
            chatId: ev.chatId,
            kind: 'error',
            summary: `检测到多实例冲突（${bot.name}）：群内观测到非本实例发出的自身消息（${ev.messageId}），请检查是否有另一台设备同时在线`,
          })
        }
      },
      onConnectionEvent: (event) => {
        if (!this.isActiveTransport(bot.id, transport)) return
        if (event.type === 'reconnecting') {
          this.host.store.recordEvent({
            botId: bot.id,
            kind: 'lifecycle',
            summary: `长连接中断，正在自动重连（${bot.name}）`,
          })
          return
        }
        if (event.type === 'reconnected') {
          this.host.store.recordEvent({
            botId: bot.id,
            kind: 'lifecycle',
            summary: `长连接已自动恢复（${bot.name}）`,
          })
          if (this.getTransport(bot.id) === transport) this.host.onBotReconnected?.(bot.id)
          return
        }
        if (event.type === 'error') {
          this.host.store.recordEvent({
            botId: bot.id,
            kind: 'error',
            summary: `长连接异常终止（${bot.name}）：${event.error}`,
          })
        }
      },
      onBotProfile: (profile) => {
        this.hydratedProfileBots.add(bot.id)
        this.profileAttemptedBots.add(bot.id)
        const creatorOpenId = normalizeOpenId(profile.creatorOpenId)
        if (creatorOpenId) {
          this.botCreatorOpenIds.set(bot.id, creatorOpenId)
        }
        this.host.store.updateBotProfile(bot.id, profile, {
          preserveNonEmptyDescription: this.preserveLocalDescriptionBots.has(bot.id),
        })
        const latestBot = this.host.store.getBot(bot.id)
        if (
          creatorOpenId &&
          latestBot &&
          latestBot.adminUsers.length === 0 &&
          !latestBot.adminUsersInitialized
        ) {
          void this.ensureDefaultCreatorAdmin(bot.id, {
            creatorOpenId,
            allowProfileRetry: false,
          }).catch(() => false)
        }
      },
      logger: (level, message) =>
        this.host.ctx.logger[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](
          `[workmate] ${message}`,
        ),
    }, { outboundMessageStore: this.host.store.outboundCardRepo })

    this.transports.set(bot.id, { config: bot, transport })
    try {
      await transport.start()
      this.profileAttemptedBots.add(bot.id)
    } catch (err) {
      this.profileAttemptedBots.add(bot.id)
      if (this.transports.get(bot.id)?.transport === transport) {
        this.transports.delete(bot.id)
      }
      await transport.stop().catch(() => {})
      throw err
    }
    if (this.host.isDisposed() || this.transports.get(bot.id)?.transport !== transport) {
      await transport.stop().catch(() => {})
      return
    }

    if (transport.state.connected) {
      this.host.store.recordEvent({
        botId: bot.id,
        kind: 'lifecycle',
        summary: `长连接已就绪（${bot.name}）`,
      })
    }
    await this.host.workspaces.syncBot(bot)
    this.refreshJoinedChats(bot.id, transport)
    void this.maybeAutoConfigureCardCallback(bot.id).catch(() => {})
    this.host.onBotReady(bot.id)
  }

  private async hydrateUserProfiles(
    bot: LarkBotConfig,
    userIds: readonly string[],
    existingProfiles: readonly SubstituteTarget[],
    profileField: 'allowedUserProfiles' | 'adminUserProfiles' | 'substituteSenderProfiles',
  ): Promise<SubstituteTarget[]> {
    if (userIds.length === 0) return []
    const byId = new Map<string, SubstituteTarget>()
    for (const p of existingProfiles) byId.set(p.openId, p)
    for (const p of [
      ...bot.allowedUserProfiles,
      ...bot.adminUserProfiles,
      ...bot.substituteMode.targets,
      ...bot.substituteMode.senderProfiles,
    ]) {
      const prev = byId.get(p.openId)
      if (!prev || (!prev.avatarUrl && p.avatarUrl)) byId.set(p.openId, { ...prev, ...p })
    }

    const liveTransport = this.transports.get(bot.id)?.transport
    let mutated = false
    const result: SubstituteTarget[] = []
    for (const openId of userIds) {
      let profile = byId.get(openId)
      if ((!profile || !profile.avatarUrl) && liveTransport) {
        const resolved = await liveTransport
          .resolveUserSummary(openId, profile?.name !== openId ? profile?.name : undefined)
          .catch(() => undefined)
        if (resolved && (resolved.name !== openId || resolved.avatarUrl)) {
          const nextProfile: SubstituteTarget = {
            ...(profile ?? {}),
            ...resolved,
          }
          if (
            !profile ||
            profile.name !== nextProfile.name ||
            profile.avatarUrl !== nextProfile.avatarUrl
          ) {
            profile = nextProfile
            mutated = true
          }
        }
      }
      if (profile && !profile.avatarUrl && profile.name && !profile.name.startsWith('ou_')) {
        const dirHits = await this.host.directoryEnricher.searchByQueries([profile.name], bot.id)
        const matched =
          dirHits.find((h) => h.openId === openId && h.avatarUrl) ??
          (() => {
            const byName = dirHits.filter((h) => h.name === profile!.name && h.avatarUrl)
            return byName.length === 1 ? byName[0] : undefined
          })()
        if (matched?.avatarUrl) {
          profile = {
            ...profile,
            ...(matched.email && !profile.email ? { email: matched.email } : {}),
            avatarUrl: matched.avatarUrl,
          }
          mutated = true
        }
      }
      result.push(profile ?? { openId, name: openId })
    }

    if (mutated) {
      const latestBot = this.host.store.getBot(bot.id) ?? bot
      const resolvedProfiles = result.filter((p) => p.name !== p.openId)
      if (profileField === 'substituteSenderProfiles') {
        this.host.store.upsertBot(
          {
            ...latestBot,
            substituteMode: {
              ...latestBot.substituteMode,
              senderProfiles: resolvedProfiles,
            },
          },
          { preserveUninitializedAdmins: true },
        )
      } else {
        this.host.store.upsertBot(
          {
            ...latestBot,
            [profileField]: resolvedProfiles,
          },
          { preserveUninitializedAdmins: true },
        )
      }
    }
    return result
  }

  private async resolveNewBotRuntimeDefaults(rawBody: Record<string, unknown>) {
    const workspaceName =
      typeof rawBody.workspaceName === 'string' ? rawBody.workspaceName.trim() : ''
    const defaultWorkingDir =
      (typeof rawBody.defaultWorkingDir === 'string' && rawBody.defaultWorkingDir.trim()) || '~'
    assertExistingWorkingDirectory(defaultWorkingDir)
    const availableRuntimes = await this.host.runtimes.list().catch(() => [])
    const healthyRuntimes = availableRuntimes.filter((r) => !r.broken)
    const availableRuntimeIds = healthyRuntimes.map((r) => r.id)
    const requestedPreset =
      typeof rawBody.agentPreset === 'string' ? rawBody.agentPreset.trim() : ''
    const preferredRuntime = healthyRuntimes.find(
      (r) => r.id === DEFAULT_NEW_BOT_PREFERRED_RUNTIME.agentPreset,
    )
    let agentPreset = requestedPreset
    if (!agentPreset) {
      agentPreset =
        preferredRuntime?.id ??
        healthyRuntimes.find((r) => r.isDefault)?.id ??
        healthyRuntimes[0]?.id ??
        availableRuntimes.find((r) => r.isDefault)?.id ??
        availableRuntimes[0]?.id ??
        'standard'
    }
    const runtimeProfileId =
      typeof rawBody.runtimeProfileId === 'string' && rawBody.runtimeProfileId.trim()
        ? rawBody.runtimeProfileId.trim()
        : undefined
    const requestedModel =
      typeof rawBody.model === 'string' && rawBody.model.trim() ? rawBody.model.trim() : undefined
    const requestedEffort =
      typeof rawBody.reasoningEffort === 'string' && rawBody.reasoningEffort.trim()
        ? rawBody.reasoningEffort.trim()
        : undefined
    const usePreferredDefaults =
      !requestedPreset &&
      agentPreset === DEFAULT_NEW_BOT_PREFERRED_RUNTIME.agentPreset
    const model =
      requestedModel ??
      (usePreferredDefaults ? DEFAULT_NEW_BOT_PREFERRED_RUNTIME.model : undefined)
    const reasoningEffort =
      requestedEffort ??
      (usePreferredDefaults ? DEFAULT_NEW_BOT_PREFERRED_RUNTIME.reasoningEffort : undefined)
    return {
      availableRuntimeIds,
      defaultWorkingDir,
      workspaceName,
      agentPreset,
      ...(runtimeProfileId ? { runtimeProfileId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
  }

  /**
   * Handles real-time `im.chat.member.bot.added_v1` events: optionally enables
   * the newly joined group by default and sends a concise greeting message.
   * Deduplicated by event_id + per-chat cooldown so WS retries never double-greet.
   */
  async handleBotAddedToChat(
    botId: string,
    transport: LarkBotTransport,
    event: BotAddedToChatEvent,
  ): Promise<{ readonly enabled: boolean; readonly greeted: boolean }> {
    if (this.host.isDisposed() || this.host.isDraining?.()) {
      return { enabled: false, greeted: false }
    }
    if (!this.isActiveTransport(botId, transport)) {
      return { enabled: false, greeted: false }
    }
    const chatId = event.chatId.trim()
    if (!chatId) return { enabled: false, greeted: false }

    const bot = this.host.store.getBot(botId)
    if (!bot || !bot.enabled) return { enabled: false, greeted: false }

    const nowMs = Date.now()
    this.pruneBotAddedDedup(nowMs)
    if (event.eventId) {
      const evKey = `${bot.id}:${event.eventId}`
      const seenAt = this.handledBotAddedEvents.get(evKey)
      if (seenAt !== undefined && nowMs - seenAt < BOT_ADDED_EVENT_DEDUP_TTL_MS) {
        return { enabled: false, greeted: false }
      }
      this.handledBotAddedEvents.set(evKey, nowMs)
    }
    const chatDedupKey = `${bot.id}:${chatId}`
    const recentChatAt = this.recentBotAddedChats.get(chatDedupKey)
    if (recentChatAt !== undefined && nowMs - recentChatAt < BOT_ADDED_CHAT_COOLDOWN_MS) {
      return { enabled: false, greeted: false }
    }
    this.recentBotAddedChats.set(chatDedupKey, nowMs)

    const existingGroup = this.host.store.getGroup(bot.id, chatId)
    const chatName =
      event.chatName?.trim() ||
      existingGroup?.chatName?.trim() ||
      this.host.store.resolveChatName(bot.id, chatId) ||
      ''

    let enabledNow = false
    let effectiveGroup = existingGroup
    if (bot.autoEnableNewGroup !== false) {
      if (!existingGroup) {
        effectiveGroup = this.host.store.upsertGroup({
          botId: bot.id,
          chatId,
          ...(chatName ? { chatName } : {}),
          enabled: true,
        })
        enabledNow = true
      } else if (!existingGroup.enabled) {
        effectiveGroup = this.host.store.upsertGroup({
          ...existingGroup,
          ...(chatName && !existingGroup.chatName ? { chatName } : {}),
          enabled: true,
        })
        enabledNow = true
      }
      if (enabledNow) {
        await this.host.workspaces.syncGroup(bot.id, chatId).catch(() => {})
      }
    }

    const groupActive = isGroupEnabled(bot, effectiveGroup)
    let greeted = false
    let greetError: string | undefined
    if (bot.newGroupGreetingEnabled !== false && groupActive) {
      const greetingText = buildNewGroupGreetingText(bot, { ...(chatName ? { chatName } : {}) })
      try {
        await transport.sendReply({
          chatId,
          replyMode: 'chat',
          text: greetingText,
        })
        greeted = true
      } catch (err) {
        greetError = err instanceof Error ? err.message : String(err)
        this.host.ctx.logger.warn(
          `[workmate][bot=${bot.id}] failed to greet new group "${chatName || chatId}": ${greetError}`,
        )
      }
    }

    const displayChat = chatName || chatId
    if (greetError) {
      this.host.store.recordEvent({
        botId: bot.id,
        chatId,
        kind: 'error',
        summary: `加入新群「${displayChat}」${enabledNow ? '已默认启用，但' : ''}发送打招呼失败：${greetError}`,
      })
    } else if (enabledNow || greeted) {
      const actions: string[] = []
      if (enabledNow) actions.push('已默认启用')
      if (greeted) actions.push('已发送打招呼消息')
      this.host.store.recordEvent({
        botId: bot.id,
        chatId,
        kind: 'lifecycle',
        summary: `已加入新群「${displayChat}」（${actions.join('，')}）`,
      })
    }

    return { enabled: enabledNow, greeted }
  }

  private pruneBotAddedDedup(nowMs: number): void {
    for (const [k, ts] of this.handledBotAddedEvents) {
      if (nowMs - ts >= BOT_ADDED_EVENT_DEDUP_TTL_MS) this.handledBotAddedEvents.delete(k)
    }
    while (this.handledBotAddedEvents.size > MAX_BOT_ADDED_DEDUP_ENTRIES) {
      const oldest = this.handledBotAddedEvents.keys().next().value
      if (oldest === undefined) break
      this.handledBotAddedEvents.delete(oldest)
    }
    for (const [k, ts] of this.recentBotAddedChats) {
      if (nowMs - ts >= BOT_ADDED_CHAT_COOLDOWN_MS) this.recentBotAddedChats.delete(k)
    }
    while (this.recentBotAddedChats.size > MAX_BOT_ADDED_DEDUP_ENTRIES) {
      const oldest = this.recentBotAddedChats.keys().next().value
      if (oldest === undefined) break
      this.recentBotAddedChats.delete(oldest)
    }
  }

  private allocateUniqueBotId(baseId: string, larkAppId: string): string {
    let finalId = baseId
    let suffix = 2
    while (
      this.host.store.getBot(finalId) &&
      this.host.store.getBot(finalId)?.larkAppId !== larkAppId
    ) {
      finalId = `${baseId}-${suffix}`
      suffix += 1
    }
    return finalId
  }
}
