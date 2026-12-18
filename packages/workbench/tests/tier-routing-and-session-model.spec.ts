import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIER_ROUTING_CONFIG,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  RECOMMENDED_TIER_ROUTING_TARGETS,
  buildRouteMessageToolSchema,
  buildTriageSystemPrompt,
  hasConfiguredTierRouting,
  parseTriageVerdict,
  resolveEffectiveRouterConfig,
  selectWeightedTierTarget,
  shouldRunTriage,
  type AgentRoutingDecision,
  type TierRoutingConfig,
} from '@workmate/channel-lark'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { RuntimeConcurrencyLimiter } from '../src/runtime-concurrency.js'
import { SessionCoordinator } from '../src/session-coordinator.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { LarkBridgeStore } from '../src/store.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeRecommendedTierRouting(): TierRoutingConfig {
  return {
    ...DEFAULT_TIER_ROUTING_CONFIG,
    enabled: true,
    presetKey: 'recommended',
    bypassTier: 'heavy',
    tiers: {
      lite: { prompt: '', targets: [...RECOMMENDED_TIER_ROUTING_TARGETS.lite] },
      standard: { prompt: '', targets: [...RECOMMENDED_TIER_ROUTING_TARGETS.standard] },
      heavy: { prompt: '', targets: [...RECOMMENDED_TIER_ROUTING_TARGETS.heavy] },
    },
  }
}

describe('Tier routing core & weighted pool scheduling', () => {
  it('defines the exact 3-tier Agy + Codex recommended preset', () => {
    expect(RECOMMENDED_TIER_ROUTING_TARGETS.lite).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-neon', reasoningEffort: 'low', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'low', weight: 30 }),
    ])
    expect(RECOMMENDED_TIER_ROUTING_TARGETS.standard).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-neon', reasoningEffort: 'xhigh', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh', weight: 30 }),
    ])
    expect(RECOMMENDED_TIER_ROUTING_TARGETS.heavy).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'high', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6-astra', reasoningEffort: 'xhigh', weight: 30 }),
    ])
  })

  it('routes new @Bot mentions through triage even under passive_only scope while keeping active sessions zero-overhead', () => {
    const bot = LarkBotConfigSchema.parse({
      id: 'bot-tier',
      name: 'TierBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: '/tmp',
      router: {
        enabled: true,
        scope: 'passive_only',
        tierRouting: makeRecommendedTierRouting(),
      },
    })
    const eff = resolveEffectiveRouterConfig(bot)
    expect(hasConfiguredTierRouting(eff)).toBe(true)

    const mentionDecision: AgentRoutingDecision = {
      action: 'agent',
      trigger: 'mention',
      routeKey: 'cli_demo:oc_team:om_1',
      workingDir: '/tmp',
      workspaceName: 'Demo',
      agentPreset: 'agy',
      sessionMode: 'thread',
      replyMode: 'new-topic',
      useCard: true,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: false,
      turnReminders: [],
      userText: '帮我排查复杂竞态死锁',
      promptText: '帮我排查复杂竞态死锁',
    }

    expect(shouldRunTriage(mentionDecision, eff, { hasActiveWorker: false })).toBe(true)
    expect(shouldRunTriage(mentionDecision, eff, { hasActiveWorker: true })).toBe(false)

    // When a group pins its own primary runtime (runtimeMode='override') while keeping
    // router.mode='inherit', inherited bot tierRouting must not hijack the group runtime.
    const runtimePinnedGroup = LarkGroupConfigSchema.parse({
      key: 'bot-tier:oc_pinned',
      botId: 'bot-tier',
      chatId: 'oc_pinned',
      runtimeMode: 'override',
      agentPreset: 'codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'xhigh',
      router: { mode: 'inherit' },
    })
    const effPinnedGroup = resolveEffectiveRouterConfig(bot, runtimePinnedGroup)
    expect(effPinnedGroup.enabled).toBe(true)
    expect(hasConfiguredTierRouting(effPinnedGroup)).toBe(false)
    expect(shouldRunTriage(mentionDecision, effPinnedGroup, { hasActiveWorker: false })).toBe(false)
  })

  it('attaches tier schema & guide for new sessions and parses tier on handoff verdicts only', () => {
    const schema = buildRouteMessageToolSchema({ includeTier: true })
    const props = schema.parameters.properties as Record<string, { enum?: string[] }>
    expect(props.tier?.enum).toEqual(['lite', 'standard', 'heavy'])

    const prompt = buildTriageSystemPrompt({
      botName: 'TierBot',
      hasActiveWorker: false,
      trigger: 'mention',
      tierRouting: makeRecommendedTierRouting(),
    })
    expect(prompt).toContain('新会话难度分档')
    expect(prompt).toContain('`lite`')
    expect(prompt).toContain('`standard`')
    expect(prompt).toContain('`heavy`')

    const parsedNew = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: JSON.stringify({ action: 'handoff', tier: 'heavy', reason: '复杂并发排障' }),
        },
      ],
      hasActiveWorker: false,
      trigger: 'mention',
    })
    expect(parsedNew).toEqual({
      action: 'handoff',
      tier: 'heavy',
      reason: '复杂并发排障',
    })

    // Existing active session ignores tier so ongoing sessions never auto-switch.
    const parsedActive = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: JSON.stringify({ action: 'handoff', tier: 'lite', reason: '继续追问' }),
        },
      ],
      hasActiveWorker: true,
      trigger: 'active-thread',
    })
    expect(parsedActive.tier).toBeUndefined()
  })

  it('selects weighted targets while preferring idle and healthy candidates without downgrading tier', () => {
    const tierRouting = makeRecommendedTierRouting()

    // Deterministic RNG splits 50/50 cleanly.
    const first = selectWeightedTierTarget({ tier: 'heavy', tierRouting, random: () => 0.1 })
    const second = selectWeightedTierTarget({ tier: 'heavy', tierRouting, random: () => 0.9 })
    expect(first?.target.agentPreset).toBe('agy')
    expect(first?.target.model).toBe('gemini-4-carbon')
    expect(second?.target.agentPreset).toBe('codex')
    expect(second?.target.model).toBe('gpt-6-astra')

    // When agy is saturated, selector avoids busy target even when RNG would have picked agy.
    const busyAvoid = selectWeightedTierTarget({
      tier: 'heavy',
      tierRouting,
      hasConcurrencyCapacity: (t) => t.agentPreset !== 'agy',
      random: () => 0.01,
    })
    expect(busyAvoid?.target.agentPreset).toBe('codex')
    expect(busyAvoid?.avoidedBusy).toBe(true)

    // When codex is in cooldown, selector routes to healthy agy.
    const cooldownAvoid = selectWeightedTierTarget({
      tier: 'heavy',
      tierRouting,
      isInCooldown: (t) => t.agentPreset === 'codex',
      random: () => 0.99,
    })
    expect(cooldownAvoid?.target.agentPreset).toBe('agy')
    expect(cooldownAvoid?.avoidedCooldown).toBe(true)

    // RuntimeConcurrencyLimiter.hasCapacity tracks saturation accurately.
    const limiter = new RuntimeConcurrencyLimiter(1)
    expect(limiter.hasCapacity('codex')).toBe(true)
  })
})

describe('Session pinning & session-level /model with profile-specific real model lists', () => {
  it('keeps routed runtime/model pinned across follow-up turns even when group default differs', async () => {
    const dir = makeTempDir('dsh-lark-pin-')
    const store = new LarkBridgeStore(dir)
    const bot = LarkBotConfigSchema.parse({
      id: 'bot-pin',
      name: 'PinBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      defaultWorkingDir: dir,
    })
    store.upsertBot(bot)

    const selectCalls: unknown[] = []
    const createdAgents = new Map<string, Agent>()
    const createMock = vi.fn(async (opts: { sessionId: string; agentOptions?: Record<string, unknown> }) => {
      let currentSel = {
        provider: String(opts.agentOptions?.provider ?? 'codex-cli'),
        model: String(opts.agentOptions?.model ?? 'gpt-6-astra'),
        ...(opts.agentOptions?.reasoningEffort
          ? { reasoningEffort: opts.agentOptions.reasoningEffort }
          : {}),
      }
      const agent = {
        id: opts.sessionId,
        status: 'idle',
        session: { header: { cwd: dir }, append: vi.fn(), snapshotEvents: () => [] },
        model: {
          current: () => currentSel,
          select: (next: typeof currentSel) => {
            selectCalls.push(next)
            currentSel = next
          },
        },
        cancel: vi.fn(),
      } as unknown as Agent
      createdAgents.set(opts.sessionId, agent)
      return { agent, dispose: vi.fn(async () => {}) } as unknown as AgentHandle
    })

    const ctx = {
      agents: {
        create: createMock,
        get: (sid: string) => createdAgents.get(sid),
        resume: vi.fn(),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async (input: { agentPreset: string; explicitModel?: string; explicitReasoningEffort?: string }) => ({
        isExternal: true,
        provider: `${input.agentPreset}-cli`,
        model: input.explicitModel ?? 'default',
        ...(input.explicitReasoningEffort ? { reasoningEffort: input.explicitReasoningEffort } : {}),
        mountPreset: vi.fn(async () => {}),
      })),
      providerFor: (preset: string) => `${preset}-cli`,
    } as unknown as RuntimeCatalog

    const workspaces = {
      attachSession: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => true),
    } as unknown as WorkspaceGrouping

    const coordinator = new SessionCoordinator({
      ctx,
      store,
      runtimes,
      workspaces,
      instrumentAgent: vi.fn(),
      disposeReminderHandle: vi.fn(async () => {}),
    })

    const msg = {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      messageId: 'om_turn1',
      chatId: 'oc_team',
      chatType: 'group',
      msgType: 'text',
      senderType: 'user' as const,
      text: '深挖死锁根因',
      rawContent: '{}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    // Turn 1: tier routing selects codex / gpt-6-astra / xhigh and pins it.
    const turn1 = await coordinator.acquireAgent(bot, msg, {
      action: 'agent',
      trigger: 'mention',
      routeKey: 'cli_demo:oc_team:om_turn1',
      workingDir: dir,
      workspaceName: '研发群',
      agentPreset: 'codex',
      model: 'gpt-6-astra',
      reasoningEffort: 'xhigh',
      runtimePinned: true,
      routedTier: 'heavy',
      sessionMode: 'thread',
      replyMode: 'new-topic',
      useCard: true,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: false,
      turnReminders: [],
      userText: '深挖死锁根因',
      promptText: '深挖死锁根因',
    })
    expect(turn1.isNew).toBe(true)
    const saved = store.getBinding('cli_demo:oc_team:om_turn1')
    expect(saved?.agentPreset).toBe('codex')
    expect(saved?.model).toBe('gpt-6-astra')
    expect(saved?.reasoningEffort).toBe('xhigh')
    expect(saved?.runtimePinned).toBe(true)
    expect(saved?.routedTier).toBe('heavy')

    // Turn 2: follow-up decision carries bot default (agy / gemini-4-neon / low),
    // but coordinator MUST resume the pinned codex session without rebuilding or resetting model!
    const turn2 = await coordinator.acquireAgent(
      bot,
      { ...msg, messageId: 'om_turn2', rootId: 'om_turn1' },
      {
        action: 'agent',
        trigger: 'active-thread',
        routeKey: 'cli_demo:oc_team:om_turn1',
        workingDir: dir,
        workspaceName: '研发群',
        agentPreset: 'agy',
        model: 'gemini-4-neon',
        reasoningEffort: 'low',
        sessionMode: 'thread',
        replyMode: 'new-topic',
        useCard: true,
        sendIntermediateMessages: false,
        allowSilentEmptyReply: false,
        autoCloseAfterCompletion: false,
        turnReminders: [],
        userText: '顺便看下锁顺序',
        promptText: '顺便看下锁顺序',
      },
    )
    expect(turn2.isNew).toBe(false)
    expect(turn2.sessionId).toBe(turn1.sessionId)
    expect(createMock).toHaveBeenCalledTimes(1)
    expect(selectCalls).toHaveLength(0)

    store.close()
  })

  it('lists and switches real profile-specific models via group /model without modifying group/bot defaults', async () => {
    const dir = makeTempDir('dsh-lark-model-cmd-')
    const store = new LarkBridgeStore(dir)
    const bot = LarkBotConfigSchema.parse({
      id: 'bot-proxy',
      name: 'ProxyBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      runtimeProfileId: 'custom-proxy',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      defaultWorkingDir: dir,
    })
    const group = LarkGroupConfigSchema.parse({
      key: 'bot-proxy:oc_team',
      botId: 'bot-proxy',
      chatId: 'oc_team',
      enabled: true,
      runtimeMode: 'override',
      agentPreset: 'agy',
      runtimeProfileId: 'custom-proxy',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
    })
    store.upsertBot(bot)
    store.upsertGroup(group)
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_topic',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'session-proxy-1',
      agentPreset: 'agy',
      runtimeProfileId: 'custom-proxy',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      runtimePinned: true,
      routedTier: 'lite',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })

    let liveSel = { provider: 'agy-cli', model: 'gemini-4-neon', reasoningEffort: 'low' as string | undefined }
    const selectSpy = vi.fn((next: typeof liveSel) => {
      liveSel = next
    })
    const liveAgent = {
      id: 'session-proxy-1',
      status: 'idle',
      model: {
        current: () => liveSel,
        select: selectSpy,
      },
      cancel: vi.fn(),
    } as unknown as Agent

    // Simulate real proxy profile returning ONLY its live available models (excluding non-proxy models).
    const listAvailableModelsForPreset = vi.fn(async (presetId: string, profileId?: string) => {
      if (presetId === 'agy' && profileId === 'custom-proxy') {
        return {
          isExternal: true,
          provider: 'agy-cli',
          models: [
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'agy-cli', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
            { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'agy-cli', reasoningEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          ],
        }
      }
      return {
        isExternal: true,
        provider: 'agy-cli',
        models: [
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'agy-cli', reasoningEfforts: ['low', 'high'] },
        ],
      }
    })

    const host = {
      ctx: { agents: { get: (sid: string) => (sid === 'session-proxy-1' ? liveAgent : undefined) } } as unknown as Context,
      store,
      runtimes: {
        listAvailableModelsForPreset,
        resolveAgentLaunch: vi.fn(async () => ({ isExternal: true, provider: 'agy-cli', mountPreset: vi.fn() })),
        providerFor: () => 'agy-cli',
      } as unknown as RuntimeCatalog,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid: string) => `https://dsh.example.com/#session=${sid}`,
      runTurn: vi.fn(async () => ''),
    }

    const replies: string[] = []
    const sendCmd = async (args: string) => {
      await handleSlashCommand(host, {
        bot,
        group,
        chatType: 'group',
        senderOpenId: 'ou_member',
        command: { name: 'model', args },
        routeKey: 'cli_demo:oc_team:om_topic',
        workingDir: dir,
        workspaceName: '研发群',
        reply: async (text) => {
          replies.push(text)
        },
      })
    }

    // 1. No-arg `/model` displays ONLY the live profile models (not base agy models).
    await sendCmd('')
    expect(listAvailableModelsForPreset).toHaveBeenCalledWith('agy', 'custom-proxy')
    expect(replies.at(-1)).toContain('agy (custom-proxy)')
    expect(replies.at(-1)).toContain('可用模型（共 2 个）：')
    expect(replies.at(-1)).not.toContain('真实可用模型')
    expect(replies.at(-1)).toContain('gemini-4-neon')
    expect(replies.at(-1)).toContain('gemini-4-carbon')
    expect(replies.at(-1)).not.toContain('claude-opus-5-5')

    // 2. Rejects model unavailable on this proxy profile.
    await sendCmd('claude-opus-5-5')
    expect(replies.at(-1)).toContain('未找到模型')
    expect(replies.at(-1)).toContain('当前可用模型：')
    expect(replies.at(-1)).not.toContain('真实可用模型')
    expect(selectSpy).not.toHaveBeenCalled()

    // 3. Rejects unsupported reasoning effort on target model.
    await sendCmd('gemini-4-carbon xhigh')
    expect(replies.at(-1)).toContain('不支持思考强度 "xhigh"')
    expect(selectSpy).not.toHaveBeenCalled()

    // 4. Valid model + effort switches ONLY current session & binding, NOT group or bot defaults.
    await sendCmd('gemini-4-carbon high')
    expect(selectSpy).toHaveBeenCalledWith({
      provider: 'agy-cli',
      model: 'gemini-4-carbon',
      reasoningEffort: 'high',
    })
    expect(replies.at(-1)).toContain('仅对本会话生效')
    expect(store.getBinding('cli_demo:oc_team:om_topic')?.model).toBe('gemini-4-carbon')
    expect(store.getBinding('cli_demo:oc_team:om_topic')?.reasoningEffort).toBe('high')
    expect(store.getBinding('cli_demo:oc_team:om_topic')?.runtimePinned).toBe(true)
    // Group and bot defaults MUST remain untouched!
    expect(store.getGroup('bot-proxy', 'oc_team')?.model).toBe('gemini-4-neon')
    expect(store.getGroup('bot-proxy', 'oc_team')?.reasoningEffort).toBe('low')
    expect(store.getBot('bot-proxy')?.model).toBe('gemini-4-neon')

    store.close()
  })
})

describe('Group /model without active session, admin gate & SSOT /status model/effort resolution', () => {
  it('allows read-only /model in group without active session and resolves real defaults & effort boundaries for /model and /status', async () => {
    const dir = makeTempDir('dsh-lark-group-model-ro-')
    const store = new LarkBridgeStore(dir)
    const bot = store.upsertBot({
      id: 'bot-ro',
      name: 'ReadOnlyBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      defaultWorkingDir: dir,
      adminUsers: ['ou_admin'],
    })
    const group = store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_team',
      chatName: '研发群',
      enabled: true,
    })

    const listAvailableModelsForPreset = vi.fn(async (presetId: string, profileId?: string) => {
      if (presetId === 'agy' && profileId === 'fast-profile') {
        return {
          isExternal: true,
          provider: 'agy-cli',
          models: [
            {
              id: 'fast-no-effort',
              name: 'Fast Model',
              provider: 'agy-cli',
              reasoningEfforts: [],
              defaultEffort: 'medium',
              isDefault: true,
            },
          ],
        }
      }
      if (presetId === 'agy' && profileId === 'custom-proxy') {
        return {
          isExternal: true,
          provider: 'agy-cli',
          models: [
            {
              id: 'gemini-4-carbon',
              name: 'Gemini 4 Carbon',
              provider: 'agy-cli',
              reasoningEfforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
            },
          ],
        }
      }
      return {
        isExternal: true,
        provider: 'agy-cli',
        models: [
          {
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            provider: 'agy-cli',
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
            isDefault: true,
          },
          {
            id: 'fast-no-effort',
            name: 'Fast Model',
            provider: 'agy-cli',
            reasoningEfforts: [],
            defaultEffort: 'low',
          },
        ],
      }
    })

    const resolveAgentLaunch = vi.fn(async (input: { agentPreset: string; runtimeProfileId?: string; explicitModel?: string }) => {
      if (input.agentPreset === 'agy' && input.runtimeProfileId === 'custom-proxy') {
        return {
          isExternal: true,
          provider: 'agy-cli',
          model: input.explicitModel ?? 'gemini-4-carbon',
          reasoningEffort: 'high',
          mountPreset: vi.fn(async () => {}),
        }
      }
      return {
        isExternal: true,
        provider: 'agy-cli',
        ...(input.explicitModel ? { model: input.explicitModel } : {}),
        mountPreset: vi.fn(async () => {}),
      }
    })

    const host = {
      ctx: { agents: { get: () => undefined } } as unknown as Context,
      store,
      runtimes: {
        listAvailableModelsForPreset,
        resolveAgentLaunch,
        resolveDefaultModel: vi.fn(async () => 'gemini-4-neon'),
        providerFor: () => 'agy-cli',
      } as unknown as RuntimeCatalog,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid: string) => `https://dsh.example.com/#session=${sid}`,
      runTurn: vi.fn(async () => ''),
    }

    const replies: string[] = []
    const send = async (
      name: 'model' | 'status',
      args: string,
      overrideGroup = group,
      senderOpenId = 'ou_member',
    ) => {
      await handleSlashCommand(host, {
        bot,
        group: overrideGroup,
        chatType: 'group',
        chatId: 'oc_team',
        senderOpenId,
        senderType: 'user',
        command: { name, args },
        routeKey: 'cli_demo:oc_team:om_top_1',
        workingDir: dir,
        workspaceName: '研发群',
        reply: async (text) => {
          replies.push(text)
        },
      })
    }

    // 1. Inherited bot defaults (no explicit model/effort) -> resolves catalog default + (默认 high)
    await send('model', '')
    expect(replies.at(-1)).toContain('当前运行时：agy（数字伙伴默认配置）')
    expect(replies.at(-1)).toContain('当前模型：gemini-4-neon (默认 high)')
    expect(replies.at(-1)).toContain('- gemini-4-neon (Gemini 4 Neon) [low/medium/high/xhigh]  ← 当前')
    expect(replies.at(-1)).toContain('修改本群默认模型，仅限管理员')
    expect(replies.at(-1)).toContain('/model inherit')

    await send('status', '')
    expect(replies.at(-1)).toContain('当前没有活跃会话')
    expect(replies.at(-1)).toContain('生效运行时：agy（gemini-4-neon (默认 high)）')

    // 2. Profile defaultModel + defaultReasoningEffort via resolveAgentLaunch
    const proxyGroup = store.upsertGroup({
      ...group,
      runtimeMode: 'override',
      agentPreset: 'agy',
      runtimeProfileId: 'custom-proxy',
      model: '',
      reasoningEffort: '',
    })
    await send('model', '', proxyGroup)
    expect(replies.at(-1)).toContain('当前运行时：agy (custom-proxy)（群独立配置）')
    expect(replies.at(-1)).toContain('当前模型：gemini-4-carbon (high)')
    expect(replies.at(-1)).toContain('- gemini-4-carbon (Gemini 4 Carbon) [low/medium/high]  ← 当前')

    await send('status', '', proxyGroup)
    expect(replies.at(-1)).toContain('生效运行时：agy (custom-proxy)（gemini-4-carbon (high) · 群独立配置）')

    // 3. Model with reasoningEfforts: [] MUST NOT fabricate default effort in /model or /status
    const fastGroup = store.upsertGroup({
      ...group,
      runtimeMode: 'override',
      agentPreset: 'agy',
      runtimeProfileId: 'fast-profile',
      model: '',
      reasoningEffort: '',
    })
    await send('model', '', fastGroup)
    expect(replies.at(-1)).toContain('当前模型：fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('medium')

    await send('status', '', fastGroup)
    expect(replies.at(-1)).toContain('生效运行时：agy (fast-profile)（fast-no-effort · 群独立配置）')
    expect(replies.at(-1)).not.toContain('medium')

    // 4. Pinned active session on non-effort model MUST NOT leak group default effort into /status
    const explicitGroup = store.upsertGroup({
      ...group,
      runtimeMode: 'override',
      agentPreset: 'agy',
      runtimeProfileId: '',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    })
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_pinned',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'session-pinned-no-effort',
      agentPreset: 'agy',
      model: 'fast-no-effort',
      runtimePinned: true,
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    await handleSlashCommand(host, {
      bot,
      group: explicitGroup,
      chatType: 'group',
      chatId: 'oc_team',
      senderOpenId: 'ou_member',
      senderType: 'user',
      command: { name: 'status', args: '' },
      routeKey: 'cli_demo:oc_team:om_pinned',
      workingDir: dir,
      workspaceName: '研发群',
      reply: async (text) => {
        replies.push(text)
      },
    })
    expect(replies.at(-1)).toContain('模型：fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('xhigh')
    expect(replies.at(-1)).not.toContain('low')

    store.close()
  })

  it('enforces fail-closed admin gate before catalog probing and lets human admins switch & inherit group default model while preserving collab team runtime/profile override', async () => {
    const dir = makeTempDir('dsh-lark-group-model-admin-')
    const store = new LarkBridgeStore(dir)
    const bot = store.upsertBot({
      id: 'bot-team-member',
      name: 'BuilderBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      defaultWorkingDir: dir,
      adminUsers: ['ou_admin'],
    })
    const leaderBot = store.upsertBot({
      id: 'bot-team-leader',
      name: 'LeaderBot',
      larkAppId: 'cli_demo_leader',
      larkAppSecret: 'sec_demo_leader',
      agentPreset: 'agy',
      defaultWorkingDir: dir,
    })
    store.mergeDiscoveredChats(bot.id, [{ chatId: 'oc_team_collab', name: '协作研发群' }])
    store.mergeDiscoveredChats(leaderBot.id, [{ chatId: 'oc_team_collab', name: '协作研发群' }])
    store.upsertCollabTeam({
      id: 'team-dev',
      name: 'Dev Team',
      sharedPrompt: 'Shared team charter',
      coordinatorMemberId: 'm_leader',
      members: [
        {
          memberId: 'm_leader',
          botId: leaderBot.id,
          roleName: 'Leader',
          rolePrompt: 'Lead the team',
        },
        {
          memberId: 'm_builder',
          botId: bot.id,
          roleName: 'Builder',
          rolePrompt: 'Build carefully',
          runtimeOverride: {
            agentPreset: 'codex',
            runtimeProfileId: 'ark-proxy',
            model: 'gpt-6.1-sol',
            reasoningEffort: 'low',
          },
        },
      ],
    })
    store.upsertCollabTeamBinding({
      teamId: 'team-dev',
      chatId: 'oc_team_collab',
      workspaceName: '协作研发群',
      enabled: true,
    })

    // Effective group inherits team runtime override while raw group record does not exist yet
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()
    const effectiveBefore = store.getEffectiveGroup(bot.id, 'oc_team_collab')
    expect(effectiveBefore?.runtimeMode).toBe('override')
    expect(effectiveBefore?.agentPreset).toBe('codex')
    expect(effectiveBefore?.runtimeProfileId).toBe('ark-proxy')
    expect(effectiveBefore?.model).toBe('gpt-6.1-sol')

    const listAvailableModelsForPreset = vi.fn(async (presetId: string, profileId?: string) => {
      if (presetId === 'codex' && profileId === 'ark-proxy') {
        return {
          isExternal: true,
          provider: 'codex-cli',
          models: [
            {
              id: 'gpt-6.1-sol',
              name: 'GPT-6.1 Sol',
              provider: 'codex-cli',
              reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'medium',
              isDefault: true,
            },
            {
              id: 'gpt-6-astra',
              name: 'GPT-6 Astra',
              provider: 'codex-cli',
              reasoningEfforts: ['medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
            {
              id: 'fast-lite',
              name: 'Fast Lite',
              provider: 'codex-cli',
              reasoningEfforts: [],
            },
          ],
        }
      }
      return { isExternal: true, provider: 'agy-cli', models: [] }
    })

    const host = {
      ctx: { agents: { get: () => undefined } } as unknown as Context,
      store,
      runtimes: {
        listAvailableModelsForPreset,
        resolveAgentLaunch: vi.fn(async () => ({
          isExternal: true,
          provider: 'codex-cli',
          mountPreset: vi.fn(async () => {}),
        })),
        providerFor: () => 'codex-cli',
      } as unknown as RuntimeCatalog,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid: string) => `https://dsh.example.com/#session=${sid}`,
      runTurn: vi.fn(async () => ''),
    }

    const replies: string[] = []
    const runModel = async (opts: {
      readonly args: string
      readonly senderOpenId?: string
      readonly senderType?: 'user' | 'bot'
      readonly chatId?: string
      readonly omitGroup?: boolean
    }) => {
      const currentGroup = opts.omitGroup
        ? undefined
        : store.getEffectiveGroup(bot.id, opts.chatId ?? 'oc_team_collab')
      await handleSlashCommand(host, {
        bot: store.getBot(bot.id)!,
        ...(currentGroup ? { group: currentGroup } : {}),
        chatType: 'group',
        ...(opts.chatId !== undefined ? { chatId: opts.chatId } : { chatId: 'oc_team_collab' }),
        ...(opts.senderOpenId !== undefined ? { senderOpenId: opts.senderOpenId } : {}),
        ...(opts.senderType !== undefined ? { senderType: opts.senderType } : {}),
        command: { name: 'model', args: opts.args },
        routeKey: 'cli_demo:oc_team_collab:om_top_1',
        workingDir: dir,
        workspaceName: '协作研发群',
        reply: async (text) => {
          replies.push(text)
        },
      })
    }

    // 1. Non-admin human rejected BEFORE probing model catalog
    await runModel({ args: 'gpt-6-astra xhigh', senderOpenId: 'ou_member', senderType: 'user' })
    expect(replies.at(-1)).toContain('仅数字伙伴「BuilderBot」配置的管理员')
    expect(replies.at(-1)).toContain('如需临时切换单话题模型')
    expect(listAvailableModelsForPreset).not.toHaveBeenCalled()
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    // Non-admin also cannot run /model inherit
    await runModel({ args: 'inherit', senderOpenId: 'ou_member', senderType: 'user' })
    expect(replies.at(-1)).toContain('管理员')
    expect(listAvailableModelsForPreset).not.toHaveBeenCalled()

    // 2. Bot sender rejected EVEN IF senderOpenId matches adminUsers
    await runModel({ args: 'gpt-6-astra xhigh', senderOpenId: 'ou_admin', senderType: 'bot' })
    expect(replies.at(-1)).toContain('仅人类管理员')
    expect(listAvailableModelsForPreset).not.toHaveBeenCalled()
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    // 3. Missing senderOpenId rejected
    await runModel({ args: 'gpt-6-astra', senderType: 'user' })
    expect(replies.at(-1)).toContain('仅人类管理员')
    expect(listAvailableModelsForPreset).not.toHaveBeenCalled()

    // 4. Missing chatId + group fails closed before probing
    await runModel({ args: 'gpt-6-astra', senderOpenId: 'ou_admin', senderType: 'user', chatId: '', omitGroup: true })
    expect(replies.at(-1)).toContain('无法识别当前群聊 ID')
    expect(listAvailableModelsForPreset).not.toHaveBeenCalled()

    // 5. Human admin: invalid model & invalid effort rejected without writing group config
    await runModel({ args: 'nonexistent-model', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('未找到模型')
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    await runModel({ args: 'gpt-6-astra low', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('不支持思考强度 "low"')
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    await runModel({ args: 'fast-lite high', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('不支持手动调节思考强度')
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    // /model inherit with extra effort argument is NOT hijacked as inherit reset
    await runModel({ args: 'inherit high', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('未找到模型 "inherit"')
    expect(store.getGroup(bot.id, 'oc_team_collab')).toBeUndefined()

    // 6. Human admin switches group default model: preserves effectivePreset + effectiveProfileId,
    //    never mutates bot global default, and does not persist synthetic team role into raw group.
    await runModel({ args: 'gpt-6-astra xhigh', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('本群默认模型已切换为 GPT-6 Astra (gpt-6-astra) · 思考强度 xhigh')
    expect(replies.at(-1)).toContain('运行时 codex (ark-proxy)')
    expect(replies.at(-1)).toContain('仅对本群生效，不影响其他群与全局默认')

    const rawAfterSwitch = store.getGroup(bot.id, 'oc_team_collab')
    expect(rawAfterSwitch?.runtimeMode).toBe('override')
    expect(rawAfterSwitch?.agentPreset).toBe('codex')
    expect(rawAfterSwitch?.runtimeProfileId).toBe('ark-proxy')
    expect(rawAfterSwitch?.model).toBe('gpt-6-astra')
    expect(rawAfterSwitch?.reasoningEffort).toBe('xhigh')
    expect(rawAfterSwitch?.role.mode).toBe('inherit')
    // Bot global default MUST remain untouched!
    expect(store.getBot(bot.id)?.agentPreset).toBe('agy')
    expect(store.getBot(bot.id)?.model).toBe('gemini-4-neon')
    expect(store.getBot(bot.id)?.reasoningEffort).toBe('medium')

    // 7. Human admin runs `/model inherit` -> resets rawGroup to inherit and restores team override
    await runModel({ args: 'inherit', senderOpenId: 'ou_admin', senderType: 'user' })
    expect(replies.at(-1)).toContain('本群模型配置已恢复跟随默认')
    expect(replies.at(-1)).toContain('codex (ark-proxy) · gpt-6.1-sol (low)')

    const rawAfterInherit = store.getGroup(bot.id, 'oc_team_collab')
    expect(rawAfterInherit?.runtimeMode).toBe('inherit')
    expect(rawAfterInherit?.agentPreset).toBe('')
    expect(rawAfterInherit?.runtimeProfileId).toBe('')
    expect(rawAfterInherit?.model).toBe('')
    expect(rawAfterInherit?.reasoningEffort).toBe('')
    const effectiveAfterInherit = store.getEffectiveGroup(bot.id, 'oc_team_collab')
    expect(effectiveAfterInherit?.agentPreset).toBe('codex')
    expect(effectiveAfterInherit?.runtimeProfileId).toBe('ark-proxy')
    expect(effectiveAfterInherit?.model).toBe('gpt-6.1-sol')

    store.close()
  })

  it('does not hijack real model IDs named "default" or "inherit" and restores plain group inherit to bot default', async () => {
    const dir = makeTempDir('dsh-lark-group-model-edge-')
    const store = new LarkBridgeStore(dir)
    const bot = store.upsertBot({
      id: 'bot-edge',
      name: 'EdgeBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      defaultWorkingDir: dir,
      adminUsers: ['ou_admin'],
    })
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_plain',
      chatName: '普通群',
      enabled: true,
    })

    let catalogModels = [
      { id: 'default', name: 'Default Alias Model', provider: 'agy-cli', reasoningEfforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'agy-cli', reasoningEfforts: ['low', 'high'], defaultEffort: 'high' },
    ]
    const host = {
      ctx: { agents: { get: () => undefined } } as unknown as Context,
      store,
      runtimes: {
        listAvailableModelsForPreset: vi.fn(async () => ({
          isExternal: true,
          provider: 'agy-cli',
          models: catalogModels,
        })),
        resolveAgentLaunch: vi.fn(async () => ({ isExternal: true, provider: 'agy-cli', mountPreset: vi.fn() })),
        providerFor: () => 'agy-cli',
      } as unknown as RuntimeCatalog,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid: string) => `https://dsh.example.com/#session=${sid}`,
      runTurn: vi.fn(async () => ''),
    }

    const replies: string[] = []
    const sendAdmin = async (args: string) => {
      await handleSlashCommand(host, {
        bot: store.getBot(bot.id)!,
        group: store.getEffectiveGroup(bot.id, 'oc_plain'),
        chatType: 'group',
        chatId: 'oc_plain',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        command: { name: 'model', args },
        routeKey: 'cli_demo:oc_plain:om_1',
        workingDir: dir,
        workspaceName: '普通群',
        reply: async (text) => {
          replies.push(text)
        },
      })
    }

    // Real model ID "default" must switch group model instead of being hijacked as inherit
    await sendAdmin('default low')
    expect(replies.at(-1)).toContain('本群默认模型已切换为 Default Alias Model (default) · 思考强度 low')
    expect(store.getGroup(bot.id, 'oc_plain')?.runtimeMode).toBe('override')
    expect(store.getGroup(bot.id, 'oc_plain')?.model).toBe('default')
    expect(store.getGroup(bot.id, 'oc_plain')?.reasoningEffort).toBe('low')

    // Plain group `/model inherit` restores bot default model and effort
    await sendAdmin('inherit')
    expect(replies.at(-1)).toContain('本群模型配置已恢复跟随默认（当前生效：agy · gemini-4-neon (high)')
    expect(store.getGroup(bot.id, 'oc_plain')?.runtimeMode).toBe('inherit')
    expect(store.getGroup(bot.id, 'oc_plain')?.model).toBe('')

    // If a catalog actually exposes a real model named "inherit", do not hijack it
    catalogModels = [
      ...catalogModels,
      { id: 'inherit', name: 'Inherit Model', provider: 'agy-cli', reasoningEfforts: [], defaultEffort: '' },
    ]
    await sendAdmin('inherit')
    expect(replies.at(-1)).toContain('本群默认模型已切换为 Inherit Model (inherit)')
    expect(store.getGroup(bot.id, 'oc_plain')?.runtimeMode).toBe('override')
    expect(store.getGroup(bot.id, 'oc_plain')?.model).toBe('inherit')

    store.close()
  })

  it('reads (model, effort) pairwise without mixing group effective effort into no-effort sessions or leaking drifted preset/profile defaults', async () => {
    const dir = makeTempDir('dsh-lark-model-pairwise-')
    const store = new LarkBridgeStore(dir)
    const bot = store.upsertBot({
      id: 'bot-pair',
      name: 'PairBot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      agentPreset: 'agy',
      defaultWorkingDir: dir,
      adminUsers: ['ou_admin'],
    })

    const groupWithXhigh = store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_team',
      chatName: '研发群',
      enabled: true,
      runtimeMode: 'override',
      agentPreset: 'agy',
      runtimeProfileId: '',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    })

    const liveAgents = new Map<string, Agent>()
    const registerLiveAgent = (
      sessionId: string,
      sel: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
    ) => {
      liveAgents.set(sessionId, {
        id: sessionId,
        status: 'idle',
        model: {
          current: () => sel,
          select: vi.fn(),
        },
        cancel: vi.fn(),
      } as unknown as Agent)
    }

    const host = {
      ctx: {
        agents: { get: (sid: string) => liveAgents.get(sid) },
      } as unknown as Context,
      store,
      runtimes: {
        listAvailableModelsForPreset: vi.fn(async (presetId: string, profileId?: string) => {
          if (presetId === 'agy' && !profileId) {
            return {
              isExternal: true,
              provider: 'agy-cli',
              models: [
                {
                  id: 'gemini-4-neon',
                  name: 'Gemini 4 Neon',
                  provider: 'agy-cli',
                  reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
                {
                  id: 'fast-no-effort',
                  name: 'Fast No Effort',
                  provider: 'agy-cli',
                  reasoningEfforts: [],
                },
              ],
            }
          }
          return {
            isExternal: true,
            provider: `${presetId}-cli`,
            models: [
              {
                id: 'gpt-6-astra',
                name: 'GPT-6 Astra',
                provider: `${presetId}-cli`,
                reasoningEfforts: ['high', 'xhigh'],
                defaultEffort: 'high',
                isDefault: true,
              },
            ],
          }
        }),
        resolveAgentLaunch: vi.fn(async (input: { agentPreset: string; explicitModel?: string }) => ({
          isExternal: true,
          provider: `${input.agentPreset}-cli`,
          ...(input.explicitModel ? { model: input.explicitModel } : {}),
          mountPreset: vi.fn(async () => {}),
        })),
        resolveDefaultModel: vi.fn(async (presetId: string) =>
          presetId === 'agy' ? 'gemini-4-neon' : 'gpt-6-astra',
        ),
        providerFor: (presetId: string) => `${presetId}-cli`,
      } as unknown as RuntimeCatalog,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid: string) => `https://dsh.example.com/#session=${sid}`,
      runTurn: vi.fn(async () => ''),
    }

    const replies: string[] = []
    const send = async (
      name: 'status' | 'model',
      routeKey: string,
      groupOverride = groupWithXhigh,
    ) => {
      await handleSlashCommand(host, {
        bot,
        group: groupOverride,
        chatType: 'group',
        chatId: 'oc_team',
        senderOpenId: 'ou_member',
        senderType: 'user',
        command: { name, args: '' },
        routeKey,
        workingDir: dir,
        workspaceName: '研发群',
        reply: async (text) => {
          replies.push(text)
        },
      })
    }

    // 1a. Live unpinned session on reasoningEfforts: [] model MUST NOT mix group's new `xhigh`
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_live_no_effort',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'sess-live-no-effort',
      agentPreset: 'agy',
      model: 'fast-no-effort',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    registerLiveAgent('sess-live-no-effort', {
      provider: 'agy-cli',
      model: 'fast-no-effort',
    })
    await send('status', 'cli_demo:oc_team:om_live_no_effort')
    expect(replies.at(-1)).toContain('模型：agy-cli/fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('xhigh')
    await send('model', 'cli_demo:oc_team:om_live_no_effort')
    expect(replies.at(-1)).toContain('当前模型：fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('当前模型：fast-no-effort (')
    expect(replies.at(-1)).toContain('- fast-no-effort (Fast No Effort)  ← 当前')

    // 1b. Live session whose model differs from binding.model MUST NOT inherit binding's effort
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_live_mismatch',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'sess-live-mismatch',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    registerLiveAgent('sess-live-mismatch', {
      provider: 'agy-cli',
      model: 'fast-no-effort',
    })
    await send('status', 'cli_demo:oc_team:om_live_mismatch')
    expect(replies.at(-1)).toContain('模型：agy-cli/fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('high')

    // 1c. Live session with same model (case-insensitive) and empty selEffort preserves binding.reasoningEffort
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_live_same_case',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'sess-live-same-case',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    registerLiveAgent('sess-live-same-case', {
      provider: 'agy-cli',
      model: 'Gemini-4-Neon',
    })
    await send('status', 'cli_demo:oc_team:om_live_same_case')
    expect(replies.at(-1)).toContain('模型：agy-cli/Gemini-4-Neon (high)')

    // 1d. Dormant unpinned session with bindModel = fast-no-effort (no bindEffort) MUST NOT inherit group's `xhigh`
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_dormant_no_effort',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'sess-dormant-no-effort',
      agentPreset: 'agy',
      model: 'fast-no-effort',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    await send('status', 'cli_demo:oc_team:om_dormant_no_effort')
    expect(replies.at(-1)).toContain('模型：fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('xhigh')
    await send('model', 'cli_demo:oc_team:om_dormant_no_effort')
    expect(replies.at(-1)).toContain('当前模型：fast-no-effort\n')
    expect(replies.at(-1)).not.toContain('当前模型：fast-no-effort (')
    expect(replies.at(-1)).toContain('- fast-no-effort (Fast No Effort)  ← 当前')

    // 2a. Dormant unpinned session without bindModel MUST NOT inherit effective.model/effort after agentPreset drift
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_dormant_drift',
      botId: bot.id,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: '研发群',
      sessionId: 'sess-dormant-drift',
      agentPreset: 'agy',
      workingDir: dir,
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    const presetDriftedGroup = store.upsertGroup({
      ...groupWithXhigh,
      agentPreset: 'codex',
      runtimeProfileId: '',
      model: 'gpt-6-astra',
      reasoningEffort: 'xhigh',
    })
    await send('status', 'cli_demo:oc_team:om_dormant_drift', presetDriftedGroup)
    expect(replies.at(-1)).toContain('模型：gemini-4-neon (默认 high)')
    expect(replies.at(-1)).not.toContain('gpt-6-astra')
    expect(replies.at(-1)).not.toContain('xhigh')
    await send('model', 'cli_demo:oc_team:om_dormant_drift', presetDriftedGroup)
    expect(replies.at(-1)).toContain('当前运行时：agy')
    expect(replies.at(-1)).toContain('当前模型：gemini-4-neon (默认 high)')
    expect(replies.at(-1)).not.toContain('gpt-6-astra')

    // 2b. Dormant unpinned session without bindModel MUST NOT inherit effective.model/effort after runtimeProfileId drift
    const profileDriftedGroup = store.upsertGroup({
      ...groupWithXhigh,
      agentPreset: 'agy',
      runtimeProfileId: 'custom-proxy',
      model: 'gemini-4-carbon',
      reasoningEffort: 'xhigh',
    })
    await send('status', 'cli_demo:oc_team:om_dormant_drift', profileDriftedGroup)
    expect(replies.at(-1)).toContain('模型：gemini-4-neon (默认 high)')
    expect(replies.at(-1)).not.toContain('gemini-4-carbon')
    expect(replies.at(-1)).not.toContain('xhigh')

    // 2c. When preset & profile match and binding has no explicit model, inherit effective (model, effort) pairwise
    await send('status', 'cli_demo:oc_team:om_dormant_drift', groupWithXhigh)
    expect(replies.at(-1)).toContain('模型：gemini-4-neon (xhigh)')

    store.close()
  })
})
