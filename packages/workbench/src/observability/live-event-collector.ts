import { randomUUID } from 'node:crypto'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { resolveEffectiveAgentRuntime } from '@workmate/channel-lark'
import {
  extractMessageSource,
  extractModelSelectionFromEvent,
  extractOriginFromSessionEvent,
  extractSenderFromUserMessageEvent,
  isToolResultErrorEventData,
  normalizeTokenUsage,
  readHeaderAgentPreset,
  SessionStepReplayCollector,
  type ExtractedTurnSender,
  type SessionStepAttribution,
} from '../observability-event-parsers.js'
import type { LarkBridgeStore } from '../store.js'

const MAX_MODEL_CACHE_SESSIONS = 1000
export const MAX_SENDER_TURNS_PER_SESSION = 256

export type SessionAttribution = SessionStepAttribution

interface SessionModelState {
  provider: string
  model: string
}

export interface SessionSenderState {
  currentTurn?: number
  latest: ExtractedTurnSender | null
  hasObservedUserMessage: boolean
  readonly byTurn: Map<number, ExtractedTurnSender | null>
}

export interface LiveEventCollectorDeps {
  readonly store: LarkBridgeStore
  readonly isDisposed: () => boolean
  readonly getCachedUserProfile?: (
    botId: string,
    openId: string,
  ) =>
    | {
        readonly openId: string
        readonly unionId?: string
        readonly name?: string
        readonly avatarUrl?: string
      }
    | undefined
  readonly syncGroupMemberProfiles?: (botId: string, chatId: string) => Promise<number>
}

/**
 * Captures live `session/event` streams, maintains bounded per-session sender/model/preset
 * attribution caches, replays missed early steps before advancing watermarks, and persists
 * sender profiles for observability queries.
 */
export class ObservabilityLiveEventCollector {
  private readonly sessionModels = new Map<string, SessionModelState>()
  private readonly sessionPresets = new Map<string, string>()
  readonly sessionSenders = new Map<string, SessionSenderState>()
  private readonly sessionAttrCache = new Map<string, SessionAttribution | null>()
  private readonly liveCatchupChecked = new Set<string>()

  constructor(private readonly deps: LiveEventCollectorDeps) {}

  /**
   * Records a smart-triage evaluation result directly with its exact LLM TokenUsage,
   * avoiding any double-counting with background session persistence backfill.
   */
  recordTriageEvaluation(input: {
    readonly botId: string
    readonly chatId: string
    readonly chatType?: 'group' | 'p2p'
    readonly triageSessionId?: string
    readonly traceId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
    readonly senderName?: string
    readonly senderType?: 'user' | 'bot'
    readonly listenerName?: string
    readonly action: 'silent' | 'quick_reply' | 'handoff'
    readonly fallback?: boolean
    readonly errorCode?: string
    readonly provider?: string
    readonly model?: string
    readonly durationMs: number
    readonly usage?: TokenUsage
    readonly timestampMs?: number
  }): void {
    const id = input.triageSessionId
      ? `triage:${input.triageSessionId}`
      : `triage_trace:${input.traceId || randomUUID()}`
    const tokens = normalizeTokenUsage(input.usage)
    const now = input.timestampMs ?? Date.now()
    const openId = input.senderOpenId?.trim() || ''
    const cached = openId ? this.deps.getCachedUserProfile?.(input.botId, openId) : undefined
    const unionId = input.senderUnionId?.trim() || cached?.unionId?.trim() || ''
    const senderName = input.senderName?.trim() || cached?.name?.trim() || ''
    const senderId = unionId || openId
    const senderType: 'user' | 'bot' | undefined =
      senderId || senderName ? (input.senderType === 'bot' ? 'bot' : 'user') : undefined
    if (openId && (unionId || senderName || cached?.avatarUrl)) {
      this.deps.store.upsertSenderProfile({
        botId: input.botId,
        openId,
        ...(unionId ? { unionId } : {}),
        ...(senderName ? { name: senderName } : {}),
        ...(cached?.avatarUrl ? { avatarUrl: cached.avatarUrl } : {}),
        ...(senderType ? { senderType } : {}),
        updatedAtMs: now,
      })
    }
    this.deps.store.recordUsageEvent({
      id,
      timestampMs: now,
      recordKind: 'triage',
      botId: input.botId,
      chatId: input.chatId,
      chatType: input.chatType ?? 'group',
      ...(input.triageSessionId ? { sessionId: input.triageSessionId } : {}),
      ...(senderId ? { senderId } : {}),
      ...(senderName ? { senderName } : {}),
      ...(senderType ? { senderType } : {}),
      trigger: 'triage',
      ...(input.listenerName ? { listenerName: input.listenerName } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      outcome: input.fallback ? 'fallback' : input.action,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      latencyMs: input.durationMs,
      ...tokens,
    })
    if (input.triageSessionId) {
      // Mark high watermark so historical persistence backfill will not double-count triage steps.
      this.deps.store.observabilityRepo.setSessionWatermark(
        input.triageSessionId,
        Number.MAX_SAFE_INTEGER,
        now,
      )
    }
  }

  handleLiveSessionEvent(session: Session, event: SessionEvent): void {
    const sid = String(session.id)
    if (event.type === 'turn/start') {
      const turn = Number((event.data as { turn?: unknown } | undefined)?.turn)
      if (Number.isFinite(turn)) {
        const state = this.getOrCreateSessionSenderState(sid)
        state.currentTurn = turn
      }
      return
    }
    if (event.type === 'user/message') {
      this.recordUserMessageSender(sid, session, event)
      return
    }

    const metaUpdate = extractModelSelectionFromEvent(event)
    if (metaUpdate) {
      if (metaUpdate.agentPreset) {
        this.rememberSessionPreset(sid, metaUpdate.agentPreset)
      }
      if (metaUpdate.provider || metaUpdate.model) {
        const prev = this.sessionModels.get(sid)
        this.rememberSessionModel(
          sid,
          metaUpdate.provider || prev?.provider || '',
          metaUpdate.model || prev?.model || '',
        )
      }
      return
    }

    if (event.type === 'assistant/message') {
      this.recordAssistantStep(sid, session, event)
      return
    }

    if (event.type === 'tool/result') {
      this.recordToolResultError(sid, session, event)
    }
  }

  persistExtractedSenderProfile(
    botId: string,
    sender: ExtractedTurnSender,
    timestampMs?: number,
  ): void {
    if (!sender.openId) return
    const cached = this.deps.getCachedUserProfile?.(botId, sender.openId)
    const unionId = sender.unionId || cached?.unionId || ''
    const name = sender.senderName || cached?.name || ''
    const avatarUrl = cached?.avatarUrl || ''
    if (!unionId && !name && !avatarUrl && sender.senderType === 'user') return
    this.deps.store.upsertSenderProfile({
      botId,
      openId: sender.openId,
      ...(unionId ? { unionId } : {}),
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      senderType: sender.senderType,
      ...(typeof timestampMs === 'number' && Number.isFinite(timestampMs)
        ? { updatedAtMs: timestampMs }
        : {}),
    })
  }

  resolveSessionAttribution(
    sessionId: string,
    liveSession?: Session,
  ): SessionAttribution | null {
    const cached = this.sessionAttrCache.get(sessionId)
    if (cached !== undefined) return cached

    let found: SessionAttribution | null = null
    const headerPreset = readHeaderAgentPreset(liveSession?.header)

    const binding = this.deps.store.getBindingBySessionId(sessionId)
    if (binding) {
      found = {
        botId: binding.botId,
        chatId: binding.chatId,
        chatType:
          binding.chatType === 'p2p' || binding.trigger === 'p2p' ? 'p2p' : 'group',
        trigger: binding.trigger || 'mention',
        agentPreset: headerPreset || binding.agentPreset || '',
        ...(binding.model ? { model: binding.model } : {}),
      }
    }

    if (!found) {
      const ms = this.deps.store.getManagedSession(sessionId)
      if (ms) {
        const bot = this.deps.store.getBot(ms.botId)
        const group =
          bot && ms.chatId && ms.trigger !== 'p2p' && !ms.chatId.startsWith('dream:')
            ? (typeof this.deps.store.getEffectiveGroup === 'function'
                ? this.deps.store.getEffectiveGroup(bot.id, ms.chatId)
                : this.deps.store.getGroup(bot.id, ms.chatId))
            : undefined
        const effective = bot ? resolveEffectiveAgentRuntime(bot, group) : undefined
        found = {
          botId: ms.botId,
          chatId: ms.chatId,
          chatType:
            ms.trigger === 'p2p'
              ? 'p2p'
              : ms.chatId.startsWith('dream:')
                ? 'internal'
                : 'group',
          trigger: ms.trigger || 'mention',
          agentPreset: headerPreset || effective?.agentPreset || bot?.agentPreset || '',
          ...(effective?.model
            ? { model: effective.model }
            : bot?.model
              ? { model: bot.model }
              : {}),
        }
      }
    }

    if (!found && liveSession && typeof liveSession.snapshotEvents === 'function') {
      let origin = null
      for (const ev of liveSession.snapshotEvents()) {
        origin = extractOriginFromSessionEvent(ev)
        if (origin) break
      }
      if (origin?.botId) {
        const bot = this.deps.store.getBot(origin.botId)
        const group =
          bot && origin.chatId && origin.chatType !== 'p2p' && !origin.chatId.startsWith('dream:')
            ? (typeof this.deps.store.getEffectiveGroup === 'function'
                ? this.deps.store.getEffectiveGroup(bot.id, origin.chatId)
                : this.deps.store.getGroup(bot.id, origin.chatId))
            : undefined
        const effective = bot ? resolveEffectiveAgentRuntime(bot, group) : undefined
        found = {
          botId: origin.botId,
          chatId: origin.chatId ?? '',
          chatType:
            origin.chatType === 'p2p' || origin.trigger === 'p2p'
              ? 'p2p'
              : origin.chatId?.startsWith('dream:')
                ? 'internal'
                : 'group',
          trigger: origin.trigger || 'mention',
          agentPreset: headerPreset || effective?.agentPreset || bot?.agentPreset || '',
          ...(effective?.model
            ? { model: effective.model }
            : bot?.model
              ? { model: bot.model }
              : {}),
        }
      }
    }

    if (found && found.agentPreset) {
      this.cacheSessionAttr(sessionId, found)
    }
    return found
  }

  async hydrateSenderProfilesForChats(
    chats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>,
    options: { readonly maxChats?: number; readonly timeoutMs?: number } = {},
  ): Promise<number> {
    const syncFn = this.deps.syncGroupMemberProfiles
    if (!syncFn || chats.length === 0 || this.deps.isDisposed()) return 0
    const targets = chats.slice(0, Math.max(1, options.maxChats ?? 6))
    const runAll = Promise.all(
      targets.map((c) => syncFn(c.botId, c.chatId).catch(() => 0)),
    ).then((counts) => counts.reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0))

    const timeoutMs = options.timeoutMs
    if (typeof timeoutMs !== 'number' || timeoutMs <= 0) {
      return runAll
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        runAll,
        new Promise<number>((resolve) => {
          timer = setTimeout(() => resolve(0), timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private recordUserMessageSender(sid: string, session: Session, event: SessionEvent): void {
    const state = this.getOrCreateSessionSenderState(sid)
    const extracted = extractSenderFromUserMessageEvent(event)
    state.latest = extracted
    state.hasObservedUserMessage = true
    const rawTurn = (event.data as { turn?: unknown } | undefined)?.turn
    const turn =
      typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : state.currentTurn
    if (turn !== undefined) {
      this.recordSessionTurnSender(state, turn, extracted)
    }
    if (extracted?.openId) {
      const attr = this.resolveSessionAttribution(sid, session)
      if (attr) {
        this.persistExtractedSenderProfile(attr.botId, extracted, event.time)
      }
    }
  }

  private recordAssistantStep(sid: string, session: Session, event: SessionEvent): void {
    const attr = this.resolveSessionAttribution(sid, session)
    if (!attr) return
    const data = event.data as {
      turn?: number
      usage?: TokenUsage
      message?: {
        content?: readonly { type?: string }[]
        source?: { provider?: unknown; model?: unknown }
      }
    }
    const toolCalls = (data.message?.content ?? []).filter((b) => b?.type === 'tool-call').length
    const tokens = normalizeTokenUsage(data.usage)
    if (tokens.totalTokens === 0 && toolCalls === 0) return

    const msgSource = extractMessageSource(data)
    const modelState = this.resolveLiveSessionModel(sid, session)
    const resolvedProvider = msgSource.provider || modelState?.provider || ''
    const resolvedModel = msgSource.model || modelState?.model || attr.model || ''
    if (msgSource.provider || msgSource.model) {
      this.rememberSessionModel(sid, resolvedProvider, resolvedModel)
    }
    const resolvedPreset =
      this.sessionPresets.get(sid) || readHeaderAgentPreset(session.header) || attr.agentPreset
    const resolvedSender = this.resolveLiveSessionSender(sid, attr.botId, data.turn, session)
    const seq = Number(event.seq ?? 0)
    const ts = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now()
    this.catchUpEarlierLiveSessionSteps(sid, session, attr, seq)
    this.deps.store.recordUsageEvent({
      id: `step:${sid}:${seq}`,
      timestampMs: ts,
      recordKind: 'llm_step',
      botId: attr.botId,
      chatId: attr.chatId,
      chatType: attr.chatType,
      sessionId: sid,
      ...(resolvedSender?.senderId ? { senderId: resolvedSender.senderId } : {}),
      ...(resolvedSender?.senderName ? { senderName: resolvedSender.senderName } : {}),
      ...(resolvedSender ? { senderType: resolvedSender.senderType } : {}),
      trigger: attr.trigger,
      agentPreset: resolvedPreset,
      provider: resolvedProvider,
      model: resolvedModel,
      outcome: 'completed',
      ...tokens,
      toolCalls,
    })
    this.deps.store.observabilityRepo.setSessionWatermark(sid, seq, ts)
  }

  private recordToolResultError(sid: string, session: Session, event: SessionEvent): void {
    const data = event.data as { turn?: number; name?: string }
    if (!isToolResultErrorEventData(data)) return
    const attr = this.resolveSessionAttribution(sid, session)
    if (!attr) return
    const modelState = this.resolveLiveSessionModel(sid, session)
    const resolvedPreset =
      this.sessionPresets.get(sid) || readHeaderAgentPreset(session.header) || attr.agentPreset
    const resolvedSender = this.resolveLiveSessionSender(sid, attr.botId, data.turn, session)
    const seq = Number(event.seq ?? 0)
    const ts = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now()
    this.catchUpEarlierLiveSessionSteps(sid, session, attr, seq)
    this.deps.store.recordUsageEvent({
      id: `toolerr:${sid}:${seq}`,
      timestampMs: ts,
      recordKind: 'llm_step',
      botId: attr.botId,
      chatId: attr.chatId,
      chatType: attr.chatType,
      sessionId: sid,
      ...(resolvedSender?.senderId ? { senderId: resolvedSender.senderId } : {}),
      ...(resolvedSender?.senderName ? { senderName: resolvedSender.senderName } : {}),
      ...(resolvedSender ? { senderType: resolvedSender.senderType } : {}),
      trigger: attr.trigger,
      agentPreset: resolvedPreset,
      provider: modelState?.provider ?? '',
      model: modelState?.model || attr.model || '',
      outcome: 'completed',
      errorCode: 'tool_error',
      toolErrors: 1,
    })
    this.deps.store.observabilityRepo.setSessionWatermark(sid, seq, ts)
  }

  private recordSessionTurnSender(
    state: SessionSenderState,
    turn: number,
    sender: ExtractedTurnSender | null,
  ): void {
    if (state.byTurn.has(turn)) {
      state.byTurn.delete(turn)
    }
    state.byTurn.set(turn, sender)
    while (state.byTurn.size > MAX_SENDER_TURNS_PER_SESSION) {
      const oldestTurn = state.byTurn.keys().next().value
      if (oldestTurn === undefined) break
      state.byTurn.delete(oldestTurn)
    }
  }

  private getOrCreateSessionSenderState(sessionId: string): SessionSenderState {
    let state = this.sessionSenders.get(sessionId)
    if (state) {
      this.sessionSenders.delete(sessionId)
      this.sessionSenders.set(sessionId, state)
      return state
    }
    state = { latest: null, hasObservedUserMessage: false, byTurn: new Map() }
    this.sessionSenders.set(sessionId, state)
    while (this.sessionSenders.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionSenders.keys().next().value
      if (!oldest) break
      this.sessionSenders.delete(oldest)
    }
    return state
  }

  private enrichExtractedSender(
    botId: string,
    sender: ExtractedTurnSender | null,
  ): ExtractedTurnSender | null {
    if (!sender) return null
    if (!sender.openId) return sender
    const cached = this.deps.getCachedUserProfile?.(botId, sender.openId)
    if (!cached) return sender
    const unionId = sender.unionId || cached.unionId || ''
    const senderName = sender.senderName || cached.name || ''
    return {
      openId: sender.openId,
      unionId,
      senderId: unionId || sender.openId,
      senderName,
      senderType: sender.senderType,
    }
  }

  private resolveLiveSessionSender(
    sessionId: string,
    botId: string,
    turn: number | undefined,
    liveSession?: Session,
  ): ExtractedTurnSender | null {
    const cached = this.sessionSenders.get(sessionId)
    if (cached) {
      if (turn !== undefined && cached.byTurn.has(turn)) {
        return this.enrichExtractedSender(botId, cached.byTurn.get(turn) ?? null)
      }
      if (cached.hasObservedUserMessage) {
        return this.enrichExtractedSender(botId, cached.latest)
      }
    }
    if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return null
    const events = liveSession.snapshotEvents()
    const state = this.getOrCreateSessionSenderState(sessionId)
    let curTurn: number | undefined
    for (const ev of events) {
      if (ev.type === 'turn/start') {
        const t = Number((ev.data as { turn?: unknown } | undefined)?.turn)
        if (Number.isFinite(t)) curTurn = t
      } else if (ev.type === 'user/message') {
        const extracted = extractSenderFromUserMessageEvent(ev)
        state.latest = extracted
        state.hasObservedUserMessage = true
        const rawTurn = (ev.data as { turn?: unknown } | undefined)?.turn
        const effectiveTurn =
          typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : curTurn
        if (effectiveTurn !== undefined) {
          this.recordSessionTurnSender(state, effectiveTurn, extracted)
        }
      }
    }
    if (turn !== undefined && state.byTurn.has(turn)) {
      return this.enrichExtractedSender(botId, state.byTurn.get(turn) ?? null)
    }
    return this.enrichExtractedSender(botId, state.latest)
  }

  private rememberSessionModel(sessionId: string, provider: string, model: string): void {
    this.sessionModels.delete(sessionId)
    this.sessionModels.set(sessionId, { provider, model })
    while (this.sessionModels.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionModels.keys().next().value
      if (!oldest) break
      this.sessionModels.delete(oldest)
    }
  }

  private rememberSessionPreset(sessionId: string, preset: string): void {
    const clean = preset.trim()
    if (!clean) return
    this.sessionPresets.delete(sessionId)
    this.sessionPresets.set(sessionId, clean)
    while (this.sessionPresets.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionPresets.keys().next().value
      if (!oldest) break
      this.sessionPresets.delete(oldest)
    }
  }

  private resolveLiveSessionModel(
    sessionId: string,
    liveSession?: Session,
  ): SessionModelState | undefined {
    const cached = this.sessionModels.get(sessionId)
    if (cached?.model) return cached
    if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return cached
    const events = liveSession.snapshotEvents()
    let provider = cached?.provider ?? ''
    let model = cached?.model ?? ''
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      if (ev.type === 'assistant/message') {
        const src = extractMessageSource(ev.data)
        if (!provider && src.provider) provider = src.provider
        if (!model && src.model) model = src.model
      } else {
        const meta = extractModelSelectionFromEvent(ev)
        if (meta) {
          if (!provider && meta.provider) provider = meta.provider
          if (!model && meta.model) model = meta.model
          if (meta.agentPreset && !this.sessionPresets.has(sessionId)) {
            this.rememberSessionPreset(sessionId, meta.agentPreset)
          }
        }
      }
      if (provider && model) break
    }
    if (provider || model) {
      this.rememberSessionModel(sessionId, provider, model)
      return { provider, model }
    }
    return cached
  }

  /**
   * Guards against permanently losing earlier turns when a session only receives
   * attribution mid-lifecycle (e.g. scheduled/proactive turns registered after Turn 1):
   * before advancing the watermark on the first observed live step, catch up any
   * unrecorded earlier steps already present in the live session log.
   */
  private catchUpEarlierLiveSessionSteps(
    sessionId: string,
    liveSession: Session,
    attr: SessionAttribution,
    currentSeq: number,
  ): void {
    if (this.liveCatchupChecked.has(sessionId)) return
    this.liveCatchupChecked.add(sessionId)
    while (this.liveCatchupChecked.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.liveCatchupChecked.values().next().value
      if (!oldest) break
      this.liveCatchupChecked.delete(oldest)
    }
    if (currentSeq <= 0 || typeof liveSession.snapshotEvents !== 'function') return
    const prevWatermark = this.deps.store.observabilityRepo.getSessionWatermark(sessionId)
    if (prevWatermark >= currentSeq - 1) return

    const events = liveSession.snapshotEvents()
    const collector = new SessionStepReplayCollector({
      sessionId,
      attr,
      headerAgentPreset: readHeaderAgentPreset(liveSession.header),
      minExclusiveSeq: prevWatermark,
      maxExclusiveSeq: currentSeq,
      onObservedSender: (sender, timeMs) =>
        this.persistExtractedSenderProfile(attr.botId, sender, timeMs),
      enrichSender: (sender) => this.enrichExtractedSender(attr.botId, sender),
    })
    for (let i = 0; i < events.length; i += 1) {
      if (!collector.feed(events[i]!, i)) break
    }
    if (collector.batch.length > 0) {
      this.deps.store.recordUsageEventsBatch(collector.batch)
    }
  }

  private cacheSessionAttr(sessionId: string, attr: SessionAttribution | null): void {
    this.sessionAttrCache.delete(sessionId)
    this.sessionAttrCache.set(sessionId, attr)
    while (this.sessionAttrCache.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionAttrCache.keys().next().value
      if (!oldest) break
      this.sessionAttrCache.delete(oldest)
    }
  }
}
