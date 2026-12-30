import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  type InboundLarkMessage,
  type LarkBotTransport,
  type SendLarkProactiveOptions,
  type SendLarkReplyOptions,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import { AgentToolFacade } from '../src/agent-tool-facade.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { LocalPeerBus } from '../src/peer/local-bus.js'
import type { PeerCollabOriginHuman, PendingPeerHandoff } from '../src/peer/types.js'
import {
  ScheduleNotifier,
  type HostScheduleService,
  type ScheduleEntryLike,
  type SentScheduleMessageRef,
} from '../src/schedule-notifier.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-sched-collab-'))
  tempDirs.push(dir)
  return dir
}

function makeBot(id: string, name: string, appId: string) {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId: appId,
    larkAppSecret: `sec_${id}`,
    defaultWorkingDir: tmpdir(),
    groupAccessMode: 'all_joined',
    role: { enabled: true, name: `${name}角色`, systemPrompt: '' },
  })
}

function makeScheduleFramingMessage(scheduleId: string, prompt = '执行定时巡检'): UserMessage {
  return {
    id: `msg_${scheduleId}`,
    role: 'user',
    source: { kind: 'schedule' },
    content: [
      {
        type: 'text',
        text: [
          '[SCHEDULE REMINDER]',
          `schedule_id_json: ${JSON.stringify(scheduleId)}`,
          'occurrence_at: 2026-11-23T01:00:00.000Z',
          `reminder_prompt_json: ${JSON.stringify(prompt)}`,
        ].join('\n'),
      },
    ],
  } as unknown as UserMessage
}

function createFakeEventBus(entries: ScheduleEntryLike[]) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }
  const scheduleService: HostScheduleService = {
    catalog: async () => entries,
    view: async ({ id }) => entries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
    run: vi.fn(async ({ id }) => entries.find((e) => e.id === id) ?? { code: 'schedule_not_found' }),
  }
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const ctx = {
    logger,
    sessions: { get: () => undefined },
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((item) => item !== fn),
        )
      }
    },
    get(name: string) {
      if (name === 'schedule') return scheduleService
      return undefined
    },
  } as unknown as Context
  return { ctx, emit, listeners, logger }
}

function createCollabHarness(options?: {
  readonly entries?: ScheduleEntryLike[]
  readonly sendReplyResult?: SendLarkReplyResult
  readonly sendReplyError?: Error
  readonly remoteConnected?: boolean
  readonly resolveAutomationOriginHuman?: (sessionId: string) => PeerCollabOriginHuman | undefined
  readonly findIdentityMember?: (
    unionIdOrSlug: string,
  ) => { readonly unionId: string; readonly displayName?: string; readonly status: 'active' | 'disabled' } | undefined
}) {
  const dir = makeTempDir()
  const store = new LarkBridgeStore(dir)
  const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
  const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
  const botC = store.upsertBot(makeBot('bot-c', 'Gamma', 'cli_c'))

  store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
    collab: {
      enabled: true,
      coordinatorOpenId: 'ou_alpha',
      maxHops: 6,
      peers: [
        {
          openId: 'ou_beta',
          larkAppId: 'cli_b',
          localBotId: 'bot-b',
          name: 'Beta',
          roleSummary: '负责编码实现与单测',
          allowHandoff: true,
          allowAsk: true,
        },
        {
          openId: 'ou_gamma',
          larkAppId: 'cli_g',
          localBotId: '',
          name: 'RemoteGamma',
          roleSummary: '负责跨机复核',
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    },
  })
  store.upsertGroup({
    botId: botB.id,
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
    collab: {
      enabled: true,
      coordinatorOpenId: 'ou_alpha',
      maxHops: 6,
      peers: [
        {
          openId: 'ou_alpha',
          larkAppId: 'cli_a',
          localBotId: 'bot-a',
          name: 'Alpha',
          roleSummary: '负责巡检统筹',
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    },
  })
  store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_plain',
    chatName: '普通通知群',
    enabled: true,
  })
  store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_ops',
    chatName: '值班广播群',
    enabled: true,
    collab: {
      enabled: true,
      coordinatorOpenId: 'ou_alpha',
      maxHops: 6,
      peers: [
        {
          openId: 'ou_beta',
          larkAppId: 'cli_b',
          localBotId: 'bot-b',
          name: 'Beta',
          roleSummary: '负责编码实现',
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    },
  })
  store.upsertGroup({
    botId: botC.id,
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
  })

  const sentReplies: SendLarkReplyOptions[] = []
  const sentProactive: SendLarkProactiveOptions[] = []
  const localInboundCalls: Array<{
    readonly botId: string
    readonly msg: InboundLarkMessage
    readonly opts?: { readonly localHandoffOriginHuman?: PeerCollabOriginHuman }
  }> = []
  const replacedBindings: Array<Record<string, unknown>> = []

  const transportA = {
    state: { botOpenId: 'ou_alpha', connected: true },
    sendReply: vi.fn(async (opts: SendLarkReplyOptions): Promise<SendLarkReplyResult> => {
      sentReplies.push(opts)
      if (options?.sendReplyError) throw options.sendReplyError
      return options?.sendReplyResult ?? { messageId: 'om_daily_card_1' }
    }),
    sendProactiveMessage: vi.fn(async (opts: SendLarkProactiveOptions) => {
      sentProactive.push(opts)
      return { messageId: `om_proactive_${sentProactive.length}` }
    }),
    uploadFileBuffer: vi.fn(async () => ({ fileKey: 'file_key_1' })),
    getCachedUserName: vi.fn(() => undefined),
  } as unknown as LarkBotTransport

  const transportB = {
    state: { botOpenId: 'ou_beta', connected: true },
    sendReply: vi.fn(async () => ({ messageId: 'om_beta_reply' })),
    sendProactiveMessage: vi.fn(async () => ({ messageId: 'om_beta_proactive' })),
  } as unknown as LarkBotTransport

  const connections = {
    listBotStatuses: vi.fn(() => [
      {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        name: 'Alpha',
        enabled: true,
        connected: true,
        botOpenId: 'ou_alpha',
        activeBindings: 0,
      },
      {
        botId: 'bot-b',
        larkAppId: 'cli_b',
        name: 'Beta',
        enabled: true,
        connected: options?.remoteConnected ?? true,
        botOpenId: 'ou_beta',
        activeBindings: 0,
      },
      {
        botId: 'bot-c',
        larkAppId: 'cli_c',
        name: 'Gamma',
        enabled: true,
        connected: true,
        botOpenId: 'ou_gamma_local',
        activeBindings: 0,
      },
    ]),
    getTransport: vi.fn((botId: string) => {
      if (botId === 'bot-a') return transportA
      if (botId === 'bot-b') return transportB
      return undefined
    }),
    transportFor: vi.fn((bot: { id: string }) => (bot.id === 'bot-b' ? transportB : transportA)),
  }

  const entries: ScheduleEntryLike[] = options?.entries ?? [
    {
      id: 'sched-collab',
      kind: 'daily',
      title: '每日架构巡检',
      prompt: '检查仓库质量与性能回归',
      status: 'active',
      scheduledAt: '2026-11-23T01:00:00.000Z',
      time: '09:00:00',
      target: { kind: 'new', create: { cwd: tmpdir() } },
      involvedSessionIds: [],
    },
  ]

  const bus = createFakeEventBus(entries)
  const inbound = {
    getExecutingTurnContext: vi.fn(() => undefined),
    markSessionTurnSilent: vi.fn(() => ({ matched: false, allowSilent: false })),
    stagePendingHandoff: vi.fn(() => ({ matched: false, finalRoundBlocked: false })),
    beginImmediateHandoff: vi.fn(),
    isSessionInFinalCollabRound: vi.fn(() => false),
    handleInbound: vi.fn(
      async (
        botId: string,
        _transport: LarkBotTransport,
        msg: InboundLarkMessage,
        opts?: { readonly localHandoffOriginHuman?: PeerCollabOriginHuman },
      ) => {
        localInboundCalls.push({ botId, msg, ...(opts ? { opts } : {}) })
      },
    ),
  }
  const sessions = {
    replaceRouteBinding: vi.fn(async (binding: Record<string, unknown>, deliveredMessageId?: string) => {
      replacedBindings.push(binding)
      store.upsertBinding(binding as never, deliveredMessageId)
    }),
  }

  let notifier!: ScheduleNotifier
  let facade!: AgentToolFacade

  const peerCollab = new PeerCollabService({
    ctx: bus.ctx,
    store,
    connections: connections as never,
    getFacade: () => facade,
    getInbound: () => inbound as never,
    getSchedules: () => notifier,
  })

  const localBus = new LocalPeerBus({
    ctx: bus.ctx,
    store,
    connections: connections as never,
    sessions: sessions as never,
    shutdownSignal: new AbortController().signal,
    getFacade: () => facade,
    getInbound: () => inbound as never,
    getCollabService: () => peerCollab,
    ...(options?.resolveAutomationOriginHuman
      ? { resolveAutomationOriginHuman: options.resolveAutomationOriginHuman }
      : {}),
  })
  peerCollab.attachLocalBus(localBus)

  facade = new AgentToolFacade({
    ctx: bus.ctx,
    store,
    connections: connections as never,
    sessions: sessions as never,
    inbound: inbound as never,
    getSchedules: () => notifier,
    getReminders: () => ({ getActiveDreamingBotId: () => undefined }) as never,
    sessionWebUrl: (sid) => `http://127.0.0.1:3980/sessions/${sid}`,
  })

  const workspaces = {
    attachSession: vi.fn().mockResolvedValue(undefined),
    archiveSession: vi.fn().mockResolvedValue(true),
  } as unknown as WorkspaceGrouping

  notifier = new ScheduleNotifier({
    ctx: bus.ctx,
    store,
    workspaces,
    peerCollab,
    ...(options?.findIdentityMember ? { findIdentityMember: options.findIdentityMember } : {}),
    getBotOpenId: (botId) => connections.getTransport(botId)?.state.botOpenId,
    sendScheduleMessage: (input) => facade.sendScheduleMessage(input),
  })
  notifier.start()

  return {
    dir,
    store,
    botA,
    botB,
    botC,
    entries,
    notifier,
    facade,
    peerCollab,
    localBus,
    inbound,
    workspaces,
    connections,
    transportA,
    transportB,
    sentReplies,
    sentProactive,
    localInboundCalls,
    replacedBindings,
    ...bus,
  }
}

describe('Schedule native multi-agent collaboration (<collab_peers> + Turn-End handoff)', () => {
  it('injects <collab_peers> on turn 1 only for single-bot single-group collab schedules and excludes p2p, broadcast, disabled collab, and session targets', async () => {
    const entries: ScheduleEntryLike[] = [
      {
        id: 'sched-group-collab',
        kind: 'daily',
        title: '群协作巡检',
        prompt: '巡检',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-p2p',
        kind: 'daily',
        title: '私聊巡检',
        prompt: '私聊汇报',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-p2p-inferred',
        kind: 'daily',
        title: '隐式私聊巡检',
        prompt: '隐式私聊汇报',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: ['sess-p2p-origin'],
      },
      {
        id: 'sched-multi-chat',
        kind: 'daily',
        title: '多群广播',
        prompt: '同步两群',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-multi-bot',
        kind: 'daily',
        title: '多伙伴广播',
        prompt: '同步双 bot',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-no-collab',
        kind: 'daily',
        title: '无协作群巡检',
        prompt: '普通群巡检',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-session-target',
        kind: 'daily',
        title: '复用会话巡检',
        prompt: '复用会话',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'session', sessionId: 'sess-existing' },
        involvedSessionIds: ['sess-existing'],
      },
    ]

    const h = createCollabHarness({ entries })
    try {
      h.store.upsertBinding({
        routeKey: 'cli_a:oc_p2p_inferred:p2p',
        botId: 'bot-a',
        botName: 'Alpha',
        larkAppId: 'cli_a',
        chatType: 'p2p',
        chatId: 'oc_p2p_inferred',
        userOpenId: 'ou_owner',
        userName: 'Alex',
        workspaceName: 'Alpha',
        sessionId: 'sess-p2p-origin',
        agentPreset: 'codex',
        workingDir: tmpdir(),
        trigger: 'p2p',
        createdAtMs: 1000,
        lastActivityMs: 1000,
      })

      h.store.upsertScheduleBinding({
        scheduleId: 'sched-group-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-p2p',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_direct', chatType: 'p2p', userOpenId: 'ou_owner' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-multi-chat',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-a', chatId: 'oc_ops' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-multi-bot',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-b', chatId: 'oc_team' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-no-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_plain' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-session-target',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })

      await h.notifier.refreshScheduleContextCache()

      const runEnrich = (sessionId: string, scheduleId: string) => {
        const enriched = h.notifier.enrichScheduleUserMessage(
          sessionId,
          makeScheduleFramingMessage(scheduleId),
        )
        return (enriched.content[0] as { text: string }).text
      }

      // 1. Single bot + single collab-enabled group chat: injects <collab_peers> on first turn
      const firstTurnText = runEnrich('sess-collab-1', 'sched-group-collab')
      expect(firstTurnText).toContain('<collab_peers role="coordinator" max_hops="6">')
      expect(firstTurnText).toContain('Beta（同机在线，支持 handoff / ask）：负责编码实现与单测')
      expect(firstTurnText).toContain('RemoteGamma（跨机飞书，支持 handoff）：负责跨机复核')
      expect(firstTurnText).toContain('workmate peer handoff')
      expect(firstTurnText).toContain('<schedule schedule_id="sched-group-collab"')

      // Second turn on the same session does NOT duplicate <collab_peers>
      const secondTurnText = runEnrich('sess-collab-1', 'sched-group-collab')
      expect(secondTurnText).not.toContain('<collab_peers')
      expect(secondTurnText).toContain('<schedule schedule_id="sched-group-collab"')

      // 2. Exclusions: explicit P2P, inferred P2P, multi-chat broadcast, multi-bot broadcast, collab disabled, session target
      expect(runEnrich('sess-p2p-1', 'sched-p2p')).not.toContain('<collab_peers')
      expect(runEnrich('sess-p2p-inf-1', 'sched-p2p-inferred')).not.toContain('<collab_peers')
      expect(runEnrich('sess-multi-chat-1', 'sched-multi-chat')).not.toContain('<collab_peers')
      expect(runEnrich('sess-multi-bot-1', 'sched-multi-bot')).not.toContain('<collab_peers')
      expect(runEnrich('sess-plain-1', 'sched-no-collab')).not.toContain('<collab_peers')
      expect(runEnrich('sess-reuse-1', 'sched-session-target')).not.toContain('<collab_peers')
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('stages handoff during an active scheduled turn, supports replacement & --context-file, enforces --immediate rules, and dispatches via LocalPeerBus anchored to the delivered schedule card', async () => {
    const resolvedOriginHuman: PeerCollabOriginHuman = {
      unionId: 'on_creator_union',
      name: 'Alex Chen',
    }
    const h = createCollabHarness({
      sendReplyResult: { messageId: 'om_daily_card_99' },
      resolveAutomationOriginHuman: (sid) =>
        sid === 'sess-sched-local' ? resolvedOriginHuman : undefined,
    })
    try {
      h.store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_alex_in_b',
        unionId: 'on_creator_union',
        name: 'Alex Chen',
        senderType: 'user',
      })
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      await h.notifier.refreshScheduleContextCache()

      const contextFile = join(h.dir, 'daily-analysis.md')
      writeFileSync(contextFile, '# 每日巡检明细\n异常项 A\n', 'utf8')

      // Simulate schedule turn lifecycle: enrich -> turn/start -> user/message
      const session = { id: 'sess-sched-local', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-23T01:00:00.000Z',
        deliveredAt: '2026-11-23T01:00:01.000Z',
        messageId: 'msg-sched-local-1',
        targetSessionId: 'sess-sched-local',
      }
      h.notifier.enrichScheduleUserMessage(
        'sess-sched-local',
        makeScheduleFramingMessage('sched-collab'),
        session,
      )
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-sched-local-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // 1. First staged handoff (local peer + --context-file): staged without immediate Feishu send
      const stage1 = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-sched-local',
        to: 'Beta',
        summary: '初版巡检结论，请跟进',
        artifacts: [{ kind: 'context_file', label: '巡检草稿', value: contextFile }],
        enforceCliScope: true,
      })
      expect(stage1).toMatchObject({
        staged: true,
        dispatched: false,
        mode: 'local',
        botId: 'bot-a',
        chatId: 'oc_team',
      })
      expect(stage1.replacedPrevious).toBeUndefined()
      expect(h.sentProactive).toHaveLength(0)

      // 2. Repeated handoff in the same turn replaces previous draft & notifies caller clearly
      const stage2 = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-sched-local',
        to: 'Beta',
        summary: '最终巡检结论：发现性能回退，请按方案排查并补测试',
        artifacts: [{ kind: 'context_file', label: '巡检报告', value: contextFile }],
        enforceCliScope: true,
      })
      expect(stage2).toMatchObject({
        staged: true,
        dispatched: false,
        mode: 'local',
        replacedPrevious: true,
      })
      expect(stage2.message).toContain('已替换本轮先前暂存的交棒请求')

      // 3. Explicit --immediate still rejects --context-file, and without --context-file sends immediately via Feishu
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-sched-local',
          to: 'Beta',
          summary: '立即发',
          artifacts: [{ kind: 'context_file', value: contextFile }],
          immediate: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'context_file_local_only', status: 400 })

      const immediateRes = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-sched-local',
        to: 'Beta',
        summary: '中途紧急同步',
        immediate: true,
        enforceCliScope: true,
      })
      expect(immediateRes).toMatchObject({
        staged: false,
        dispatched: true,
        mode: 'feishu',
      })
      expect(h.sentProactive).toHaveLength(1)
      expect(h.sentProactive[0]!.msgType).toBe('text')

      // 4. Complete scheduled turn -> card sent -> LocalPeerBus dispatches latest staged draft anchored to card
      h.emit('session/event', session, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '今日巡检完成：发现 1 项核心延迟回退。' }] },
        },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.localInboundCalls).toHaveLength(1)
      })
      // Schedule card delivered top-level and bound to om_daily_card_99
      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]).toMatchObject({ chatId: 'oc_team', replyMode: 'chat' })
      expect(h.store.getBinding('cli_a:oc_team:om_daily_card_99')).toMatchObject({
        sessionId: 'sess-sched-local', threadReplyConfirmed: true,
      })

      // Zero-tail LocalPeerBus delivery (no extra Feishu proactive message beyond the explicit --immediate above)
      expect(h.sentProactive).toHaveLength(1)
      const handoffCall = h.localInboundCalls[0]!
      expect(handoffCall.botId).toBe('bot-b')
      expect(handoffCall.msg).toMatchObject({
        chatId: 'oc_team',
        chatType: 'group',
        rootId: 'om_daily_card_99',
        parentId: 'om_daily_card_99',
        replyAnchorMessageId: 'om_daily_card_99',
        localBusSynthetic: true,
        senderOpenId: 'ou_alpha',
        senderType: 'bot',
      })
      expect(handoffCall.msg.text).toContain('最终巡检结论：发现性能回退，请按方案排查并补测试')
      expect(handoffCall.msg.text).not.toContain('初版巡检结论')
      expect(handoffCall.msg.text).toContain(`• 巡检报告：${contextFile}`)
      expect(handoffCall.msg.text).toContain('message_id="om_daily_card_99"')
      expect(handoffCall.opts?.localHandoffOriginHuman).toEqual({
        openId: 'ou_alex_in_b',
        name: 'Alex Chen',
        unionId: 'on_creator_union',
      })

      const collabEvents = h.store.listPeerCollabEvents({ chatId: 'oc_team', kind: 'handoff' })
      const localEv = collabEvents.find((e) => e.mode === 'local')
      expect(localEv).toMatchObject({
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        toOpenId: 'ou_beta',
        threadAnchor: 'om_daily_card_99',
        hopCount: 0,
        status: 'ok',
      })
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('falls back to Feishu native text @ thread reply anchored to schedule card (and strips context_file) for cross-host peers and local fallback', async () => {
    const h = createCollabHarness({
      sendReplyResult: { messageId: 'om_card_cross_1' },
      remoteConnected: false,
    })
    try {
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      await h.notifier.refreshScheduleContextCache()

      const session = { id: 'sess-sched-cross', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-23T01:00:00.000Z',
        deliveredAt: '2026-11-23T01:00:01.000Z',
        messageId: 'msg-sched-cross-1',
        targetSessionId: 'sess-sched-cross',
      }
      h.notifier.enrichScheduleUserMessage(
        'sess-sched-cross',
        makeScheduleFramingMessage('sched-collab'),
        session,
      )
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-sched-cross-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // Cross-host peer explicitly rejects --context-file at staging time
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-sched-cross',
          to: 'RemoteGamma',
          summary: '请跨机复核',
          artifacts: [{ kind: 'context_file', value: '/Users/demo/secret-plan.md' }],
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'context_file_local_only', status: 400 })

      // Cross-host peer without --context-file stages cleanly as mode='feishu' without immediate send
      const crossStaged = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-sched-cross',
        to: 'RemoteGamma',
        summary: '请跨机复核日报异常',
        artifacts: [{ kind: 'pr', value: 'https://github.com/org/repo/pull/77' }],
        enforceCliScope: true,
      })
      expect(crossStaged).toMatchObject({
        staged: true,
        dispatched: false,
        mode: 'feishu',
        target: { openId: 'ou_gamma', name: 'RemoteGamma' },
      })
      expect(h.sentProactive).toHaveLength(0)

      // Complete turn -> dispatches cross-host native Feishu text @ anchored in card thread
      h.emit('session/event', session, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '跨机巡检报告已生成。' }] },
        },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.sentProactive).toHaveLength(1)
      })
      expect(h.localInboundCalls).toHaveLength(0)
      expect(h.sentProactive[0]).toMatchObject({
        receiveIdType: 'chat_id',
        receiveId: 'oc_team',
        replyToMessageId: 'om_card_cross_1',
        replyInThread: true,
        msgType: 'text',
      })
      const crossPayload = JSON.parse(h.sentProactive[0]!.content) as { text: string }
      expect(crossPayload.text).toContain('<at user_id="ou_gamma">RemoteGamma</at> 请跨机复核日报异常')
      expect(crossPayload.text).toContain('https://github.com/org/repo/pull/77')

      // Turn 2: Even if a local handoff falls back to Feishu at Turn-End (e.g. target went offline after staging),
      // protocol layer MUST strip context_file and post native text @ in the card's thread.
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-23T01:05:00.000Z',
        deliveredAt: '2026-11-23T01:05:01.000Z',
        messageId: 'msg-sched-cross-2',
        targetSessionId: 'sess-sched-cross',
      }
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-sched-cross-2', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      const stagedDirect = h.notifier.stagePendingHandoff('sess-sched-cross', {
        botId: 'bot-a',
        chatId: 'oc_team',
        handoff: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '请复核跨机回退交棒',
          artifacts: [
            { kind: 'pr', value: 'https://github.com/org/repo/pull/88' },
            { kind: 'context_file', value: '/Users/demo/host-only.md' },
          ],
          files: [],
          stagedAtMs: Date.now(),
        },
      })
      expect(stagedDirect).toEqual({ status: 'staged' })

      h.emit('session/event', session, {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: { content: [{ type: 'text', text: '巡检报告已生成。' }] },
        },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.sentProactive).toHaveLength(2)
      })
      expect(h.localInboundCalls).toHaveLength(0)
      expect(h.sentProactive[1]).toMatchObject({
        receiveIdType: 'chat_id',
        receiveId: 'oc_team',
        replyToMessageId: 'om_card_cross_1',
        replyInThread: true,
        msgType: 'text',
      })
      const payload = JSON.parse(h.sentProactive[1]!.content) as { text: string }
      expect(payload.text).toContain('<at user_id="ou_beta">Beta</at> 请复核跨机回退交棒')
      expect(payload.text).toContain('https://github.com/org/repo/pull/88')
      expect(payload.text).not.toContain('host-only.md')
      expect(payload.text).not.toContain('本地上下文')
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('anchors Turn-End handoff to the existing thread root when deliveryMode is thread', async () => {
    const entries: ScheduleEntryLike[] = [
      {
        id: 'sched-thread',
        kind: 'after',
        title: '话题回访巡检',
        prompt: '在原话题回访状态',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: tmpdir() } },
        involvedSessionIds: ['sess-thread-origin'],
      },
    ]
    const h = createCollabHarness({
      entries,
      sendReplyResult: { messageId: 'om_thread_card_2', threadId: 'omt_orig_1' },
    })
    try {
      h.store.upsertBinding({
        routeKey: 'cli_a:oc_team:om_orig_root_1',
        botId: 'bot-a',
        botName: 'Alpha',
        larkAppId: 'cli_a',
        chatType: 'group',
        chatId: 'oc_team',
        chatName: '研发协作群',
        workspaceName: 'Alpha',
        sessionId: 'sess-thread-origin',
        agentPreset: 'codex',
        workingDir: h.dir,
        trigger: 'mention',
        createdAtMs: 1000,
        lastActivityMs: 1000,
      })
      await h.notifier.refreshScheduleContextCache()

      const session = { id: 'sess-sched-thread', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-23T01:00:00.000Z',
        deliveredAt: '2026-11-23T01:00:01.000Z',
        messageId: 'msg-sched-thread-1',
        targetSessionId: 'sess-sched-thread',
      }
      h.notifier.enrichScheduleUserMessage(
        'sess-sched-thread',
        makeScheduleFramingMessage('sched-thread'),
        session,
      )
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-sched-thread-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      const staged = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-sched-thread',
        to: 'Beta',
        summary: '原话题回访完成，请接力处理',
        enforceCliScope: true,
      })
      expect(staged.staged).toBe(true)

      h.emit('session/event', session, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '话题回访结论已出。' }] },
        },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.localInboundCalls).toHaveLength(1)
      })
      expect(h.sentReplies[0]).toMatchObject({
        chatId: 'oc_team',
        replyToMessageId: 'om_orig_root_1',
        replyMode: 'new-topic',
      })
      expect(h.localInboundCalls[0]!.msg).toMatchObject({
        rootId: 'om_orig_root_1',
        threadId: 'omt_orig_1',
        parentId: 'om_thread_card_2',
        replyAnchorMessageId: 'om_orig_root_1',
      })
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('prevents ghost handoffs on error, silent/empty output, non-workday skip, notifyOn=error_only, aborted turn, failed card delivery, and non-owner broadcast groups', async () => {
    const runScenario = async (scenario: {
      readonly binding?: {
        readonly targets?: readonly { botId: string; chatId: string }[]
        readonly notifyOn?: 'always' | 'non_empty' | 'error_only'
        readonly skipNonWorkdays?: boolean
      }
      readonly fakeDate?: Date
      readonly sendImpl?: (input: { chatId: string }) => Promise<SentScheduleMessageRef | void>
      readonly assistantText?: string
      readonly turnEndReason:
        | { readonly kind: 'complete' }
        | { readonly kind: 'error'; readonly error: { readonly message: string } }
        | { readonly kind: 'aborted' }
    }) => {
      if (scenario.fakeDate) {
        vi.useFakeTimers()
        vi.setSystemTime(scenario.fakeDate)
      }
      const dir = makeTempDir()
      const store = new LarkBridgeStore(dir)
      store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const entries: ScheduleEntryLike[] = [
        {
          id: 'sched-guard',
          kind: 'daily',
          title: '守卫巡检',
          prompt: '巡检',
          status: 'active',
          scheduledAt: '2026-11-23T01:00:00.000Z',
          target: { kind: 'new', create: { cwd: dir } },
          involvedSessionIds: [],
          lastDelivery: {
            scheduledAt: '2026-11-23T01:00:00.000Z',
            deliveredAt: '2026-11-23T01:00:01.000Z',
            messageId: 'msg-guard-1',
            targetSessionId: 'sess-guard',
          },
        },
      ]
      store.upsertScheduleBinding({
        scheduleId: 'sched-guard',
        enabled: true,
        targets: scenario.binding?.targets ?? [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: scenario.binding?.notifyOn ?? 'non_empty',
        ...(scenario.binding?.skipNonWorkdays ? { skipNonWorkdays: true } : {}),
      })
      const bus = createFakeEventBus(entries)
      const dispatchScheduledHandoff = vi.fn().mockResolvedValue(undefined)
      const sendScheduleMessage = vi.fn(
        scenario.sendImpl ?? (async () => ({ messageId: 'om_guard_card' })),
      )
      const notifier = new ScheduleNotifier({
        ctx: bus.ctx,
        store,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(true),
        } as unknown as WorkspaceGrouping,
        peerCollab: { dispatchScheduledHandoff },
        sendScheduleMessage,
      })
      notifier.start()
      await notifier.refreshScheduleContextCache()

      const session = { id: 'sess-guard', header: { cwd: dir } } as unknown as Session
      notifier.enrichScheduleUserMessage('sess-guard', makeScheduleFramingMessage('sched-guard'), session)
      bus.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      bus.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-guard-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      const pending: PendingPeerHandoff = {
        targetOpenId: 'ou_beta',
        targetName: 'Beta',
        targetLocalBotId: 'bot-b',
        mode: 'local',
        summary: '不应产生的幽灵交棒',
        artifacts: [],
        files: [],
        stagedAtMs: Date.now(),
      }
      expect(
        notifier.stagePendingHandoff('sess-guard', {
          botId: 'bot-a',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toEqual({ status: 'staged' })

      if (scenario.assistantText !== undefined) {
        bus.emit('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'text', text: scenario.assistantText }] },
          },
        } as unknown as SessionEvent)
      }
      bus.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: scenario.turnEndReason },
      } as unknown as SessionEvent)

      // Flush background finalization microtasks
      if (scenario.fakeDate) {
        await vi.advanceTimersByTimeAsync(10)
      } else {
        await new Promise((r) => setTimeout(r, 30))
      }

      const result = {
        sendCalls: sendScheduleMessage.mock.calls.map((c) => c[0]),
        handoffCalls: dispatchScheduledHandoff.mock.calls.map((c) => c[0]),
        warnCalls: bus.logger.warn.mock.calls,
      }
      notifier.stop()
      store.close()
      vi.useRealTimers()
      return result
    }

    // 1. Error turn
    const errRes = await runScenario({
      assistantText: '部分输出',
      turnEndReason: { kind: 'error', error: { message: 'tool crashed' } },
    })
    expect(errRes.sendCalls).toHaveLength(1)
    expect(errRes.handoffCalls).toHaveLength(0)

    // 2. Empty / <no_reply/> silent skip
    const silentRes = await runScenario({
      assistantText: '<no_reply/>',
      turnEndReason: { kind: 'complete' },
    })
    expect(silentRes.sendCalls).toHaveLength(0)
    expect(silentRes.handoffCalls).toHaveLength(0)

    // 3. Non-workday skip (2026-11-28 is a Saturday)
    const weekendRes = await runScenario({
      binding: { skipNonWorkdays: true },
      fakeDate: new Date('2026-11-28T02:00:00.000Z'),
      assistantText: '周末巡检报告',
      turnEndReason: { kind: 'complete' },
    })
    expect(weekendRes.sendCalls).toHaveLength(0)
    expect(weekendRes.handoffCalls).toHaveLength(0)

    // 4. notifyOn === 'error_only'
    const errorOnlyRes = await runScenario({
      binding: { notifyOn: 'error_only' },
      assistantText: '一切正常',
      turnEndReason: { kind: 'complete' },
    })
    expect(errorOnlyRes.sendCalls).toHaveLength(0)
    expect(errorOnlyRes.handoffCalls).toHaveLength(0)

    // 5. Aborted turn
    const abortedRes = await runScenario({
      assistantText: '中止前文本',
      turnEndReason: { kind: 'aborted' },
    })
    expect(abortedRes.sendCalls).toHaveLength(0)
    expect(abortedRes.handoffCalls).toHaveLength(0)

    // 6. sendScheduleMessage failure -> must NOT dispatch handoff
    const sendFailRes = await runScenario({
      assistantText: '巡检完成',
      sendImpl: async () => {
        throw new Error('feishu network timeout')
      },
      turnEndReason: { kind: 'complete' },
    })
    expect(sendFailRes.sendCalls).toHaveLength(1)
    expect(sendFailRes.handoffCalls).toHaveLength(0)

    // 7. Multi-target broadcast: dispatches ONLY once for the owning group (oc_team), never for oc_ops
    const broadcastRes = await runScenario({
      binding: {
        targets: [
          { botId: 'bot-a', chatId: 'oc_ops' },
          { botId: 'bot-a', chatId: 'oc_team' },
        ],
      },
      sendImpl: async ({ chatId }) => ({ messageId: `om_card_${chatId}` }),
      assistantText: '双群巡检完成',
      turnEndReason: { kind: 'complete' },
    })
    expect(broadcastRes.sendCalls).toHaveLength(2)
    expect(broadcastRes.handoffCalls).toHaveLength(1)
    expect(broadcastRes.handoffCalls[0]).toMatchObject({
      botId: 'bot-a',
      chatId: 'oc_team',
      sentReply: { messageId: 'om_card_oc_team' },
    })

    // 8. Multi-target broadcast where owning group send fails: must NOT leak into sibling group
    const partialFailBroadcast = await runScenario({
      binding: {
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-a', chatId: 'oc_ops' },
        ],
      },
      sendImpl: async ({ chatId }) => {
        if (chatId === 'oc_team') throw new Error('card send failed')
        return { messageId: 'om_card_oc_ops' }
      },
      assistantText: '双群巡检完成',
      turnEndReason: { kind: 'complete' },
    })
    expect(partialFailBroadcast.sendCalls).toHaveLength(2)
    expect(partialFailBroadcast.handoffCalls).toHaveLength(0)
  })

  it('isolates dispatchScheduledHandoff errors without rolling back schedule card delivery metrics/events', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
    const entries: ScheduleEntryLike[] = [
      {
        id: 'sched-err-iso',
        kind: 'daily',
        title: '容错巡检',
        prompt: '巡检',
        status: 'active',
        scheduledAt: '2026-11-23T01:00:00.000Z',
        target: { kind: 'new', create: { cwd: dir } },
        involvedSessionIds: [],
        lastDelivery: {
          scheduledAt: '2026-11-23T01:00:00.000Z',
          deliveredAt: '2026-11-23T01:00:01.000Z',
          messageId: 'msg-iso-1',
          targetSessionId: 'sess-iso',
        },
      },
    ]
    store.upsertScheduleBinding({
      scheduleId: 'sched-err-iso',
      enabled: true,
      targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    const bus = createFakeEventBus(entries)
    const dispatchScheduledHandoff = vi.fn().mockRejectedValue(new Error('peer dispatch boom'))
    const notifier = new ScheduleNotifier({
      ctx: bus.ctx,
      store,
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      peerCollab: { dispatchScheduledHandoff },
      sendScheduleMessage: vi.fn().mockResolvedValue({ messageId: 'om_iso_card' }),
    })
    notifier.start()
    try {
      await notifier.refreshScheduleContextCache()
      const session = { id: 'sess-iso', header: { cwd: dir } } as unknown as Session
      notifier.enrichScheduleUserMessage('sess-iso', makeScheduleFramingMessage('sched-err-iso'), session)
      bus.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      bus.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-iso-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)
      notifier.stagePendingHandoff('sess-iso', {
        botId: 'bot-a',
        chatId: 'oc_team',
        handoff: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          mode: 'feishu',
          summary: '测试容错',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
      })
      bus.emit('session/event', session, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '巡检主卡片正常完成。' }] },
        },
      } as unknown as SessionEvent)
      bus.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(dispatchScheduledHandoff).toHaveBeenCalledTimes(1)
      })
      await vi.waitFor(() => {
        expect(bus.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('schedule turn-end staged handoff failed'),
        )
      })
      const events = store.listEvents(10)
      expect(events.some((e) => e.kind === 'reply' && e.sessionId === 'sess-iso')).toBe(true)
      expect(events.some((e) => e.kind === 'error' && e.sessionId === 'sess-iso')).toBe(false)
    } finally {
      notifier.stop()
      store.close()
    }
  })

  it('fails closed in ScheduleNotifier.stagePendingHandoff and never falls back to Feishu on rejected active schedule turns', async () => {
    const h = createCollabHarness()
    try {
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      await h.notifier.refreshScheduleContextCache()

      const pending: PendingPeerHandoff = {
        targetOpenId: 'ou_beta',
        targetName: 'Beta',
        mode: 'local',
        summary: '测试 fail-closed',
        artifacts: [],
        files: [],
        stagedAtMs: Date.now(),
      }

      // No active turn yet -> not_active
      expect(h.notifier.hasActiveTurn('sess-fc')).toBe(false)
      expect(
        h.notifier.stagePendingHandoff('sess-fc', {
          botId: 'bot-a',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toEqual({ status: 'not_active' })

      const session = { id: 'sess-fc', header: { cwd: h.dir } } as unknown as Session
      h.notifier.enrichScheduleUserMessage('sess-fc', makeScheduleFramingMessage('sched-collab'), session)
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-fc-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)
      expect(h.notifier.hasActiveTurn('sess-fc')).toBe(true)

      // Mismatched chatId -> rejected (403) and PeerCollabService must throw instead of falling back to Feishu
      expect(
        h.notifier.stagePendingHandoff('sess-fc', {
          botId: 'bot-a',
          chatId: 'oc_ops',
          handoff: pending,
        }),
      ).toMatchObject({
        status: 'rejected',
        code: 'schedule_handoff_target_mismatch',
        httpStatus: 403,
      })
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-fc',
          botId: 'bot-a',
          chatId: 'oc_ops',
          to: 'Beta',
          summary: '越界尝试不应降级发飞书',
          enforceCliScope: false,
        }),
      ).rejects.toMatchObject({
        code: 'schedule_handoff_target_mismatch',
        status: 403,
      })
      expect(h.sentProactive).toHaveLength(0)

      // Mismatched botId -> rejected (403)
      expect(
        h.notifier.stagePendingHandoff('sess-fc', {
          botId: 'bot-b',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toMatchObject({
        status: 'rejected',
        code: 'schedule_handoff_target_mismatch',
        httpStatus: 403,
      })

      // Active schedule turn with neither activeSessionContexts nor sessionScheduleIds -> strict fail-closed
      const orphanSession = { id: 'sess-orphan-sched', header: { cwd: h.dir } } as unknown as Session
      h.emit('session/event', orphanSession, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', orphanSession, {
        type: 'user/message',
        data: { id: 'msg-orphan-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)
      expect(
        h.notifier.stagePendingHandoff('sess-orphan-sched', {
          botId: 'bot-a',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toMatchObject({
        status: 'rejected',
        code: 'schedule_handoff_target_mismatch',
        httpStatus: 403,
      })

      // P2P schedule target rejected fail-closed (400)
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-p2p-fc',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_fc', chatType: 'p2p', userOpenId: 'ou_owner' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      const p2pSession = { id: 'sess-p2p-fc', header: { cwd: h.dir } } as unknown as Session
      h.notifier.enrichScheduleUserMessage(
        'sess-p2p-fc',
        makeScheduleFramingMessage('sched-p2p-fc'),
        p2pSession,
      )
      h.emit('session/event', p2pSession, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', p2pSession, {
        type: 'user/message',
        data: { id: 'msg-p2p-fc-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)
      expect(
        h.notifier.stagePendingHandoff('sess-p2p-fc', {
          botId: 'bot-a',
          chatId: 'oc_p2p_fc',
          handoff: pending,
        }),
      ).toMatchObject({
        status: 'rejected',
        code: 'schedule_handoff_p2p_forbidden',
        httpStatus: 400,
      })

      // Matching target succeeds while running, then returns not_active after stop()
      expect(
        h.notifier.stagePendingHandoff('sess-fc', {
          botId: 'bot-a',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toEqual({ status: 'staged' })

      h.notifier.stop()
      expect(h.notifier.hasActiveTurn('sess-fc')).toBe(false)
      expect(
        h.notifier.stagePendingHandoff('sess-fc', {
          botId: 'bot-a',
          chatId: 'oc_team',
          handoff: pending,
        }),
      ).toEqual({ status: 'not_active' })
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('prioritizes active scheduled turns over historical route_bindings in resolveAgentContext and fails closed when schedule binding is disabled', async () => {
    const h = createCollabHarness({
      sendReplyResult: { messageId: 'om_turn2_card' },
    })
    try {
      // Historical route_binding from Turn 1 (old card om_turn1_card in oc_team)
      h.store.upsertBinding({
        routeKey: 'cli_a:oc_team:om_turn1_card',
        botId: 'bot-a',
        botName: 'Alpha',
        larkAppId: 'cli_a',
        chatType: 'group',
        chatId: 'oc_team',
        chatName: '研发协作群',
        workspaceName: 'Alpha',
        sessionId: 'sess-reused-sched',
        agentPreset: 'codex',
        workingDir: h.dir,
        trigger: 'schedule',
        createdAtMs: 1000,
        lastActivityMs: 1000,
      })

      // Turn 2 of this schedule now targets oc_ops (different from Turn 1's historical binding)
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_ops' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      await h.notifier.refreshScheduleContextCache()

      const session = { id: 'sess-reused-sched', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-24T01:00:00.000Z',
        deliveredAt: '2026-11-24T01:00:01.000Z',
        messageId: 'msg-reused-turn2',
        targetSessionId: 'sess-reused-sched',
      }
      h.notifier.enrichScheduleUserMessage(
        'sess-reused-sched',
        makeScheduleFramingMessage('sched-collab'),
        session,
      )
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-reused-turn2', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // 1. During active Turn 2, resolveAgentContext MUST return schedule_session (not stale route_bindings)
      const activeCtx = h.facade.resolveAgentContext('sess-reused-sched')
      expect(activeCtx).toMatchObject({
        bound: true,
        source: 'schedule_session',
        botId: 'bot-a',
        chatId: 'oc_ops',
      })
      expect(activeCtx.replyToMessageId).toBeUndefined()
      expect(activeCtx.scheduleContext?.scheduleId).toBe('sched-collab')

      // 2. If schedule binding is disabled mid-turn, resolveAgentContext MUST fail closed (NOT fall back to historical route_bindings),
      //    and direct stageOrDispatchHandoff must also reject fail-closed without sending Feishu messages.
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: false,
        targets: [{ botId: 'bot-a', chatId: 'oc_ops' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      const disabledCtx = h.facade.resolveAgentContext('sess-reused-sched')
      expect(disabledCtx.bound).toBe(false)
      expect(disabledCtx.source).toBeUndefined()

      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-reused-sched',
          to: 'Beta',
          summary: '绑定关闭不应走旧路由',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_missing_session', status: 400 })

      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-reused-sched',
          botId: 'bot-a',
          chatId: 'oc_ops',
          to: 'Beta',
          summary: '绑定关闭不应降级发飞书',
          enforceCliScope: false,
        }),
      ).rejects.toMatchObject({ code: 'schedule_handoff_disabled', status: 403 })
      expect(h.sentProactive).toHaveLength(0)

      // Re-enable binding, stage handoff, finish Turn 2 -> after Turn 2 ends, route_bindings resumes normally
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_ops' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      const staged = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-reused-sched',
        to: 'Beta',
        summary: '第2轮交棒到 oc_ops',
        enforceCliScope: true,
      })
      expect(staged).toMatchObject({ staged: true, chatId: 'oc_ops' })

      h.emit('session/event', session, {
        type: 'assistant/message',
        data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '第2轮巡检完成。' }] } },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.sentReplies).toHaveLength(1)
      })
      expect(h.notifier.hasActiveTurn('sess-reused-sched')).toBe(false)

      // Post-turn: follow-up conversation resolves from route_bindings normally
      const postTurnCtx = h.facade.resolveAgentContext('sess-reused-sched')
      expect(postTurnCtx).toMatchObject({
        bound: true,
        source: 'session_binding',
      })
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('routes multi-target broadcast schedules under enforceCliScope with explicit target disambiguation and fail-closed ambiguity/out-of-scope rejection', async () => {
    const h = createCollabHarness()
    // Return distinct card IDs per chatId
    ;(h.transportA.sendReply as ReturnType<typeof vi.fn>).mockImplementation(
      async (opts: SendLarkReplyOptions): Promise<SendLarkReplyResult> => {
        h.sentReplies.push(opts)
        return { messageId: `om_card_${opts.chatId}` }
      },
    )
    // Enable bot-b on oc_ops too for local handoff verification
    h.store.upsertGroup({
      botId: 'bot-b',
      chatId: 'oc_ops',
      chatName: '值班广播群',
      enabled: true,
      collab: {
        enabled: true,
        coordinatorOpenId: 'ou_alpha',
        maxHops: 6,
        peers: [
          {
            openId: 'ou_alpha',
            larkAppId: 'cli_a',
            localBotId: 'bot-a',
            name: 'Alpha',
            roleSummary: '巡检统筹',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      },
    })

    try {
      // Multi-chat broadcast: oc_team + oc_ops (plus duplicate entry to verify dedup)
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-a', chatId: 'oc_ops' },
          { botId: 'bot-a', chatId: 'oc_ops' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      await h.notifier.refreshScheduleContextCache()

      const session = { id: 'sess-broadcast-cli', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-24T01:00:00.000Z',
        deliveredAt: '2026-11-24T01:00:01.000Z',
        messageId: 'msg-broadcast-1',
        targetSessionId: 'sess-broadcast-cli',
      }
      h.notifier.enrichScheduleUserMessage(
        'sess-broadcast-cli',
        makeScheduleFramingMessage('sched-collab'),
        session,
      )
      h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'msg-broadcast-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // 1. Omitting --chat on a multi-chat broadcast MUST fail closed with 400 (never silently pick targets[0])
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-broadcast-cli',
          to: 'Beta',
          summary: '未指定目标群',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({
        code: 'peer_ambiguous_schedule_target',
        status: 400,
      })

      // 2. Passing an unbound group MUST fail closed with 403
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-broadcast-cli',
          chatId: 'oc_plain',
          to: 'Beta',
          summary: '越界群',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({
        code: 'peer_cross_scope_forbidden',
        status: 403,
      })

      // 3. Explicitly passing the 2nd bound group (--chat oc_ops) succeeds and dispatches ONLY to oc_ops at Turn-End
      const staged = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-broadcast-cli',
        chatId: 'oc_ops',
        to: 'Beta',
        summary: '请在值班群跟进告警',
        enforceCliScope: true,
      })
      expect(staged).toMatchObject({
        staged: true,
        dispatched: false,
        botId: 'bot-a',
        chatId: 'oc_ops',
      })

      h.emit('session/event', session, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '广播巡检完成。' }] } },
      } as unknown as SessionEvent)
      h.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await vi.waitFor(() => {
        expect(h.localInboundCalls).toHaveLength(1)
      })
      expect(h.localInboundCalls[0]!.msg).toMatchObject({
        chatId: 'oc_ops',
        rootId: 'om_card_oc_ops',
        replyAnchorMessageId: 'om_card_oc_ops',
      })

      // 4. Same-chat multi-bot broadcast requires --bot disambiguation
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-b', chatId: 'oc_team' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      const multiBotSession = { id: 'sess-multibot-cli', header: { cwd: h.dir } } as unknown as Session
      h.notifier.enrichScheduleUserMessage(
        'sess-multibot-cli',
        makeScheduleFramingMessage('sched-collab'),
        multiBotSession,
      )
      h.emit('session/event', multiBotSession, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', multiBotSession, {
        type: 'user/message',
        data: { id: 'msg-multibot-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-multibot-cli',
          chatId: 'oc_team',
          to: 'Beta',
          summary: '双 bot 未传 --bot',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({
        code: 'peer_ambiguous_schedule_target',
        status: 400,
      })

      const disambiguated = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-multibot-cli',
        botId: 'bot-a',
        chatId: 'oc_team',
        to: 'Beta',
        summary: '明确指定 bot-a 与 oc_team',
        enforceCliScope: true,
      })
      expect(disambiguated).toMatchObject({
        staged: true,
        botId: 'bot-a',
        chatId: 'oc_team',
      })
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('integrates workmate silence control plane for active scheduled turns with unsent reply protection, pendingHandoff clearing, and notifyOn=always suppression', async () => {
    const h = createCollabHarness()
    try {
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'always',
      })
      await h.notifier.refreshScheduleContextCache()

      // Case 1: Direct silence without prior substantive output -> succeeds, blocks later handoff, skips card & archives new session
      const s1 = { id: 'sess-silence-direct', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-24T01:00:00.000Z',
        deliveredAt: '2026-11-24T01:00:01.000Z',
        messageId: 'msg-sil-1',
        targetSessionId: 'sess-silence-direct',
      }
      h.notifier.enrichScheduleUserMessage('sess-silence-direct', makeScheduleFramingMessage('sched-collab'), s1)
      h.emit('session/event', s1, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', s1, {
        type: 'user/message',
        data: { id: 'msg-sil-1', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // Stage a handoff first, then silence -> staged handoff must be cleared immediately
      const preSilenceStage = await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-silence-direct',
        to: 'Beta',
        summary: '静默前暂存的交棒应被清空',
        enforceCliScope: true,
      })
      expect(preSilenceStage.staged).toBe(true)

      const sil1 = h.facade.agentSilenceTurn({
        sessionId: 'sess-silence-direct',
        reason: '核查无异常',
      })
      expect(sil1).toMatchObject({
        silenced: true,
        source: 'schedule',
        reason: '核查无异常',
      })

      // Attempting to stage or --immediate handoff after silence MUST fail closed (409)
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-silence-direct',
          to: 'Beta',
          summary: '静默后再交棒',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'schedule_turn_silenced', status: 409 })
      await expect(
        h.peerCollab.stageOrDispatchHandoff({
          sessionId: 'sess-silence-direct',
          to: 'Beta',
          summary: '静默后再立即交棒',
          immediate: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'schedule_turn_silenced', status: 409 })

      // Even with trailing explanation text and notifyOn='always', turn/end skips card & handoff
      h.emit('session/event', s1, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '已静默，无须通知。' }] } },
      } as unknown as SessionEvent)
      h.emit('session/event', s1, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await new Promise((r) => setTimeout(r, 40))
      expect(h.sentReplies).toHaveLength(0)
      expect(h.sentProactive).toHaveLength(0)
      expect(h.localInboundCalls).toHaveLength(0)
      const events1 = h.store.listEvents(10).filter((e) => e.sessionId === 'sess-silence-direct')
      expect(events1.some((e) => e.kind === 'silent_skip' && e.summary.includes('核查无异常'))).toBe(true)
      expect(h.workspaces.archiveSession).toHaveBeenCalledWith('sess-silence-direct')

      // Case 1b: Intermediate step delivery (sendIntermediateMessages: true) is also suppressed after silence
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'always',
        sendIntermediateMessages: true,
      })
      const sMid = { id: 'sess-silence-mid', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-24T01:30:00.000Z',
        deliveredAt: '2026-11-24T01:30:01.000Z',
        messageId: 'msg-sil-mid',
        targetSessionId: 'sess-silence-mid',
      }
      h.notifier.enrichScheduleUserMessage('sess-silence-mid', makeScheduleFramingMessage('sched-collab'), sMid)
      h.emit('session/event', sMid, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', sMid, {
        type: 'user/message',
        data: { id: 'msg-sil-mid', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)
      expect(h.facade.agentSilenceTurn({ sessionId: 'sess-silence-mid', reason: '静默不播过程' }).silenced).toBe(true)
      h.emit('session/event', sMid, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            content: [
              { type: 'text', text: '不应发出的中途过程消息' },
              { type: 'tool-call', id: 'tc_mid_sil', name: 'bash', arguments: '{}' },
            ],
          },
        },
      } as unknown as SessionEvent)
      h.emit('session/event', sMid, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)
      await new Promise((r) => setTimeout(r, 40))
      expect(h.sentReplies).toHaveLength(0)

      // Restore sendIntermediateMessages: false for Case 2 (unsent substantive reply guard)
      h.store.upsertScheduleBinding({
        scheduleId: 'sched-collab',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'always',
      })

      // Case 2: Unsent substantive reply protection (including after a tool-call step flushes pendingFinalText via onStandaloneReply)
      const s2 = { id: 'sess-silence-unsent', header: { cwd: h.dir } } as unknown as Session
      ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-24T02:00:00.000Z',
        deliveredAt: '2026-11-24T02:00:01.000Z',
        messageId: 'msg-sil-2',
        targetSessionId: 'sess-silence-unsent',
      }
      h.notifier.enrichScheduleUserMessage('sess-silence-unsent', makeScheduleFramingMessage('sched-collab'), s2)
      h.emit('session/event', s2, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
      h.emit('session/event', s2, {
        type: 'user/message',
        data: { id: 'msg-sil-2', source: { kind: 'schedule' } },
      } as unknown as SessionEvent)

      // Step 1: substantive standalone text (not yet sent to Feishu because sendIntermediateMessages=false)
      h.emit('session/event', s2, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '巡检报告：核心服务 P95 延迟上升 18%。' }] },
        },
      } as unknown as SessionEvent)

      // Blocked right after Step 1
      const blocked1 = h.facade.agentSilenceTurn({
        sessionId: 'sess-silence-unsent',
        reason: '误以为已发出',
      })
      expect(blocked1).toMatchObject({
        silenced: false,
        code: 'pending_reply_not_delivered',
        source: 'schedule',
      })
      expect(blocked1.pendingReplyPreview).toContain('核心服务 P95 延迟上升 18%')

      // Step 2: tool-call triggers TurnFinalReplyTracker's onStandaloneReply (which clears pendingFinalText)
      h.emit('session/event', s2, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: {
            content: [{ type: 'tool-call', id: 'tc_sil', name: 'bash', arguments: '{"command":"workmate silence"}' }],
          },
        },
      } as unknown as SessionEvent)

      // STILL blocked without --force (even synchronously before async onStandaloneReply completes!)
      const blocked2 = h.facade.agentSilenceTurn({
        sessionId: 'sess-silence-unsent',
        reason: '再次误静默',
      })
      expect(blocked2).toMatchObject({
        silenced: false,
        code: 'pending_reply_not_delivered',
        source: 'schedule',
      })

      // Stage a handoff, then force silence -> succeeds and clears staged handoff
      await h.peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess-silence-unsent',
        to: 'Beta',
        summary: '将被 force silence 清空',
        enforceCliScope: true,
      })
      const forced = h.facade.agentSilenceTurn({
        sessionId: 'sess-silence-unsent',
        reason: '确认废弃前文并静默',
        force: true,
      })
      expect(forced).toMatchObject({
        silenced: true,
        source: 'schedule',
        reason: '确认废弃前文并静默',
      })

      h.emit('session/event', s2, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)

      await new Promise((r) => setTimeout(r, 40))
      expect(h.sentReplies).toHaveLength(0)
      expect(h.localInboundCalls).toHaveLength(0)
      const events2 = h.store.listEvents(10).filter((e) => e.sessionId === 'sess-silence-unsent')
      expect(events2.some((e) => e.kind === 'silent_skip' && e.summary.includes('确认废弃前文并静默'))).toBe(true)
    } finally {
      h.notifier.stop()
      h.store.close()
    }
  })

  it('delegates explicit schedule identity over LocalBus ONLY when delegateCreatorIdentity=true and active, never across Feishu or for disabled/unowned schedules', async () => {
    const members = new Map<
      string,
      { readonly unionId: string; readonly displayName?: string; readonly status: 'active' | 'disabled' }
    >([
      ['on_alice', { unionId: 'on_alice', displayName: 'Alice', status: 'active' }],
      ['on_bob', { unionId: 'on_bob', displayName: 'Bob', status: 'active' }],
      ['on_disabled', { unionId: 'on_disabled', displayName: 'Disabled', status: 'disabled' }],
    ])

    const runCase = async (input: {
      readonly sessionId: string
      readonly to: string
      readonly binding: {
        readonly createdByUnionId?: string
        readonly createdByName?: string
        readonly runAsUnionId?: string
        readonly delegateCreatorIdentity?: boolean
      }
      readonly remoteConnected?: boolean
      readonly targetThreadHistory?: boolean
    }) => {
      const h = createCollabHarness({
        sendReplyResult: { messageId: `om_card_${input.sessionId}` },
        remoteConnected: input.remoteConnected ?? true,
        findIdentityMember: (key) => members.get(key),
      })
      try {
        h.store.upsertSenderProfile({
          botId: 'bot-b',
          openId: 'ou_alice_b',
          unionId: 'on_alice',
          name: 'Alice',
          senderType: 'user',
        })
        h.store.upsertSenderProfile({
          botId: 'bot-b',
          openId: 'ou_bob_b',
          unionId: 'on_bob',
          name: 'Bob',
          senderType: 'user',
        })
        if (input.targetThreadHistory) {
          ;(h.transportB as unknown as { listMessages?: unknown }).listMessages = vi.fn(async () => [
            {
              messageId: 'om_prev_human',
              senderOpenId: 'ou_stranger_b',
              senderType: 'user',
              senderName: 'Stranger',
              msgType: 'text',
              text: 'Earlier human message in thread',
              createTimeMs: Date.now() - 10_000,
              resources: [],
            },
          ])
        }
        h.store.upsertScheduleBinding({
          scheduleId: 'sched-collab',
          enabled: true,
          targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          ...input.binding,
        })
        await h.notifier.refreshScheduleContextCache()

        const session = { id: input.sessionId, header: { cwd: h.dir } } as unknown as Session
        ;(h.entries[0] as { lastDelivery?: unknown }).lastDelivery = {
          scheduledAt: '2026-11-23T01:00:00.000Z',
          deliveredAt: '2026-11-23T01:00:01.000Z',
          messageId: `msg_${input.sessionId}`,
          targetSessionId: input.sessionId,
        }
        h.notifier.enrichScheduleUserMessage(
          input.sessionId,
          makeScheduleFramingMessage('sched-collab'),
          session,
        )
        h.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
        h.emit('session/event', session, {
          type: 'user/message',
          data: { id: `msg_${input.sessionId}`, source: { kind: 'schedule' } },
        } as unknown as SessionEvent)

        await h.peerCollab.stageOrDispatchHandoff({
          sessionId: input.sessionId,
          to: input.to,
          summary: `交棒测试 ${input.sessionId}`,
          enforceCliScope: true,
        })

        h.emit('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'text', text: '巡检完成' }] },
          },
        } as unknown as SessionEvent)
        h.emit('session/event', session, {
          type: 'turn/end',
          data: { turn: 1, reason: { kind: 'complete' } },
        } as unknown as SessionEvent)

        await vi.waitFor(() => {
          expect(h.sentReplies).toHaveLength(1)
        })
        await new Promise((r) => setTimeout(r, 40))

        return {
          localInboundCalls: [...h.localInboundCalls],
          sentProactive: [...h.sentProactive],
        }
      } finally {
        h.notifier.stop()
        h.store.close()
      }
    }

    // 1) Default OFF: even with explicit creator and prior human in thread history, MUST NOT delegate
    const offRes = await runCase({
      sessionId: 'sess-del-off',
      to: 'Beta',
      binding: { createdByUnionId: 'on_alice', createdByName: 'Alice' },
      targetThreadHistory: true,
    })
    expect(offRes.localInboundCalls).toHaveLength(1)
    expect(offRes.localInboundCalls[0]!.opts?.localHandoffOriginHuman).toBeUndefined()
    expect(offRes.localInboundCalls[0]!.msg.localBusAutomationOrigin).toBe(true)

    // 2) Enabled ON with creator -> delegates with delegatedFromSchedule: true
    const creatorOnRes = await runCase({
      sessionId: 'sess-del-creator-on',
      to: 'Beta',
      binding: {
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        delegateCreatorIdentity: true,
      },
    })
    expect(creatorOnRes.localInboundCalls).toHaveLength(1)
    expect(creatorOnRes.localInboundCalls[0]!.opts?.localHandoffOriginHuman).toEqual({
      openId: 'ou_alice_b',
      unionId: 'on_alice',
      name: 'Alice',
      delegatedFromSchedule: true,
    })
    expect(creatorOnRes.localInboundCalls[0]!.msg.localBusAutomationOrigin).toBe(true)

    // 3) Enabled ON with explicit runAsUnionId -> overrides creator
    const runAsOnRes = await runCase({
      sessionId: 'sess-del-runas-on',
      to: 'Beta',
      binding: {
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        runAsUnionId: 'on_bob',
        delegateCreatorIdentity: true,
      },
    })
    expect(runAsOnRes.localInboundCalls).toHaveLength(1)
    expect(runAsOnRes.localInboundCalls[0]!.opts?.localHandoffOriginHuman).toEqual({
      openId: 'ou_bob_b',
      unionId: 'on_bob',
      name: 'Bob',
      delegatedFromSchedule: true,
    })

    // 4) Disabled member -> refused even when delegateCreatorIdentity=true
    const disabledRes = await runCase({
      sessionId: 'sess-del-disabled',
      to: 'Beta',
      binding: {
        createdByUnionId: 'on_alice',
        runAsUnionId: 'on_disabled',
        delegateCreatorIdentity: true,
      },
      targetThreadHistory: true,
    })
    expect(disabledRes.localInboundCalls).toHaveLength(1)
    expect(disabledRes.localInboundCalls[0]!.opts?.localHandoffOriginHuman).toBeUndefined()

    // 5) Unowned schedule with delegateCreatorIdentity=true -> NEVER falls back to botAdmin or thread history
    const unownedRes = await runCase({
      sessionId: 'sess-del-unowned',
      to: 'Beta',
      binding: { delegateCreatorIdentity: true },
      targetThreadHistory: true,
    })
    expect(unownedRes.localInboundCalls).toHaveLength(1)
    expect(unownedRes.localInboundCalls[0]!.opts?.localHandoffOriginHuman).toBeUndefined()

    // 6) Cross-host Feishu peer with delegateCreatorIdentity=true -> sends plain Feishu text, zero LocalBus delegation
    const crossHostRes = await runCase({
      sessionId: 'sess-del-cross',
      to: 'RemoteGamma',
      binding: {
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        delegateCreatorIdentity: true,
      },
    })
    expect(crossHostRes.localInboundCalls).toHaveLength(0)
    expect(crossHostRes.sentProactive).toHaveLength(1)
    expect(crossHostRes.sentProactive[0]!.msgType).toBe('text')

    // 7) Local peer offline (fallback to Feishu) -> zero LocalBus delivery, falls back to plain Feishu text
    const fallbackRes = await runCase({
      sessionId: 'sess-del-fallback',
      to: 'Beta',
      binding: {
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        delegateCreatorIdentity: true,
      },
      remoteConnected: false,
    })
    expect(fallbackRes.localInboundCalls).toHaveLength(0)
    expect(fallbackRes.sentProactive).toHaveLength(1)
    expect(fallbackRes.sentProactive[0]!.msgType).toBe('text')
  })
})
