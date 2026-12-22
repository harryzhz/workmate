import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  describeLarkApiError,
  resolveEffectiveAgentRuntime,
  resolveEffectiveCotConfig,
  type LarkBotConfig,
  type LarkGroupConfig,
  type LarkHistoryMessage,
  type ParsedSlashCommand,
} from '@workmate/channel-lark'
import type { IssuedConsoleLoginLink } from './console-login.js'
import type { MemberIdentityService } from './identity/identity-service.js'
import { handleIdentitySlashAuth } from './identity/slash-auth.js'
import type { UserCancelTurnRequest, UserCancelTurnResult } from './inbound/turn-cancel.js'
import type { PeerStopRequestInput, PeerStopResult } from './peer/types.js'
import type { RuntimeCatalog, RuntimeSwarmCapability } from './runtime-catalog.js'
import type { LarkBridgeStore } from './store.js'
import {
  formatSwarmCapabilityLabel,
  formatUnsupportedSwarmMessage,
  isSessionTeamModeEnabled,
  setSessionTeamModeEnabled,
} from './swarm-mode.js'
import { handleTopicSlashCommand, syncTopicOnCloseCommand } from './topics/topic-commands.js'
import type { NativeTopicService } from './topics/native-topic-service.js'
import type { TopicBoardService } from './topics/topic-board-service.js'
import type { TopicService } from './topics/topic-service.js'
import type { LarkSessionBinding } from './types.js'

/** Everything a slash command needs from the bridge, injected to keep it testable. */
export interface SlashCommandHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly identity?: MemberIdentityService
  readonly topics?: TopicService
  readonly nativeTopics?: NativeTopicService
  readonly topicBoard?: TopicBoardService
  readonly shutdownSignal?: AbortSignal
  unbindRoute(routeKey: string, options?: { archive?: boolean }): Promise<boolean>
  cancelRouteTurns?(input: UserCancelTurnRequest): Promise<UserCancelTurnResult>
  stopTargetPeer?(input: PeerStopRequestInput): Promise<PeerStopResult>
  listThreadMessages?(
    botId: string,
    chatId: string,
    threadOrRootId: string,
    limit: number,
  ): Promise<LarkHistoryMessage[]>
  sessionWebUrl(sessionId: string): string
  issueConsoleLoginLink?(input: {
    readonly botId: string
    readonly botName: string
    readonly adminOpenId: string
  }): IssuedConsoleLoginLink | undefined
  runTurn(agent: Agent, content: ContentBlock[]): Promise<string>
}

export const STOP_ACK_REACTION_EMOJI = 'OK'

export interface SlashCommandInput {
  readonly bot: LarkBotConfig
  readonly group?: LarkGroupConfig
  readonly chatId?: string
  readonly chatType?: 'p2p' | 'group' | string
  readonly messageId?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly parentId?: string
  readonly senderOpenId?: string
  readonly senderUnionId?: string
  readonly senderName?: string
  readonly senderType?: 'user' | 'bot'
  readonly command: ParsedSlashCommand
  readonly routeKey: string
  readonly workingDir: string
  readonly workspaceName: string
  readonly silentIfIdle?: boolean
  readonly onCancelResult?: (
    result: UserCancelTurnResult,
  ) => Promise<{ readonly cascadeCancelled?: number } | void> | { readonly cascadeCancelled?: number } | void
  readonly reply: (text: string) => Promise<void>
  readonly replyCard?: (card: Record<string, unknown>, fallbackText?: string) => Promise<void>
  /** Add a lightweight confirmation reaction to the command message; returns true if accepted. */
  readonly react?: (emojiType: string) => Promise<boolean>
  readonly sendDirectMessage?: (openId: string, text: string) => Promise<void>
}

const P2P_HELP_TEXT = [
  '可用命令：',
  '/status - 查看当前会话、工作区与接管链接',
  '/swarm [<任务> | on | off | status] - 单轮触发蜂群协作，或查看/开关当前会话常驻蜂群模式',
  '/cot [on|off|status] - 查看或开关原生思考过程展示',
  '/console - 获取 WorkMate 控制台一次性登录链接（仅限管理员）',
  '/admin-cli [on|off|status [all]] [伙伴 ID/名称] - 查看或开关管理员 CLI 控制台权限（仅限管理员）',
  '/auth [all|status|<工具名>|complete|verify|git|reset] - 一键或按工具完成本人成员身份沙箱授权',
  '/new - 归档当前会话并开启新会话',
  '/close - 关闭并归档当前会话',
  '/steer <补充内容> - 执行中立即向当前轮次补充信息（不中断本轮）',
  '/cancel（或 /stop） - 中断执行中的任务',
  '/agent <运行时 ID> [启动配置 ID] - 切换数字伙伴默认运行时或启动配置',
  '/model [模型 ID] [思考强度] - 查看可用模型列表或切换当前会话模型',
].join('\n')

const GROUP_HELP_TEXT = [
  '可用命令：',
  '/status - 查看当前会话、工作区与会话链接',
  '/swarm [<任务> | on | off | status] - 单轮触发蜂群协作，或查看/开关当前会话常驻蜂群模式',
  '/agent [运行时 ID [启动配置 ID] | inherit | status] - 查看或切换本群运行时（修改仅限管理员，不影响全局默认）',
  '/model [模型 ID] [思考强度] - 查看本群/当前会话模型与可用列表；活跃话题内切换当前会话，群主消息流修改本群默认（修改群默认仅限管理员，支持 /model inherit 恢复默认）',
  '/cot [on|off|inherit|status] - 查看或开关本群思考过程展示（修改仅限管理员）',
  '/console - 私聊获取 WorkMate 控制台一次性登录链接（仅限管理员）',
  '/admin-cli [on|off|status [all]] [伙伴 ID/名称] - 查看或开关管理员 CLI 控制台权限（仅限管理员）',
  '/auth [all|status|<工具名>|complete|verify|git|reset] - 一键或按工具完成本人成员身份沙箱授权（链接仅私聊发送）',
  '/new - 归档当前会话并开启新会话',
  '/close - 关闭并归档当前会话（群话题同步标为已完成）',
  '/title [新标题] - 查看或修改当前群话题短标题',
  '/tasks（或 /topics） [关键词|active|waiting|done|all|pin|unpin|tab|untab] - 查看任务清单，或开关群顶动态看板与群顶栏标签页',
  '/tasks native [off] - 管理员开启或重新同步本群只读飞书清单，off 停止同步并保留数据',
  '/tasks native retry <确认码> - 仅在管理员核实飞书未创建后重新尝试',
  '/tasks native not-applied <确认码> - 仅在日志证实负责人变更被拒绝或未发出后恢复',
  '/tasks pin（或 /board） - 将动态任务看板加入群 Pin，重复执行可刷新原卡并恢复 Pin',
  '/tasks unpin - 停止更新并取消看板消息 Pin，群置顶需管理员核对后手动取消',
  '/summary - 生成当前群话题的结构化回顾卡片（不污染主会话）',
  '/done - 标记当前群话题已完成并归档会话（后续发言自动重开）',
  '/steer <补充内容> - 执行中立即向当前轮次补充信息（不中断本轮）',
  '/cancel（或 /stop） [伙伴名] - 中断当前任务，或在多智能体协作群精准停止指定单个伙伴',
].join('\n')

interface CatalogModelEntry {
  readonly id: string
  readonly name: string
  readonly provider?: string
  readonly reasoningEfforts?: readonly string[]
  readonly defaultEffort?: string
  readonly isDefault?: boolean
}

interface ModelCatalogResult {
  readonly isExternal: boolean
  readonly provider?: string
  readonly models: readonly CatalogModelEntry[]
}

interface DisplayModelSelection {
  readonly modelId: string
  readonly displayModel: string
  readonly effort: string
  readonly effortIsDefault: boolean
}

const EMPTY_MODEL_CATALOG: ModelCatalogResult = { isExternal: false, models: [] }

function formatRuntimeWithProfile(presetId: string, profileId?: string): string {
  return profileId ? `${presetId} (${profileId})` : presetId
}

function validateGroupAdminAction(
  bot: LarkBotConfig,
  input: Pick<SlashCommandInput, 'senderOpenId' | 'senderType'>,
  options: {
    readonly actionLabel: string
    readonly consoleHintTarget: string
    readonly extraHint?: string
  },
): string | undefined {
  const senderOpenId = input.senderOpenId?.trim() || ''
  const admins = bot.adminUsers ?? []
  const suffix = options.extraHint ? `\n${options.extraHint}` : ''
  if ((input.senderType && input.senderType !== 'user') || !senderOpenId) {
    return `安全限制：群聊中仅人类管理员可${options.actionLabel}。${suffix}`
  }
  if (admins.length === 0) {
    return `安全限制：尚未为数字伙伴「${bot.name}」配置管理员，请在 WorkMate 控制台修改${options.consoleHintTarget}或先添加管理员。${suffix}`
  }
  if (!admins.includes(senderOpenId)) {
    return `安全限制：仅数字伙伴「${bot.name}」配置的管理员可在群聊中${options.actionLabel}。${suffix}`
  }
  return undefined
}

async function fetchAvailableModelsForPreset(
  host: SlashCommandHost,
  presetId: string,
  profileId?: string,
): Promise<ModelCatalogResult> {
  if (!presetId || typeof host.runtimes?.listAvailableModelsForPreset !== 'function') {
    return EMPTY_MODEL_CATALOG
  }
  // Best-effort read of cached runtime catalog so transient probe errors do not block slash commands.
  return await host.runtimes
    .listAvailableModelsForPreset(presetId, profileId)
    .catch(() => EMPTY_MODEL_CATALOG)
}

function findCatalogModel(
  models: readonly CatalogModelEntry[] | undefined,
  modelId: string,
): CatalogModelEntry | undefined {
  if (!models || !modelId) return undefined
  const lower = modelId.toLowerCase()
  return models.find((m) => m.id === modelId) ?? models.find((m) => m.id.toLowerCase() === lower)
}

function readExplicitModelContext(
  binding: LarkSessionBinding | undefined,
  liveAgent: Agent | undefined,
  effective: ReturnType<typeof resolveEffectiveAgentRuntime>,
): {
  readonly selection: ReturnType<Agent['model']['current']> | undefined
  readonly explicitModel: string
  readonly explicitEffort: string
} {
  const selection = liveAgent?.model.current()
  const selModel = selection?.model?.trim() || ''
  const selEffort = selection?.reasoningEffort ? String(selection.reasoningEffort).trim() : ''
  const bindModel = binding?.model?.trim() || ''
  const bindEffort = binding?.reasoningEffort?.trim() || ''

  if (selModel) {
    const sameModelAsBinding = Boolean(
      bindModel && bindModel.toLowerCase() === selModel.toLowerCase(),
    )
    return {
      selection,
      explicitModel: selModel,
      explicitEffort: selEffort || (sameModelAsBinding ? bindEffort : ''),
    }
  }

  if (bindModel) {
    return {
      selection,
      explicitModel: bindModel,
      explicitEffort: bindEffort,
    }
  }

  const canInheritEffective =
    !binding ||
    (!binding.runtimePinned &&
      binding.agentPreset === effective.agentPreset &&
      (binding.runtimeProfileId ?? '') === (effective.runtimeProfileId ?? ''))
  if (canInheritEffective) {
    return {
      selection,
      explicitModel: effective.model?.trim() || '',
      explicitEffort: effective.reasoningEffort?.trim() || '',
    }
  }

  return { selection, explicitModel: '', explicitEffort: '' }
}

function formatDisplayEffortSuffix(
  display: Pick<DisplayModelSelection, 'effort' | 'effortIsDefault'>,
): string {
  if (!display.effort) return ''
  return display.effortIsDefault ? ` (默认 ${display.effort})` : ` (${display.effort})`
}

async function resolveDisplayModelSelection(
  host: SlashCommandHost,
  input: {
    readonly agentPreset: string
    readonly runtimeProfileId?: string
    readonly explicitModel?: string
    readonly explicitEffort?: string
    readonly availableModels?: readonly CatalogModelEntry[]
  },
): Promise<DisplayModelSelection> {
  const agentPreset = input.agentPreset.trim()
  const runtimeProfileId = input.runtimeProfileId?.trim() || undefined
  const explicitModel = input.explicitModel?.trim() || ''
  const explicitEffort = input.explicitEffort?.trim() || ''

  if (explicitModel && explicitEffort) {
    return {
      modelId: explicitModel,
      displayModel: explicitModel,
      effort: explicitEffort,
      effortIsDefault: false,
    }
  }

  const launch =
    agentPreset && typeof host.runtimes?.resolveAgentLaunch === 'function'
      ? await host.runtimes
          .resolveAgentLaunch({
            agentPreset,
            ...(runtimeProfileId ? { runtimeProfileId } : {}),
            ...(explicitModel ? { explicitModel } : {}),
          })
          // Best-effort launch inspection for display fallback; never block /status or /model.
          .catch(() => undefined)
      : undefined

  let modelId = explicitModel || launch?.model?.trim() || ''
  let models = input.availableModels
  if (models === undefined && (!modelId || !explicitEffort)) {
    models = (await fetchAvailableModelsForPreset(host, agentPreset, runtimeProfileId)).models
  }

  if (!modelId) {
    modelId = models?.find((m) => m.isDefault)?.id?.trim() || ''
  }
  if (!modelId && agentPreset && typeof host.runtimes?.resolveDefaultModel === 'function') {
    modelId =
      (
        await host.runtimes
          .resolveDefaultModel(agentPreset, undefined, runtimeProfileId)
          // Best-effort default model lookup for display; fall back to 'default' on error.
          .catch(() => '')
      )?.trim() || ''
  }

  if (explicitEffort) {
    return {
      modelId,
      displayModel: modelId || 'default',
      effort: explicitEffort,
      effortIsDefault: false,
    }
  }

  const catalogEntry = findCatalogModel(models, modelId)
  if (catalogEntry?.reasoningEfforts !== undefined && catalogEntry.reasoningEfforts.length === 0) {
    return {
      modelId,
      displayModel: modelId || 'default',
      effort: '',
      effortIsDefault: false,
    }
  }

  const launchEffort = launch?.reasoningEffort ? String(launch.reasoningEffort).trim() : ''
  const launchEffortCompatible =
    !launchEffort ||
    !catalogEntry?.reasoningEfforts ||
    catalogEntry.reasoningEfforts.some((e) => e.toLowerCase() === launchEffort.toLowerCase())
  if (launchEffort && launchEffortCompatible) {
    return {
      modelId,
      displayModel: modelId || 'default',
      effort: launchEffort,
      effortIsDefault: false,
    }
  }

  const defaultEffort = catalogEntry?.defaultEffort?.trim() || ''
  return {
    modelId,
    displayModel: modelId || 'default',
    effort: defaultEffort,
    effortIsDefault: Boolean(defaultEffort),
  }
}

function formatTierBadge(tier: 'lite' | 'standard' | 'heavy' | undefined): string {
  if (tier === 'lite') return '轻量档 (lite)'
  if (tier === 'standard') return '标准档 (standard)'
  if (tier === 'heavy') return '深度档 (heavy)'
  return ''
}

export async function handleSlashCommand(host: SlashCommandHost, input: SlashCommandInput): Promise<void> {
  const { bot, command, routeKey, reply } = input
  const isGroupChat = input.chatType === 'group'
  const binding = host.store.getBinding(routeKey)
  const liveAgent = binding ? host.ctx.agents.get(brandString<SessionId>(binding.sessionId)) : undefined

  switch (command.name) {
    case 'help':
      await reply(isGroupChat ? GROUP_HELP_TEXT : P2P_HELP_TEXT)
      return
    case 'steer':
      await reply(
        '用法：/steer <补充内容>（任务执行中可立即将补充信息发给当前轮次，不中断本轮；也可附带图片或引用消息后发 /steer）',
      )
      return
    case 'new': {
      const existed = await host.unbindRoute(routeKey, { archive: true })
      await reply(existed ? '已归档当前会话，下一条消息将开启新会话。' : '当前没有活跃会话。')
      return
    }
    case 'close': {
      const existed = await host.unbindRoute(routeKey, { archive: true })
      await syncTopicOnCloseCommand(host, input, binding)
      await reply(existed ? '已归档当前会话，下一条消息将开启新会话。' : '当前没有活跃会话。')
      return
    }
    case 'tasks': {
      const args = command.args.trim().toLowerCase()
      const retry = /^native\s+(retry|not-applied)\s+([a-f0-9]{12})$/.exec(args)
      if (!retry && /^native\s+(?:retry|not-applied)(?:\s|$)/.test(args)) {
        await reply('确认码无效，请发送 /tasks native 重新核对。')
        return
      }
      if (!retry && !/^native(?:\s+off)?$/.test(args)) {
        await handleTopicSlashCommand(host, input, binding)
        return
      }
      if (!isGroupChat || !input.chatId || input.senderType !== 'user') {
        await reply('仅限群内人类管理员操作原生任务清单。')
        return
      }
      const saved = host.store.getBot(bot.id)
      if (!saved?.enabled || saved.larkAppId !== bot.larkAppId || !host.nativeTopics) {
        await reply('原生清单服务或连接尚未就绪，请稍后重试。')
        return
      }
      const denied = validateGroupAdminAction(saved, input, {
        actionLabel: '管理本群的原生任务清单', consoleHintTarget: '数字伙伴管理员',
      })
      await reply(denied ?? await host.nativeTopics.command(input.chatId, saved.id, args.endsWith('off'), retry ? {
        kind: retry[1] === 'retry' ? 'create' : 'not-applied', code: retry[2]!,
      } : undefined))
      return
    }
    case 'title':
    case 'done':
    case 'topics':
    case 'board':
    case 'summary':
      await handleTopicSlashCommand(host, input, binding)
      return
    case 'status':
      await handleStatusCommand(host, input, binding, liveAgent)
      return
    case 'swarm':
      await handleSwarmCommand(host, input, binding, liveAgent, isGroupChat)
      return
    case 'cancel':
    case 'stop': {
      const targetArg = command.args.trim()
      const effectiveGroup =
        input.group ??
        (isGroupChat && input.chatId
          ? (typeof host.store.getEffectiveGroup === 'function'
              ? host.store.getEffectiveGroup(bot.id, input.chatId)
              : host.store.getGroup(bot.id, input.chatId))
          : undefined)
      if (
        targetArg &&
        isGroupChat &&
        input.chatId &&
        Boolean(effectiveGroup?.collab?.enabled) &&
        host.stopTargetPeer
      ) {
        try {
          const stopRes = await host.stopTargetPeer({
            botId: bot.id,
            chatId: input.chatId,
            to: targetArg,
            ...(input.threadId ? { threadId: input.threadId } : {}),
            ...(input.rootId ? { rootId: input.rootId } : {}),
            ...(input.parentId ? { replyToMessageId: input.parentId } : {}),
            ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
            ...(input.senderUnionId ? { senderUnionId: input.senderUnionId } : {}),
          })
          if (!stopRes.stopped && input.silentIfIdle) {
            return
          }
          await reply(stopRes.message)
        } catch (err) {
          if (input.silentIfIdle) return
          await reply(err instanceof Error ? err.message : String(err))
        }
        return
      }
      if (host.cancelRouteTurns) {
        const res = await host.cancelRouteTurns({
          botId: bot.id,
          ...(input.chatId ? { chatId: input.chatId } : {}),
          ...(input.chatType ? { chatType: input.chatType } : {}),
          routeKey,
          ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.rootId ? { rootId: input.rootId } : {}),
          ...(input.parentId ? { parentId: input.parentId } : {}),
          ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
        })
        const hookRes = await input.onCancelResult?.(res)
        const cancelledAsks = res.cancelledAsks ?? 0
        const cascadeCancelled = hookRes?.cascadeCancelled ?? 0
        const stopped =
          res.cancelledTurns > 0 || res.cancelledAgent || cancelledAsks > 0 || cascadeCancelled > 0
        if (!stopped && input.silentIfIdle) {
          return
        }
        if (stopped && (res.closedCotBubbles ?? 0) > 0 && input.react) {
          // CoT bubble already rendered the interrupted terminal state; acknowledge
          // with a lightweight reaction so top-level /stop messages do not spawn stray topics.
          const reacted = await input.react(STOP_ACK_REACTION_EMOJI).catch(() => false)
          if (reacted) {
            return
          }
        }
        if (stopped && cancelledAsks > 0 && res.cancelledTurns === 0 && !res.cancelledAgent && cascadeCancelled === 0) {
          await reply(`已停止当前任务（取消 ${cancelledAsks} 个后台问询）。`)
          return
        }
        await reply(stopped ? '已停止当前任务。' : '当前没有运行中的任务。')
        return
      }
      if (!liveAgent) {
        if (input.silentIfIdle) return
        await reply('当前没有运行中的任务。')
        return
      }
      liveAgent.cancel({ kind: 'user' })
      await input.onCancelResult?.({ cancelledTurns: 0, cancelledAgent: true })
      await reply('已停止当前任务。')
      return
    }
    case 'auth':
      await handleIdentitySlashAuth(host.identity, {
        bot,
        isGroupChat,
        ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
        ...(input.senderUnionId ? { senderUnionId: input.senderUnionId } : {}),
        ...(input.senderName ? { senderName: input.senderName } : {}),
        ...(input.senderType ? { senderType: input.senderType } : {}),
        args: command.args,
        reply,
        ...(input.sendDirectMessage ? { sendDirectMessage: input.sendDirectMessage } : {}),
      })
      return
    case 'console':
      await handleConsoleCommand(host, input, isGroupChat)
      return
    case 'admin-cli':
      await handleAdminCliCommand(host, input)
      return
    case 'cot':
      await handleCotCommand(host, input, isGroupChat)
      return
    case 'agent':
      await switchRuntime(host, input, isGroupChat)
      return
    case 'model':
      await switchModel(host, input, liveAgent, isGroupChat)
      return
  }
}

async function handleStatusCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
  liveAgent: Agent | undefined,
): Promise<void> {
  const { bot, reply } = input
  const effective = resolveEffectiveAgentRuntime(
    bot,
    input.chatType === 'p2p' ? undefined : input.group,
  )
  if (!binding) {
    const display = await resolveDisplayModelSelection(host, {
      agentPreset: effective.agentPreset,
      ...(effective.runtimeProfileId ? { runtimeProfileId: effective.runtimeProfileId } : {}),
      ...(effective.model ? { explicitModel: effective.model } : {}),
      ...(effective.reasoningEffort ? { explicitEffort: effective.reasoningEffort } : {}),
    })
    const effortSuffix = formatDisplayEffortSuffix(display)
    const runtimeLabel = formatRuntimeWithProfile(effective.agentPreset, effective.runtimeProfileId)
    await reply(
      [
        '当前没有活跃会话',
        `工作区：${input.workspaceName}`,
        `生效运行时：${runtimeLabel}（${display.displayModel}${effortSuffix}${effective.source === 'group' ? ' · 群独立配置' : ''}）`,
        `工作目录：${input.workingDir}`,
      ].join('\n'),
    )
    return
  }

  const { selection, explicitModel, explicitEffort } = readExplicitModelContext(
    binding,
    liveAgent,
    effective,
  )
  const display = await resolveDisplayModelSelection(host, {
    agentPreset: binding.agentPreset,
    ...(binding.runtimeProfileId ? { runtimeProfileId: binding.runtimeProfileId } : {}),
    ...(explicitModel ? { explicitModel } : {}),
    ...(explicitEffort ? { explicitEffort } : {}),
  })
  const effortSuffix = formatDisplayEffortSuffix(display)
  const modelLabel =
    selection?.provider && selection.model
      ? `${selection.provider}/${selection.model}`
      : display.displayModel
  const tierInfo = formatTierBadge(binding.routedTier)
  const swarmEnabled = Boolean(liveAgent && isSessionTeamModeEnabled(host.ctx, liveAgent))
  await reply(
    [
      `会话：${binding.sessionId}`,
      `工作区：${binding.workspaceName}`,
      `运行时：${formatRuntimeWithProfile(binding.agentPreset, binding.runtimeProfileId)}（${liveAgent?.status ?? '休眠，可恢复'}${binding.runtimePinned ? ' · 会话锁定' : effective.source === 'group' ? ' · 群独立配置' : ''}）`,
      ...(tierInfo ? [`路由档位：${tierInfo}`] : []),
      `模型：${modelLabel}${effortSuffix}`,
      ...(swarmEnabled ? ['蜂群模式：已开启（会话常驻）'] : []),
      `工作目录：${binding.workingDir}`,
      `接管链接：${host.sessionWebUrl(binding.sessionId)}`,
    ].join('\n'),
  )
}

async function resolveSwarmCapabilityForCommand(
  host: SlashCommandHost,
  presetId: string,
): Promise<RuntimeSwarmCapability | undefined> {
  if (typeof host.runtimes.getSwarmCapability === 'function') {
    const direct = host.runtimes.getSwarmCapability(presetId)
    if (direct !== undefined) return direct
  }
  const options = await host.runtimes.list().catch(() => [])
  return options.find((o) => o.id === presetId)?.swarmCapability
}

async function handleSwarmCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
  liveAgent: Agent | undefined,
  isGroupChat: boolean,
): Promise<void> {
  const { bot, group, command, reply } = input
  const effective = resolveEffectiveAgentRuntime(bot, isGroupChat ? group : undefined)
  const effectivePreset = binding?.agentPreset ?? effective.agentPreset
  const effectiveProfileId = binding ? binding.runtimeProfileId : effective.runtimeProfileId
  const runtimeLabel = formatRuntimeWithProfile(effectivePreset, effectiveProfileId)
  const capability = await resolveSwarmCapabilityForCommand(host, effectivePreset)
  const supported = capability?.supported === true
  const rawArg = command.args.trim().toLowerCase()

  if (!rawArg || rawArg === 'status') {
    const sessionState = !binding
      ? '未开启（当前没有活跃会话）'
      : !liveAgent
        ? '当前会话休眠中（发送消息唤醒后可查看或切换）'
        : isSessionTeamModeEnabled(host.ctx, liveAgent)
          ? '已开启（会话常驻，与 Web UI 团队开关双向同步）'
          : '未开启（单智能体模式）'
    await reply(
      [
        '蜂群模式（Swarm）状态：',
        `生效运行时：${runtimeLabel}`,
        `能力支持：${supported ? `支持（${formatSwarmCapabilityLabel(capability)}）` : '不支持'}`,
        `当前会话：${sessionState}`,
        '用法：/swarm <任务描述>（单轮触发）｜/swarm on（会话常驻开启）｜/swarm off（关闭）｜/swarm status',
      ].join('\n'),
    )
    return
  }

  if (rawArg !== 'on' && rawArg !== 'off') {
    await reply(
      '用法：/swarm <任务描述>（单轮触发）｜/swarm on（会话常驻开启）｜/swarm off（关闭）｜/swarm status',
    )
    return
  }

  const targetEnabled = rawArg === 'on'
  if (targetEnabled && !supported) {
    const allRuntimes = await host.runtimes.list().catch(() => [])
    const supportedIds = allRuntimes
      .filter((r) => !r.broken && r.swarmCapability?.supported)
      .map((r) => r.id)
    await reply(formatUnsupportedSwarmMessage(runtimeLabel, supportedIds))
    return
  }

  if (!binding) {
    await reply(
      targetEnabled
        ? '当前没有活跃会话，暂无法开启常驻蜂群模式。\n你可以直接发送 `/swarm <任务描述>` 启动单轮蜂群任务，或先发起普通对话后再发送 `/swarm on` 开启常驻模式。'
        : '当前没有活跃会话，无需关闭蜂群模式。',
    )
    return
  }

  if (!liveAgent) {
    await reply(
      targetEnabled
        ? '当前会话休眠中，发送消息唤醒后可切换常驻蜂群模式；或直接发送 `/swarm <任务描述>` 启动单轮蜂群任务。'
        : '当前会话休眠中，发送消息唤醒后可切换蜂群模式。',
    )
    return
  }

  await setSessionTeamModeEnabled(host.ctx, liveAgent, targetEnabled, { source: 'user' })
  await reply(
    targetEnabled
      ? `已开启当前会话的蜂群常驻模式（${runtimeLabel} · ${formatSwarmCapabilityLabel(capability)}），已与 Web UI 团队开关同步，下一轮对话起生效。发送 /swarm off 可随时关闭。`
      : '已关闭当前会话的蜂群常驻模式，已与 Web UI 团队开关同步，下一轮对话起恢复普通单智能体模式。',
  )
}

async function handleCotCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  isGroupChat: boolean,
): Promise<void> {
  const { bot, group, command, reply } = input
  const rawArg = command.args.trim().toLowerCase()
  const effective = resolveEffectiveCotConfig(bot, isGroupChat ? group : undefined)

  if (!rawArg || rawArg === 'status') {
    const scopeDesc = isGroupChat
      ? group?.cotEnabled === 'on'
        ? '本群单独开启'
        : group?.cotEnabled === 'off'
          ? '本群单独关闭'
          : `跟随数字伙伴默认（${bot.cotEnabled ? '开启' : '关闭'}）`
      : `数字伙伴默认（${bot.cotEnabled ? '开启' : '关闭'}）`
    const toolDesc = effective.toolResultEnabled ? '附带工具输出' : '仅展示工具标题'
    await reply(
      [
        `原生思考过程：${effective.enabled ? '已开启' : '已关闭'}（${scopeDesc}）`,
        ...(effective.enabled ? [`工具节点展示：${toolDesc}`] : []),
        isGroupChat
          ? '用法：/cot on | off | inherit | status（修改仅限管理员）'
          : '用法：/cot on | off | status',
      ].join('\n'),
    )
    return
  }

  const normalized =
    rawArg === 'on' || rawArg === 'true' || rawArg === '1'
      ? 'on'
      : rawArg === 'off' || rawArg === 'false' || rawArg === '0'
        ? 'off'
        : rawArg === 'inherit' || rawArg === 'default'
          ? 'inherit'
          : undefined
  if (!normalized || (!isGroupChat && normalized === 'inherit')) {
    await reply(
      isGroupChat
        ? '用法：/cot on | off | inherit | status'
        : '用法：/cot on | off | status',
    )
    return
  }

  if (isGroupChat) {
    const denied = validateGroupAdminAction(bot, input, {
      actionLabel: '修改 /cot 开关',
      consoleHintTarget: '本群思考过程开关',
    })
    if (denied) {
      await reply(denied)
      return
    }
    const targetChatId = input.chatId?.trim() || group?.chatId?.trim() || ''
    if (!targetChatId) {
      await reply('无法识别当前群聊 ID，请在 WorkMate 控制台修改思考过程开关。')
      return
    }
    const existingGroup = host.store.getGroup(bot.id, targetChatId)
    host.store.upsertGroup({
      ...(existingGroup ?? { botId: bot.id, chatId: targetChatId, enabled: true }),
      cotEnabled: normalized,
    })
    const label =
      normalized === 'on'
        ? '已为本群开启原生思考过程展示'
        : normalized === 'off'
          ? '已为本群关闭原生思考过程展示'
          : `本群已恢复跟随数字伙伴默认（当前为${bot.cotEnabled ? '开启' : '关闭'}）`
    await reply(`${label}，从下一轮对话开始生效。`)
    return
  }

  host.store.upsertBot(
    {
      ...bot,
      cotEnabled: normalized === 'on',
    },
    { preserveUninitializedAdmins: true },
  )
  await reply(
    normalized === 'on'
      ? `已开启数字伙伴「${bot.name}」默认原生思考过程展示，从下一轮对话开始生效。`
      : `已关闭数字伙伴「${bot.name}」默认原生思考过程展示，从下一轮对话开始生效。`,
  )
}

async function handleConsoleCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  isGroupChat: boolean,
): Promise<void> {
  const { bot, reply } = input
  const senderOpenId = input.senderOpenId?.trim() || ''
  if ((input.senderType && input.senderType !== 'user') || !senderOpenId) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/console 已拒绝（仅支持人类管理员）',
    })
    await reply('安全限制：/console 仅支持管理员本人触发。')
    return
  }

  const admins = bot.adminUsers ?? []
  if (admins.length === 0) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/console 已拒绝（未配置 adminUsers）',
    })
    await reply(
      `安全限制：尚未为数字伙伴「${bot.name}」配置管理员，请先在 WorkMate 控制台 → 数字伙伴配置中添加管理员后再使用 /console。`,
    )
    return
  }

  if (!admins.includes(senderOpenId)) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/console 已拒绝（非管理员用户）',
    })
    await reply(`安全限制：仅数字伙伴「${bot.name}」配置的管理员可使用 /console 获取控制台登录链接。`)
    return
  }

  const issued = host.issueConsoleLoginLink?.({
    botId: bot.id,
    botName: bot.name,
    adminOpenId: senderOpenId,
  })
  if (!issued) {
    await reply('当前 WorkMate 服务未检测到可用的 Web 控制台入口，请确认 workmate start 已启动。')
    return
  }

  const dmBody = [
    `WorkMate 控制台一次性登录链接（${issued.expiresInSec} 秒内有效，单次使用）：`,
    issued.url,
    '',
    '使用说明：',
    '1. 在目标设备浏览器打开上方链接并点击「确认并登录管理面」；',
    `2. 登录成功后浏览器将保存 30 天登录态，后续直接访问 ${issued.origin} 即可；`,
    '3. 该链接仅限管理员本人使用，请勿转发。',
  ].join('\n')

  if (!isGroupChat) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: `/console 已向管理员签发一次性登录链接（${issued.expiresInSec}s）`,
    })
    await reply(dmBody)
    return
  }

  if (!input.sendDirectMessage) {
    await reply(`安全限制：管理面登录链接不会发送到群聊，请打开与「${bot.name}」的私聊发送 /console 获取。`)
    return
  }

  try {
    await input.sendDirectMessage(senderOpenId, dmBody)
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: `/console 已通过私聊向管理员签发一次性登录链接（${issued.expiresInSec}s）`,
    })
    await reply(
      `已通过私聊向你发送一次性管理面登录链接（${issued.expiresInSec} 秒有效，单次使用），请前往与「${bot.name}」的私聊查看。`,
    )
  } catch (err) {
    const detail = describeLarkApiError(err)
    const reason = detail.hint
      ? detail.hint
      : `${detail.code ? `飞书错误 ${detail.code}：` : ''}${detail.message}`
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: `/console 私聊投递失败：${reason}`,
    })
    await reply(
      detail.code === '230013'
        ? `安全限制：管理面登录链接不可发送到群聊，且私聊发送失败（${reason}）。`
        : `安全限制：管理面登录链接不可发送到群聊，且私聊发送失败（${reason}）。请直接打开与「${bot.name}」的私聊发送 /console 获取。`,
    )
  }
}

const ADMIN_CLI_USAGE_TEXT =
  '用法：/admin-cli [status [all | <伙伴 ID 或名称>] | on [伙伴 ID 或名称] | off [伙伴 ID 或名称]]'

function resolveTargetBotByQuery(
  bots: readonly LarkBotConfig[],
  query: string,
): { readonly ok: true; readonly bot: LarkBotConfig } | { readonly ok: false; readonly message: string } {
  const clean = query.trim()
  const lower = clean.toLowerCase()
  const byExactId = bots.find((b) => b.id === clean)
  if (byExactId) return { ok: true, bot: byExactId }

  const byCiId = bots.find((b) => b.id.toLowerCase() === lower)
  if (byCiId) return { ok: true, bot: byCiId }

  const byName = bots.filter((b) => b.name.trim().toLowerCase() === lower)
  if (byName.length === 1) return { ok: true, bot: byName[0]! }
  if (byName.length > 1) {
    const candidates = byName.map((b) => `${b.name} (${b.id})`).join('、')
    return {
      ok: false,
      message: `存在多个同名数字伙伴「${clean}」：${candidates}，请改用唯一伙伴 ID 指定。`,
    }
  }

  const available = bots.map((b) => `- ${b.name}（${b.id}）`).join('\n')
  return {
    ok: false,
    message: available
      ? `未找到数字伙伴「${clean}」。\n当前本机数字伙伴：\n${available}`
      : `未找到数字伙伴「${clean}」。`,
  }
}

async function handleAdminCliCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
): Promise<void> {
  const { bot, command, reply } = input
  const senderOpenId = input.senderOpenId?.trim() || ''
  if ((input.senderType && input.senderType !== 'user') || !senderOpenId) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/admin-cli 已拒绝（仅支持人类管理员）',
    })
    await reply('安全限制：/admin-cli 仅支持人类管理员本人触发。')
    return
  }

  const latestSelf = host.store.getBot(bot.id) ?? bot
  const admins = latestSelf.adminUsers ?? []
  if (admins.length === 0) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/admin-cli 已拒绝（未配置 adminUsers）',
    })
    await reply(
      `安全限制：尚未为数字伙伴「${latestSelf.name}」配置管理员，请先在 WorkMate 控制台 → 数字伙伴配置中添加管理员。`,
    )
    return
  }

  if (!admins.includes(senderOpenId)) {
    host.store.recordEvent({
      botId: bot.id,
      routeKey: input.routeKey,
      kind: 'command',
      summary: '/admin-cli 已拒绝（非管理员用户）',
    })
    await reply(`安全限制：仅数字伙伴「${latestSelf.name}」配置的管理员可使用 /admin-cli。`)
    return
  }

  const parts = command.args.trim().split(/\s+/).filter(Boolean)
  const action = (parts[0] || 'status').toLowerCase()
  const targetArg = parts.slice(1).join(' ').trim()

  if (action === 'status') {
    if (targetArg.toLowerCase() === 'all') {
      const allBots = host.store.listBots()
      if (allBots.length === 0) {
        await reply('当前没有已配置的数字伙伴。')
        return
      }
      const lines = allBots.map((b) => {
        const badge = b.adminCliControlEnabled ? '已开启' : '已关闭'
        const currentTag = b.id === latestSelf.id ? ' ← 当前' : ''
        return `- ${b.name}（${b.id}）：${badge}${currentTag}`
      })
      await reply(
        ['全部数字伙伴管理员 CLI 控制台权限状态：', ...lines, '', ADMIN_CLI_USAGE_TEXT].join('\n'),
      )
      return
    }
    const resolved = targetArg
      ? resolveTargetBotByQuery(host.store.listBots(), targetArg)
      : { ok: true as const, bot: latestSelf }
    if (!resolved.ok) {
      await reply(resolved.message)
      return
    }
    const target = resolved.bot
    const stateLabel = target.adminCliControlEnabled ? '已开启' : '已关闭'
    await reply(
      [
        `数字伙伴「${target.name}」（${target.id}）管理员 CLI 控制台权限：${stateLabel}`,
        ADMIN_CLI_USAGE_TEXT,
      ].join('\n'),
    )
    return
  }

  if (action !== 'on' && action !== 'off') {
    await reply(ADMIN_CLI_USAGE_TEXT)
    return
  }

  const resolved = targetArg
    ? resolveTargetBotByQuery(host.store.listBots(), targetArg)
    : { ok: true as const, bot: latestSelf }
  if (!resolved.ok) {
    await reply(resolved.message)
    return
  }
  const target = resolved.bot
  const nextEnabled = action === 'on'
  const unchanged = Boolean(target.adminCliControlEnabled) === nextEnabled
  if (!unchanged) {
    host.store.upsertBot(
      {
        ...target,
        adminCliControlEnabled: nextEnabled,
      },
      { preserveUninitializedAdmins: true },
    )
  }
  const crossNote = target.id !== latestSelf.id ? `（由 ${latestSelf.name} 触发）` : ''
  host.store.recordEvent({
    botId: target.id,
    routeKey: input.routeKey,
    kind: 'command',
    summary: `/admin-cli ${action}：${nextEnabled ? '已开启' : '已关闭'}管理员 CLI 控制台权限${crossNote}`,
  })
  const verb = nextEnabled ? '开启' : '关闭'
  await reply(
    unchanged
      ? `数字伙伴「${target.name}」（${target.id}）的管理员 CLI 控制台权限当前已处于${verb}状态。`
      : `已为数字伙伴「${target.name}」（${target.id}）${verb}管理员 CLI 控制台权限，立即生效。`,
  )
}

function parseAgentCommandArgs(rawArgs: string): {
  readonly runtimeTarget: string
  readonly profileTarget: string
} {
  const parts = rawArgs.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { runtimeTarget: '', profileTarget: '' }
  if (parts.length === 1) {
    const token = parts[0]!
    const colonIdx = token.indexOf(':')
    if (colonIdx > 0 && colonIdx < token.length - 1) {
      return {
        runtimeTarget: token.slice(0, colonIdx).trim(),
        profileTarget: token.slice(colonIdx + 1).trim(),
      }
    }
    return { runtimeTarget: token, profileTarget: '' }
  }
  return {
    runtimeTarget: parts[0]!,
    profileTarget: parts.slice(1).join(' ').trim(),
  }
}

async function handleGroupAgentStatus(
  input: SlashCommandInput,
  options: readonly Awaited<ReturnType<SlashCommandHost['runtimes']['list']>>[number][],
): Promise<void> {
  const effective = resolveEffectiveAgentRuntime(input.bot, input.group)
  const runtimeLabel = formatRuntimeWithProfile(effective.agentPreset, effective.runtimeProfileId)
  const sourceLabel = effective.source === 'group' ? '本群独立配置' : '跟随数字伙伴默认'
  const availableLines = options.map((o) => {
    const isCur = o.id === effective.agentPreset
    const profiles = o.profiles?.length ? `（配置：${o.profiles.map((p) => p.id).join(' / ')}）` : ''
    return `- ${o.id}（${o.name}）${profiles}${isCur ? '  ← 当前' : ''}`
  })
  await input.reply(
    [
      `本群生效运行时：${runtimeLabel}（${sourceLabel}）`,
      ...(availableLines.length > 0 ? ['', '可用运行时：', ...availableLines] : []),
      '',
      '用法：/agent <运行时 ID> [启动配置 ID]（仅修改本群，仅限管理员）｜/agent inherit（恢复跟随默认，仅限管理员）',
    ].join('\n'),
  )
}

async function handleGroupAgentInherit(
  host: SlashCommandHost,
  input: SlashCommandInput,
  targetChatId: string,
): Promise<void> {
  const existingGroup = host.store.getGroup(input.bot.id, targetChatId)
  host.store.upsertGroup({
    ...(existingGroup ?? { botId: input.bot.id, chatId: targetChatId, enabled: true }),
    runtimeMode: 'inherit',
    agentPreset: '',
    runtimeProfileId: '',
    model: '',
    reasoningEffort: '',
  })
  await host.unbindRoute(input.routeKey, { archive: true })
  const restoredGroup =
    typeof host.store.getEffectiveGroup === 'function'
      ? host.store.getEffectiveGroup(input.bot.id, targetChatId)
      : host.store.getGroup(input.bot.id, targetChatId)
  const effective = resolveEffectiveAgentRuntime(input.bot, restoredGroup)
  const runtimeLabel = formatRuntimeWithProfile(effective.agentPreset, effective.runtimeProfileId)
  await input.reply(
    `本群运行时已恢复跟随数字伙伴默认（当前生效：${runtimeLabel}），已归档当前会话，下一条消息生效。`,
  )
}

async function switchRuntime(
  host: SlashCommandHost,
  input: SlashCommandInput,
  isGroupChat: boolean,
): Promise<void> {
  const { runtimeTarget, profileTarget } = parseAgentCommandArgs(input.command.args)
  const options = await host.runtimes.list()

  if (isGroupChat) {
    if (!runtimeTarget || runtimeTarget.toLowerCase() === 'status') {
      await handleGroupAgentStatus(input, options)
      return
    }
    const denied = validateGroupAdminAction(input.bot, input, {
      actionLabel: '修改本群运行时配置',
      consoleHintTarget: '本群运行时配置',
    })
    if (denied) {
      await input.reply(denied)
      return
    }
    const targetChatId = input.chatId?.trim() || input.group?.chatId?.trim() || ''
    if (!targetChatId) {
      await input.reply('无法识别当前群聊 ID，请在 WorkMate 控制台修改本群运行时配置。')
      return
    }
    if (
      !profileTarget &&
      runtimeTarget.toLowerCase() === 'inherit' &&
      !options.some((o) => o.id.toLowerCase() === 'inherit')
    ) {
      await handleGroupAgentInherit(host, input, targetChatId)
      return
    }
    const known = options.find((o) => o.id === runtimeTarget)
    if (!known) {
      await input.reply(
        `用法：/agent <${options.map((o) => o.id).join(' | ')}> [启动配置 ID]｜/agent inherit｜/agent status`,
      )
      return
    }
    const resolvedProfile = resolveRuntimeProfileSelection(known, profileTarget)
    if (!resolvedProfile.ok) {
      await input.reply(resolvedProfile.errorMessage)
      return
    }
    const nextModel = await host.runtimes
      .resolveDefaultModel(known.id, known.defaultModel, resolvedProfile.profileId || undefined)
      .catch(() => known.defaultModel ?? '')
    const displayTarget = resolvedProfile.profileName
      ? `${known.name}（${resolvedProfile.profileName}）`
      : known.name
    const existingGroup = host.store.getGroup(input.bot.id, targetChatId)
    host.store.upsertGroup({
      ...(existingGroup ?? { botId: input.bot.id, chatId: targetChatId, enabled: true }),
      runtimeMode: 'override',
      agentPreset: known.id,
      runtimeProfileId: resolvedProfile.profileId,
      model: nextModel,
      reasoningEffort: '',
    })
    await host.unbindRoute(input.routeKey, { archive: true })
    await input.reply(
      `本群独立运行时已切换为 ${displayTarget}（仅对本群生效，不影响其他群与全局默认），已归档当前会话，下一条消息生效。`,
    )
    return
  }

  const known = options.find((o) => o.id === runtimeTarget)
  if (!known) {
    await input.reply(`用法：/agent <${options.map((o) => o.id).join(' | ')}> [启动配置 ID]`)
    return
  }

  const resolvedProfile = resolveRuntimeProfileSelection(known, profileTarget)
  if (!resolvedProfile.ok) {
    await input.reply(resolvedProfile.errorMessage)
    return
  }

  const nextModel = await host.runtimes
    .resolveDefaultModel(known.id, known.defaultModel, resolvedProfile.profileId || undefined)
    .catch(() => known.defaultModel ?? '')
  const displayTarget = resolvedProfile.profileName
    ? `${known.name}（${resolvedProfile.profileName}）`
    : known.name

  if (input.group?.runtimeMode === 'override') {
    host.store.upsertGroup({
      ...input.group,
      runtimeMode: 'override',
      agentPreset: known.id,
      runtimeProfileId: resolvedProfile.profileId,
      model: nextModel,
      reasoningEffort: '',
    })
    await host.unbindRoute(input.routeKey, { archive: true })
    await input.reply(`本群独立运行时已切换为 ${displayTarget}，下一条消息生效。`)
    return
  }
  host.store.upsertBot(
    {
      ...input.bot,
      agentPreset: known.id,
      runtimeProfileId: resolvedProfile.profileId || undefined,
      model: nextModel || undefined,
      reasoningEffort: undefined,
    },
    { preserveUninitializedAdmins: true },
  )
  await host.unbindRoute(input.routeKey, { archive: true })
  await input.reply(`默认运行时已切换为 ${displayTarget}，下一条消息生效。`)
}

function resolveRuntimeProfileSelection(
  known: Awaited<ReturnType<SlashCommandHost['runtimes']['list']>>[number],
  profileTarget: string,
):
  | { readonly ok: true; readonly profileId: string; readonly profileName: string }
  | { readonly ok: false; readonly errorMessage: string } {
  if (!profileTarget || profileTarget === 'default' || profileTarget === '默认') {
    return { ok: true, profileId: '', profileName: '' }
  }
  const profiles = known.profiles ?? []
  const matched = profiles.find(
    (p) =>
      p.id === profileTarget ||
      p.id.toLowerCase() === profileTarget.toLowerCase() ||
      p.name === profileTarget,
  )
  if (!matched) {
    const available = profiles.map((p) => p.id).join(' | ')
    return {
      ok: false,
      errorMessage: available
        ? `运行时 ${known.name} 未找到启动配置 "${profileTarget}"，可用配置：${available}（留空或 default 使用默认配置）`
        : `运行时 ${known.name} 暂无已配置的启动配置，请省略配置参数或先在 DSH 控制台创建。`,
    }
  }
  return { ok: true, profileId: matched.id, profileName: matched.name }
}

function parseModelCommandArgs(rawArgs: string): {
  readonly modelQuery: string
  readonly effortQuery: string
} {
  const parts = rawArgs.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { modelQuery: '', effortQuery: '' }
  if (parts.length === 1) {
    return { modelQuery: parts[0]!, effortQuery: '' }
  }
  return {
    modelQuery: parts[0]!,
    effortQuery: parts[1]!.toLowerCase(),
  }
}

function formatModelUsageLine(isGroupChat: boolean, hasBinding: boolean): string {
  if (!isGroupChat) {
    return '用法：/model <模型 ID> [思考强度]'
  }
  if (hasBinding) {
    return '用法：/model <模型 ID> [思考强度]（仅对当前会话生效，不改群默认配置）'
  }
  return '用法：/model <模型 ID> [思考强度]（修改本群默认模型，仅限管理员；在活跃话题内发送则仅切换当前会话）｜/model inherit（恢复跟随默认，仅限管理员）'
}

async function replyModelCatalog(input: {
  readonly host: SlashCommandHost
  readonly reply: (text: string) => Promise<void>
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly runtimeLabel: string
  readonly isGroupChat: boolean
  readonly hasBinding: boolean
  readonly effectiveSource: 'bot' | 'group'
  readonly explicitModelId: string
  readonly explicitEffort: string
  readonly availableModels: readonly CatalogModelEntry[]
}): Promise<void> {
  const {
    host,
    reply,
    agentPreset,
    runtimeProfileId,
    runtimeLabel,
    isGroupChat,
    hasBinding,
    effectiveSource,
    explicitModelId,
    explicitEffort,
    availableModels,
  } = input
  const display = await resolveDisplayModelSelection(host, {
    agentPreset,
    ...(runtimeProfileId ? { runtimeProfileId } : {}),
    ...(explicitModelId ? { explicitModel: explicitModelId } : {}),
    ...(explicitEffort ? { explicitEffort } : {}),
    availableModels,
  })
  const runtimeHeader =
    isGroupChat && !hasBinding
      ? `当前运行时：${runtimeLabel}（${effectiveSource === 'group' ? '群独立配置' : '数字伙伴默认配置'}）`
      : `当前运行时：${runtimeLabel}`
  const header = [
    runtimeHeader,
    `当前模型：${display.displayModel}${formatDisplayEffortSuffix(display)}`,
  ]
  const usageLine = formatModelUsageLine(isGroupChat, hasBinding)
  if (availableModels.length === 0) {
    await reply([...header, '暂未探测到可用模型列表。', usageLine].join('\n'))
    return
  }
  const currentLower = display.modelId.toLowerCase()
  const lines = availableModels.map((m) => {
    const isCur = Boolean(display.modelId && m.id.toLowerCase() === currentLower)
    const aliasName = m.name && m.name !== m.id ? ` (${m.name})` : ''
    const efforts =
      m.reasoningEfforts && m.reasoningEfforts.length > 0
        ? ` [${m.reasoningEfforts.join('/')}]`
        : ''
    return `- ${m.id}${aliasName}${efforts}${isCur ? '  ← 当前' : ''}`
  })
  await reply(
    [...header, '', `可用模型（共 ${availableModels.length} 个）：`, ...lines, '', usageLine].join(
      '\n',
    ),
  )
}

async function handleGroupModelInherit(
  host: SlashCommandHost,
  input: SlashCommandInput,
  targetChatId: string,
): Promise<void> {
  const { bot, reply } = input
  const existingGroup = host.store.getGroup(bot.id, targetChatId)
  host.store.upsertGroup({
    ...(existingGroup ?? { botId: bot.id, chatId: targetChatId, enabled: true }),
    runtimeMode: 'inherit',
    agentPreset: '',
    runtimeProfileId: '',
    model: '',
    reasoningEffort: '',
  })
  const restoredGroup =
    typeof host.store.getEffectiveGroup === 'function'
      ? host.store.getEffectiveGroup(bot.id, targetChatId)
      : host.store.getGroup(bot.id, targetChatId)
  const restoredEffective = resolveEffectiveAgentRuntime(bot, restoredGroup)
  const restoredRuntime = formatRuntimeWithProfile(
    restoredEffective.agentPreset,
    restoredEffective.runtimeProfileId,
  )
  const restoredDisplay = await resolveDisplayModelSelection(host, {
    agentPreset: restoredEffective.agentPreset,
    ...(restoredEffective.runtimeProfileId
      ? { runtimeProfileId: restoredEffective.runtimeProfileId }
      : {}),
    ...(restoredEffective.model ? { explicitModel: restoredEffective.model } : {}),
    ...(restoredEffective.reasoningEffort
      ? { explicitEffort: restoredEffective.reasoningEffort }
      : {}),
  })
  const restoredEffortSuffix = formatDisplayEffortSuffix(restoredDisplay)
  await reply(
    `本群模型配置已恢复跟随默认（当前生效：${restoredRuntime} · ${restoredDisplay.displayModel}${restoredEffortSuffix}；新对话及未锁定话题下一轮起生效）。`,
  )
}

type ModelSelectionResolution =
  | {
      readonly ok: true
      readonly targetModel: string
      readonly targetEffort?: string
      readonly matchedEntry?: CatalogModelEntry
    }
  | {
      readonly ok: false
      readonly errorMessage: string
    }

function resolveTargetModelAndEffort(input: {
  readonly modelQuery: string
  readonly effortQuery: string
  readonly runtimeLabel: string
  readonly explicitCurrentEffort: string
  readonly availableModels: readonly CatalogModelEntry[]
}): ModelSelectionResolution {
  const { modelQuery, effortQuery, runtimeLabel, explicitCurrentEffort, availableModels } = input
  const queryLower = modelQuery.toLowerCase()
  const matchedEntry =
    availableModels.find((m) => m.id === modelQuery) ??
    availableModels.find((m) => m.id.toLowerCase() === queryLower) ??
    availableModels.find((m) => m.name.toLowerCase() === queryLower)

  if (availableModels.length > 0 && !matchedEntry) {
    const preview = availableModels.map((m) => m.id).join('、')
    return {
      ok: false,
      errorMessage: `运行时 ${runtimeLabel} 下未找到模型 "${modelQuery}"。\n当前可用模型：${preview}\n发送 /model 可查看完整列表与支持的思考强度。`,
    }
  }

  const targetModel = matchedEntry?.id ?? modelQuery
  if (effortQuery) {
    if (matchedEntry?.reasoningEfforts !== undefined) {
      if (matchedEntry.reasoningEfforts.length === 0) {
        return {
          ok: false,
          errorMessage: `模型 ${targetModel} 不支持手动调节思考强度，请省略思考强度参数。`,
        }
      }
      const matchedEffort = matchedEntry.reasoningEfforts.find(
        (e) => e.toLowerCase() === effortQuery,
      )
      if (!matchedEffort) {
        return {
          ok: false,
          errorMessage: `模型 ${targetModel} 不支持思考强度 "${effortQuery}"，可选：${matchedEntry.reasoningEfforts.join(' / ')}`,
        }
      }
      return { ok: true, targetModel, targetEffort: matchedEffort, matchedEntry }
    }
    return { ok: true, targetModel, targetEffort: effortQuery, matchedEntry }
  }

  if (matchedEntry?.reasoningEfforts !== undefined) {
    if (matchedEntry.reasoningEfforts.length === 0) {
      return { ok: true, targetModel, matchedEntry }
    }
    const preservedEffort = explicitCurrentEffort
      ? matchedEntry.reasoningEfforts.find(
          (e) => e.toLowerCase() === explicitCurrentEffort.toLowerCase(),
        )
      : undefined
    const nextEffort = preservedEffort ?? matchedEntry.defaultEffort
    return {
      ok: true,
      targetModel,
      ...(nextEffort ? { targetEffort: nextEffort } : {}),
      matchedEntry,
    }
  }

  return {
    ok: true,
    targetModel,
    ...(explicitCurrentEffort ? { targetEffort: explicitCurrentEffort } : {}),
    ...(matchedEntry ? { matchedEntry } : {}),
  }
}

async function applySessionModelSwitch(input: {
  readonly host: SlashCommandHost
  readonly cmdInput: SlashCommandInput
  readonly binding: LarkSessionBinding
  readonly liveAgent: Agent | undefined
  readonly effectivePreset: string
  readonly effectiveProfileId?: string
  readonly runtimeLabel: string
  readonly catalogProvider?: string
  readonly currentProvider?: string
  readonly targetModel: string
  readonly targetEffort?: string
  readonly matchedEntry?: CatalogModelEntry
  readonly displayModel: string
}): Promise<void> {
  const {
    host,
    cmdInput,
    binding,
    liveAgent,
    effectivePreset,
    effectiveProfileId,
    runtimeLabel,
    catalogProvider,
    currentProvider,
    targetModel,
    targetEffort,
    matchedEntry,
    displayModel,
  } = input
  const launch =
    effectivePreset && typeof host.runtimes?.resolveAgentLaunch === 'function'
      ? await host.runtimes
          .resolveAgentLaunch({
            agentPreset: effectivePreset,
            ...(effectiveProfileId ? { runtimeProfileId: effectiveProfileId } : {}),
            explicitModel: targetModel,
            ...(targetEffort ? { explicitReasoningEffort: targetEffort } : {}),
          })
          // Best-effort provider lookup; fall back to catalog/binding provider below.
          .catch(() => undefined)
      : undefined
  const provider =
    matchedEntry?.provider ??
    launch?.provider ??
    catalogProvider ??
    currentProvider ??
    (typeof host.runtimes?.providerFor === 'function'
      ? host.runtimes.providerFor(binding.agentPreset)
      : undefined)

  if (liveAgent && provider) {
    try {
      liveAgent.model.select({
        provider,
        model: targetModel,
        ...(targetEffort
          ? { reasoningEffort: brandString<ReasoningEffortId>(targetEffort) }
          : {}),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await cmdInput.reply(`切换当前会话模型失败（${runtimeLabel}）：${msg}`)
      return
    }
  }
  host.store.upsertBinding({
    ...binding,
    model: targetModel,
    ...(targetEffort ? { reasoningEffort: targetEffort } : { reasoningEffort: undefined }),
    runtimePinned: true,
  })
  const effortNote = targetEffort ? ` · 思考强度 ${targetEffort}` : ''
  await cmdInput.reply(
    `当前会话模型已切换为 ${displayModel}${effortNote}（仅对本会话生效，不改默认配置；下一轮对话起生效）。`,
  )
}

function resolveGroupModelWriteTarget(
  input: SlashCommandInput,
): { readonly ok: true; readonly chatId: string } | { readonly ok: false; readonly message: string } {
  const denied = validateGroupAdminAction(input.bot, input, {
    actionLabel: '修改本群默认模型',
    consoleHintTarget: '本群默认模型',
    extraHint: '如需临时切换单话题模型，请在对应活跃话题内使用 /model。',
  })
  if (denied) {
    return { ok: false, message: denied }
  }
  const chatId = input.chatId?.trim() || input.group?.chatId?.trim() || ''
  if (!chatId) {
    return { ok: false, message: '无法识别当前群聊 ID，请在 WorkMate 控制台修改本群默认模型。' }
  }
  return { ok: true, chatId }
}

async function applyGroupDefaultModelSwitch(input: {
  readonly host: SlashCommandHost
  readonly cmdInput: SlashCommandInput
  readonly targetChatId: string
  readonly effectivePreset: string
  readonly effectiveProfileId?: string
  readonly runtimeLabel: string
  readonly targetModel: string
  readonly targetEffort?: string
  readonly displayModel: string
}): Promise<void> {
  const {
    host,
    cmdInput,
    targetChatId,
    effectivePreset,
    effectiveProfileId,
    runtimeLabel,
    targetModel,
    targetEffort,
    displayModel,
  } = input
  const existingGroup = host.store.getGroup(cmdInput.bot.id, targetChatId)
  host.store.upsertGroup({
    ...(existingGroup ?? { botId: cmdInput.bot.id, chatId: targetChatId, enabled: true }),
    runtimeMode: 'override',
    agentPreset: effectivePreset,
    runtimeProfileId: effectiveProfileId ?? '',
    model: targetModel,
    reasoningEffort: targetEffort ?? '',
  })
  const effortNote = targetEffort ? ` · 思考强度 ${targetEffort}` : ''
  await cmdInput.reply(
    `本群默认模型已切换为 ${displayModel}${effortNote}（运行时 ${runtimeLabel}，仅对本群生效，不影响其他群与全局默认；新对话及未锁定话题下一轮起生效）。`,
  )
}

async function switchModel(
  host: SlashCommandHost,
  input: SlashCommandInput,
  liveAgent: Agent | undefined,
  isGroupChat: boolean,
): Promise<void> {
  const { modelQuery, effortQuery } = parseModelCommandArgs(input.command.args)
  const binding = host.store.getBinding(input.routeKey)
  const effective = resolveEffectiveAgentRuntime(input.bot, isGroupChat ? input.group : undefined)

  let targetGroupChatId = ''
  if (isGroupChat && !binding && modelQuery) {
    const gate = resolveGroupModelWriteTarget(input)
    if (!gate.ok) {
      await input.reply(gate.message)
      return
    }
    targetGroupChatId = gate.chatId
  }

  const effectivePreset = binding?.agentPreset ?? effective.agentPreset
  const effectiveProfileId = binding ? binding.runtimeProfileId : effective.runtimeProfileId
  const runtimeLabel = formatRuntimeWithProfile(effectivePreset, effectiveProfileId)
  const {
    selection: currentSel,
    explicitModel: explicitModelId,
    explicitEffort,
  } = readExplicitModelContext(binding, liveAgent, effective)

  const catalogResult = await fetchAvailableModelsForPreset(host, effectivePreset, effectiveProfileId)
  const availableModels = catalogResult.models

  if (!modelQuery) {
    await replyModelCatalog({
      host,
      reply: input.reply,
      agentPreset: effectivePreset,
      ...(effectiveProfileId ? { runtimeProfileId: effectiveProfileId } : {}),
      runtimeLabel,
      isGroupChat,
      hasBinding: Boolean(binding),
      effectiveSource: effective.source,
      explicitModelId,
      explicitEffort,
      availableModels,
    })
    return
  }

  if (
    isGroupChat &&
    !binding &&
    !effortQuery &&
    modelQuery.toLowerCase() === 'inherit' &&
    !availableModels.some((m) => m.id.toLowerCase() === 'inherit')
  ) {
    await handleGroupModelInherit(host, input, targetGroupChatId)
    return
  }

  const resolved = resolveTargetModelAndEffort({
    modelQuery,
    effortQuery,
    runtimeLabel,
    explicitCurrentEffort: explicitEffort,
    availableModels,
  })
  if (!resolved.ok) {
    await input.reply(resolved.errorMessage)
    return
  }

  const { targetModel, targetEffort, matchedEntry } = resolved
  const displayModel =
    matchedEntry?.name && matchedEntry.name !== targetModel
      ? `${matchedEntry.name} (${targetModel})`
      : targetModel

  if (binding) {
    await applySessionModelSwitch({
      host,
      cmdInput: input,
      binding,
      liveAgent,
      effectivePreset,
      ...(effectiveProfileId ? { effectiveProfileId } : {}),
      runtimeLabel,
      ...(catalogResult.provider ? { catalogProvider: catalogResult.provider } : {}),
      ...(currentSel?.provider ? { currentProvider: currentSel.provider } : {}),
      targetModel,
      ...(targetEffort ? { targetEffort } : {}),
      ...(matchedEntry ? { matchedEntry } : {}),
      displayModel,
    })
    return
  }

  if (isGroupChat) {
    await applyGroupDefaultModelSwitch({
      host,
      cmdInput: input,
      targetChatId: targetGroupChatId,
      effectivePreset,
      ...(effectiveProfileId ? { effectiveProfileId } : {}),
      runtimeLabel,
      targetModel,
      ...(targetEffort ? { targetEffort } : {}),
      displayModel,
    })
    return
  }

  // P2P without active session: update Bot default model.
  host.store.upsertBot(
    {
      ...input.bot,
      model: targetModel,
      ...(targetEffort ? { reasoningEffort: targetEffort } : { reasoningEffort: undefined }),
    },
    { preserveUninitializedAdmins: true },
  )
  const effortNote = targetEffort ? `（思考强度 ${targetEffort}）` : ''
  await input.reply(`默认模型已更新为 ${targetModel}${effortNote}`)
}
