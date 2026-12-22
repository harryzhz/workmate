import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { attemptMidTurnSteer } from '../src/inbound/turn-steer.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { LarkBridgeStore } from '../src/store.js'
import { readSessionTeamMode, setSessionTeamModeEnabled } from '../src/swarm-mode.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-swarm-wb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function extractText(msg: UserMessage): string {
  return msg.content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

const EXTERNAL_RUNTIME_FIXTURES = [
  {
    id: 'agy',
    displayName: 'Antigravity',
    description: 'Agy ACP',
    providerId: 'agy-cli',
    defaultModel: 'gemini-4-neon',
    swarmCapability: {
      supported: true,
      strategy: 'native-slash' as const,
      requiresLeadingSlashPrompt: true,
    },
  },
  {
    id: 'claude-code',
    displayName: 'ClaudeCode',
    description: 'Claude Code ACP',
    providerId: 'claude-code-cli',
    defaultModel: 'opus',
    swarmCapability: {
      supported: true,
      strategy: 'acp-session-meta' as const,
      injectsOrchestrationGuidance: true,
    },
  },
  {
    id: 'codex',
    displayName: 'Codex',
    description: 'Codex app-server',
    providerId: 'codex-cli',
    defaultModel: 'gpt-6.1-sol',
    swarmCapability: {
      supported: true,
      strategy: 'app-server-config' as const,
      injectsOrchestrationGuidance: true,
    },
  },
  {
    id: 'trae',
    displayName: 'Trae',
    description: 'TRAE app-server',
    providerId: 'trae-cli',
    defaultModel: 'Doubao-Seed-2.0-Code',
    swarmCapability: {
      supported: true,
      strategy: 'app-server-config' as const,
      injectsOrchestrationGuidance: true,
    },
  },
]

function createWorkbenchSwarmHarness(options: {
  readonly agentMode?: 'external' | 'native'
  readonly onTurnStart?: (info: {
    readonly session: Session
    readonly agent: Record<string, unknown>
    readonly teamEnabledAtStart: boolean
    readonly prompt: string
  }) => void
} = {}) {
  const dir = makeTempDir()
  const store = new LarkBridgeStore(dir)
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const agents = new Map<string, Record<string, unknown>>()
  const createdSessions: Array<{ sessionId: string; agentPreset: string }> = []
  const submittedTurns: Array<{
    prompt: string
    swarmHint?: 'one-shot' | 'suppress-session'
    teamEnabledAtStart: boolean
  }> = []
  let turnSeq = 0

  const emit = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  // Matches real `@deepseek-ai/dsh-agent-team` `TeamService.setEnabled`: idempotent no-op when
  // the session's current `team/mode` already equals `enabled` (no duplicate event appended).
  const agentTeams = {
    isEnabled: (agent: { session: Session }) => readSessionTeamMode(agent.session),
    setEnabled: async (agent: { session: Session }, enabled: boolean) => {
      if (readSessionTeamMode(agent.session) !== enabled) {
        ;(agent.session.append as (type: string, data: unknown) => unknown)('team/mode', { enabled })
      }
    },
  }

  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => {
      if (key === 'agentTeams') return agentTeams
      if (key === 'workspaceRegistry') {
        return {
          list: () => [],
          archivedSessionIds: [] as string[],
          create: async (_cwd: string, title?: string) => ({
            id: 'ws-1',
            title: title ?? 'demo',
            cwd: dir,
            sessionIds: [] as string[],
            setTitle: vi.fn(),
            attachSession: vi.fn(),
          }),
          archiveSession: vi.fn().mockReturnValue(true),
        }
      }
      if (key === 'externalRuntimes') {
        return {
          list: () => EXTERNAL_RUNTIME_FIXTURES,
          get: (id: string) => EXTERNAL_RUNTIME_FIXTURES.find((r) => r.id === id),
          listExposedPresets: () => [
            {
              presetId: 'agy:work',
              runtimeId: 'agy',
              profileId: 'work',
              displayName: 'Antigravity · Work',
              description: 'Work profile',
              providerId: 'agy-cli:work',
              defaultModel: 'gemini-4-neon',
              swarmCapability: EXTERNAL_RUNTIME_FIXTURES[0]!.swarmCapability,
            },
          ],
          listModelsForProvider: async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        }
      }
      if (key === 'agentPresets') {
        return {
          remoteExportList: async () => ({
            presets: [
              { id: 'standard', name: '标准模式', isDefault: true },
              { id: 'ptc', name: 'PTC 模式', isDefault: false },
              { id: 'cordis', name: '创造模式', isDefault: false },
              { id: 'minimal', name: '极简模式', isDefault: false },
              { id: 'agy', isDefault: false },
              { id: 'claude-code', isDefault: false },
              { id: 'codex', isDefault: false },
              { id: 'trae', isDefault: false },
            ],
          }),
          mount: vi.fn(async () => {}),
        }
      }
      return undefined
    },
    inject: vi.fn(),
    effect: () => () => {},
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    sessions: {
      get: (id: string) => (agents.get(id) as { session?: Session } | undefined)?.session,
      flush: vi.fn(async () => {}),
    },
    agents: {
      get: (id: string) => agents.get(id),
      create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
        createdSessions.push({ sessionId: opts.sessionId, agentPreset: opts.meta.agentPreset })
        const events: SessionEvent[] = []
        let seq = 0
        const session = {
          id: opts.sessionId,
          header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
          append: (type: string, data: unknown) => {
            const ev = { type, seq: seq++, time: Date.now(), data } as unknown as SessionEvent
            events.push(ev)
            return ev
          },
          snapshotEvents: () => [...events],
        } as unknown as Session

        const runSimulatedTurn = (
          userMsg: UserMessage,
          swarmHint?: 'one-shot' | 'suppress-session',
        ) => {
          const turn = ++turnSeq
          const prompt = extractText(userMsg)
          const teamEnabledAtStart = readSessionTeamMode(session)
          submittedTurns.push({ prompt, ...(swarmHint ? { swarmHint } : {}), teamEnabledAtStart })
          agent.status = 'running'
          emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
          emit(session, {
            type: 'user/message',
            data: { id: userMsg.id, turn },
          } as unknown as SessionEvent)
          options.onTurnStart?.({ session, agent, teamEnabledAtStart, prompt })
          queueMicrotask(() => {
            agent.status = 'idle'
            emit(session, {
              type: 'assistant/message',
              data: {
                turn,
                message: { role: 'assistant', content: [{ type: 'text', text: `Reply #${turn}` }] },
              },
            } as unknown as SessionEvent)
            emit(session, {
              type: 'turn/end',
              data: { turn, reason: { kind: 'completed' } },
            } as unknown as SessionEvent)
          })
        }

        const isExternal =
          options.agentMode === 'external' ||
          (options.agentMode !== 'native' &&
            EXTERNAL_RUNTIME_FIXTURES.some((r) => r.id === opts.meta.agentPreset))

        const agent: Record<string, unknown> = {
          id: opts.sessionId,
          session,
          status: 'idle',
          model: { current: () => undefined, select: vi.fn() },
          inbox: { nextStep: [], hasPending: false },
          cancel: vi.fn(),
          followup: (userMsg: UserMessage) => runSimulatedTurn(userMsg),
          ...(isExternal
            ? {
                isExternalAgent: true,
                followupWithSwarm: (
                  userMsg: UserMessage,
                  mode: 'one-shot' | 'suppress-session',
                ) => runSimulatedTurn(userMsg, mode),
              }
            : {}),
        }
        agents.set(opts.sessionId, agent)
        return {
          agent,
          dispose: async () => {
            agents.delete(opts.sessionId)
          },
        }
      },
      resume: async () => {
        throw new Error('resume not needed in test')
      },
    },
  } as unknown as Context

  const sentReplies: string[] = []
  const reactions: string[] = []
  const transport = {
    state: { botOpenId: 'ou_bot' },
    async *listPeerCollabHistoryPages({ threadId }: { threadId: string }) {
      const [messageId, senderOpenId] = threadId === 'omt_swarm_1'
        ? ['om_root_swarm', 'ou_human_1']
        : ['om_nat_1', 'ou_user_1']
      yield { complete: true, messages: [{ messageId, senderType: 'user', senderOpenId, msgType: 'text' }] }
    },
    sendReply: vi.fn(async (req: { text?: string; card?: unknown }) => {
      sentReplies.push(req.text ?? JSON.stringify(req.card))
      return { messageId: `om_reply_${sentReplies.length}` }
    }),
    addReaction: vi.fn(async (_msgId: string, emoji: string) => {
      reactions.push(emoji)
      return `rx_${reactions.length}`
    }),
    removeReaction: vi.fn(async () => {}),
    resolveUserSummary: vi.fn(async () => ({ name: 'Tester' })),
    resolveChatName: vi.fn(async () => 'Demo Group'),
    getCachedUserName: vi.fn(() => 'Tester'),
    getCachedUserProfile: vi.fn(() => ({ name: 'Tester' })),
  } as unknown as LarkBotTransport

  return {
    dir,
    ctx,
    store,
    agents,
    createdSessions,
    submittedTurns,
    sentReplies,
    reactions,
    transport,
  }
}

function createBridgeManager(ctx: Context, dir: string, store: LarkBridgeStore) {
  return new LarkBridgeManager(
    ctx,
    {
      dataDir: dir,
      publicBaseUrl: 'http://127.0.0.1:3880',
      idleSweepIntervalMs: 0,
      maxAuditEvents: 200,
      autoInstallCliAndSkill: false,
      enableInstanceLock: false,
    },
    store,
  )
}

describe('Workbench Swarm mode: RuntimeCatalog, /swarm commands, tier routing, anti-recursion, and native toggle', () => {
  it('exposes accurate Swarm capabilities for all 5 runtime families plus minimal fail-closed', async () => {
    const { ctx } = createWorkbenchSwarmHarness()
    const catalog = new RuntimeCatalog(ctx)

    expect(catalog.getSwarmCapability('agy')).toEqual({
      supported: true,
      strategy: 'native-slash',
      requiresLeadingSlashPrompt: true,
    })
    expect(catalog.getSwarmCapability('agy:work')).toEqual({
      supported: true,
      strategy: 'native-slash',
      requiresLeadingSlashPrompt: true,
    })
    expect(catalog.getSwarmCapability('claude-code')).toEqual({
      supported: true,
      strategy: 'acp-session-meta',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('codex')).toEqual({
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('trae')).toEqual({
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('standard')).toEqual({
      supported: true,
      strategy: 'dsh-agent-team',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('ptc')).toEqual({
      supported: true,
      strategy: 'dsh-agent-team',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('cordis')).toEqual({
      supported: true,
      strategy: 'dsh-agent-team',
      injectsOrchestrationGuidance: true,
    })
    expect(catalog.getSwarmCapability('minimal')).toEqual({ supported: false })

    const list = await catalog.list()
    expect(list.find((r) => r.id === 'standard')?.swarmCapability?.supported).toBe(true)
    expect(list.find((r) => r.id === 'minimal')?.swarmCapability?.supported).toBe(false)
    expect(list.find((r) => r.id === 'agy')?.swarmCapability?.requiresLeadingSlashPrompt).toBe(true)
  })

  it('handles /swarm status|on|off, reflects team/mode in /status, and blocks /swarm on for minimal', async () => {
    const { ctx, store, agents, dir } = createWorkbenchSwarmHarness()
    const catalog = new RuntimeCatalog(ctx)
    const bot = store.upsertBot({
      id: 'bot_1',
      name: 'Alpha',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      agentPreset: 'agy',
    })
    const replies: string[] = []
    const host = {
      ctx,
      store,
      runtimes: catalog,
      unbindRoute: vi.fn(async () => true),
      sessionWebUrl: (sid: string) => `https://demo.invalid/s/${sid}`,
      runTurn: vi.fn(async () => 'ok'),
    }

    // 1. /help mentions /swarm
    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'help', args: '' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('/swarm [<任务> | on | off | status]')

    // 2. /swarm on without active session returns guidance
    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'on' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('当前没有活跃会话')
    expect(replies.at(-1)).toContain('/swarm <任务描述>')

    // 3. Create live session & toggle /swarm on -> /status shows persistent swarm -> /swarm off disables
    const created = await ctx.agents.create({
      sessionId: 'sess-swarm-1' as never,
      meta: { cwd: dir, agentPreset: 'agy' },
    } as never)
    store.upsertBinding({
      routeKey: 'cli_demo:oc_p2p:p2p',
      botId: bot.id,
      chatId: 'oc_p2p',
      chatType: 'p2p',
      trigger: 'p2p',
      sessionId: 'sess-swarm-1',
      workingDir: dir,
      workspaceName: 'demo',
      agentPreset: 'agy',
    })
    expect(agents.has('sess-swarm-1')).toBe(true)

    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'on' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('已开启当前会话的蜂群常驻模式')
    expect(readSessionTeamMode(created.agent.session)).toBe(true)

    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'status', args: '' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('蜂群模式：已开启（会话常驻）')

    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'off' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('已关闭当前会话的蜂群常驻模式')
    expect(readSessionTeamMode(created.agent.session)).toBe(false)

    // 3b. Dormant binding (binding exists but liveAgent evicted from memory) gives dormant guidance
    agents.delete('sess-swarm-1')
    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'on' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('当前会话休眠中')
    await handleSlashCommand(host, {
      bot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'off' },
      routeKey: 'cli_demo:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('当前会话休眠中')

    // 4. Unsupported minimal runtime rejects /swarm on fail-closed
    const minimalBot = store.upsertBot({
      id: 'bot_min',
      name: 'MinBot',
      larkAppId: 'cli_min',
      larkAppSecret: 'sec_min',
      defaultWorkingDir: dir,
      agentPreset: 'minimal',
    })
    await handleSlashCommand(host, {
      bot: minimalBot,
      chatType: 'p2p',
      command: { name: 'swarm', args: 'on' },
      routeKey: 'cli_min:oc_p2p:p2p',
      workingDir: dir,
      workspaceName: 'demo',
      reply: async (t) => {
        replies.push(t)
      },
    })
    expect(replies.at(-1)).toContain('不支持蜂群（Swarm）模式')
  })

  it('intercepts /swarm <task> fail-closed on minimal runtime without creating a session or adding a reaction', async () => {
    const h = createWorkbenchSwarmHarness({ agentMode: 'native' })
    const manager = createBridgeManager(h.ctx, h.dir, h.store)
    const bot = manager.store.upsertBot({
      id: 'bot_min',
      name: 'MinBot',
      larkAppId: 'cli_min',
      larkAppSecret: 'sec_min',
      defaultWorkingDir: h.dir,
      agentPreset: 'minimal',
      useInteractiveCard: false,
      cotEnabled: false,
    })
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_min_1',
      chatId: 'oc_p2p_min',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '/swarm 并行调研',
      rawContent: '{"text":"/swarm 并行调研"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })

    expect(h.createdSessions).toHaveLength(0)
    expect(h.reactions).toHaveLength(0)
    expect(h.sentReplies[0]).toContain('不支持蜂群（Swarm）模式')
    await manager.stop()
  })

  it('routes /swarm <task> directly to heavy tier (skipping unsupported minimal), formats leading /swarm for agy, and suppresses session swarm on peer-collab', async () => {
    const h = createWorkbenchSwarmHarness({ agentMode: 'external' })
    const manager = createBridgeManager(h.ctx, h.dir, h.store)
    const bot = manager.store.upsertBot({
      id: 'bot_team',
      name: 'TeamBot',
      larkAppId: 'cli_team',
      larkAppSecret: 'sec_team',
      defaultWorkingDir: h.dir,
      agentPreset: 'codex',
      useInteractiveCard: false,
      cotEnabled: false,
      router: {
        enabled: true,
        scope: 'all_group',
        tierRouting: {
          enabled: true,
          bypassTier: 'default',
          tiers: {
            lite: { prompt: '', targets: [] },
            standard: { prompt: '', targets: [] },
            heavy: {
              prompt: '',
              targets: [
                {
                  id: 'heavy-min',
                  agentPreset: 'minimal',
                  runtimeProfileId: '',
                  model: '',
                  reasoningEffort: '',
                  weight: 100,
                  enabled: true,
                },
                {
                  id: 'heavy-agy',
                  agentPreset: 'agy',
                  runtimeProfileId: '',
                  model: 'gemini-4-carbon',
                  reasoningEffort: 'high',
                  weight: 50,
                  enabled: true,
                },
              ],
            },
          },
        },
      },
    })
    manager.store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_team_1',
      enabled: true,
      collab: {
        enabled: true,
        peers: [{ openId: 'ou_peer_bot', name: 'PeerBot', botId: 'bot_peer' }],
      },
    })

    // 1. `/swarm <task>` bypasses minimal and routes directly to heavy-tier `agy`, with index-0 `/swarm `
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_root_swarm',
      chatId: 'oc_team_1',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_human_1',
      senderType: 'user',
      text: '@_user_1 /swarm 分析并发竞态',
      rawContent: '{}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'TeamBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })

    expect(h.createdSessions).toHaveLength(1)
    expect(h.createdSessions[0]?.agentPreset).toBe('agy')
    expect(h.submittedTurns[0]?.swarmHint).toBe('one-shot')
    expect(h.submittedTurns[0]?.prompt.startsWith('/swarm 分析并发竞态\n\n<system_reminder>')).toBe(true)

    // 2. Enable session-persistent team/mode on that same session; a peer-collab follow-up MUST suppress Swarm
    const sessionId = h.createdSessions[0]!.sessionId
    const liveAgent = h.agents.get(sessionId) as { session: Session }
    ;(liveAgent.session.append as (type: string, data: unknown) => unknown)('team/mode', {
      enabled: true,
    })

    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_peer_hop_1',
      chatId: 'oc_team_1',
      chatType: 'group',
      rootId: 'om_root_swarm',
      parentId: 'om_root_swarm',
      threadId: 'omt_swarm_1',
      msgType: 'text',
      senderOpenId: 'ou_peer_bot',
      senderType: 'bot',
      text: '@_user_1 请复核一下刚才的结论',
      rawContent: '{}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'TeamBot' }],
      imageKeys: [],
      createTimeMs: Date.now() + 1000,
    })

    expect(h.submittedTurns).toHaveLength(2)
    expect(h.submittedTurns[1]?.swarmHint).toBe('suppress-session')
    expect(h.submittedTurns[1]?.prompt.startsWith('/swarm')).toBe(false)
    await manager.stop()
  })

  it('refuses mid-turn steer fail-closed when decision.swarmMode is one-shot even if steerMode is set', async () => {
    const trySteerActiveTurn = vi.fn(async () => 'steered' as const)
    const steered = await attemptMidTurnSteer({
      host: {
        isDisposed: () => false,
        sessions: { getActor: () => ({ state: 'running' }) },
      } as never,
      registry: {
        executingTurnBySession: new Map([['sess_1', { turn: 1 }]]),
      } as never,
      hydrator: {} as never,
      bot: { id: 'bot_1', autoSteerRunningTurn: true } as never,
      transport: {} as never,
      msg: { messageId: 'om_1', senderOpenId: 'ou_1', senderType: 'user' } as never,
      decision: {
        action: 'agent',
        steerMode: 'auto',
        swarmMode: 'one-shot',
      } as never,
      acquired: {
        isNew: false,
        sessionId: 'sess_1',
        agent: { status: 'running', trySteerActiveTurn },
      } as never,
      selfItem: {} as never,
      activeTurn: { settled: false } as never,
      resolvedChatName: 'Demo',
      isRecovery: false,
    })
    expect(steered).toBe(false)
    expect(trySteerActiveTurn).not.toHaveBeenCalled()
  })

  it('temporarily toggles team/mode for DSH native one-shot and peer-collab suppress, preserving concurrent idempotent /swarm on|off', async () => {
    let midTurnUserCommand: 'on' | 'off' | undefined
    const h = createWorkbenchSwarmHarness({
      agentMode: 'native',
      onTurnStart: ({ agent }) => {
        if (midTurnUserCommand) {
          const target = midTurnUserCommand === 'on'
          midTurnUserCommand = undefined
          // Exercises real idempotent `agentTeams.setEnabled`: same value does NOT append a new
          // `team/mode` event (seq stays identical), so only `userToggleEpoch` protects it!
          void setSessionTeamModeEnabled(h.ctx, agent as never, target, { source: 'user' })
        }
      },
    })
    const manager = createBridgeManager(h.ctx, h.dir, h.store)
    const bot = manager.store.upsertBot({
      id: 'bot_native',
      name: 'NativeBot',
      larkAppId: 'cli_native',
      larkAppSecret: 'sec_native',
      defaultWorkingDir: h.dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      cotEnabled: false,
    })
    manager.store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_nat_group',
      enabled: true,
      collab: {
        enabled: true,
        peers: [{ openId: 'ou_peer_bot', name: 'PeerBot', botId: 'bot_peer' }],
      },
    })

    // Turn 1: one-shot on standard -> enabled during turn, restored to false in finally
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_nat_1',
      chatId: 'oc_nat_group',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@_user_1 /swarm 拆解模块 A 和 B',
      rawContent: '{}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'NativeBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })

    const sid = h.createdSessions[0]!.sessionId
    const session = (h.agents.get(sid) as { session: Session }).session
    expect(h.submittedTurns[0]?.teamEnabledAtStart).toBe(true)
    expect(readSessionTeamMode(session)).toBe(false)

    // Turn 2: concurrent `/swarm on` during one-shot (idempotent no-op on seq!) -> finally MUST preserve true!
    midTurnUserCommand = 'on'
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_nat_2',
      chatId: 'oc_nat_group',
      chatType: 'group',
      rootId: 'om_nat_1',
      parentId: 'om_nat_1',
      threadId: 'omt_nat_1',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '/swarm 再次并行核查',
      rawContent: '{}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now() + 1000,
    })

    expect(h.submittedTurns[1]?.teamEnabledAtStart).toBe(true)
    expect(readSessionTeamMode(session)).toBe(true)

    // Turn 3: peer-collab while session team/mode is true -> temporarily suppressed to false, restored to true in finally
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_nat_3',
      chatId: 'oc_nat_group',
      chatType: 'group',
      rootId: 'om_nat_1',
      parentId: 'om_nat_1',
      threadId: 'omt_nat_1',
      msgType: 'text',
      senderOpenId: 'ou_peer_bot',
      senderType: 'bot',
      text: '@_user_1 请协助复核',
      rawContent: '{}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'NativeBot' }],
      imageKeys: [],
      createTimeMs: Date.now() + 2000,
    })

    expect(h.submittedTurns[2]?.teamEnabledAtStart).toBe(false)
    expect(readSessionTeamMode(session)).toBe(true)

    // Turn 4: concurrent `/swarm off` during peer-collab suppression (idempotent no-op on seq!) -> finally MUST preserve false!
    midTurnUserCommand = 'off'
    await manager.inbound.handleInbound(bot.id, h.transport, {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot',
      messageId: 'om_nat_4',
      chatId: 'oc_nat_group',
      chatType: 'group',
      rootId: 'om_nat_1',
      parentId: 'om_nat_1',
      threadId: 'omt_nat_1',
      msgType: 'text',
      senderOpenId: 'ou_peer_bot',
      senderType: 'bot',
      text: '@_user_1 请继续检查',
      rawContent: '{}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'NativeBot' }],
      imageKeys: [],
      createTimeMs: Date.now() + 3000,
    })

    expect(h.submittedTurns[3]?.teamEnabledAtStart).toBe(false)
    expect(readSessionTeamMode(session)).toBe(false)
    await manager.stop()
  })
})
