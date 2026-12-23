import {
  FEISHU_CARD_FALLBACK_TEXT,
  buildFeishuThreadAppLink,
  buildTopicListCard,
  buildTopicSummaryCard,
  deriveHeuristicTopicTitle,
  extractPureUserIntent,
  extractRouteScope,
  redactSecretsAndPii,
  resolveEffectiveCardBot,
  type GroupReplyMode,
  type GroupSessionMode,
  type LarkHistoryMessage,
  type TopicListCardItem,
  type TopicStatus,
} from '@workmate/channel-lark'
import { readSessionPreview } from '../session-preview.js'
import type { SlashCommandHost, SlashCommandInput } from '../slash-commands.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkSessionBinding } from '../types.js'
import { readTabTarget } from './topic-tab-reconciliation.js'
import { isGroupTopicEligible, resolveCanonicalTopicAnchor } from './topic-service.js'

const MAX_TASKS_DISPLAY = 15
const SUMMARY_LLM_TIMEOUT_MS = 10_000
const MAX_SUMMARY_TRANSCRIPT_CHARS = 7_500

type TasksSubAction = 'pin' | 'unpin' | 'tab' | 'untab'

function parseTasksSubAction(rawArgs: string): TasksSubAction | undefined {
  const token = rawArgs.trim().toLowerCase()
  if (token === 'pin' || token === 'board') return 'pin'
  if (token === 'unpin') return 'unpin'
  if (token === 'tab') return 'tab'
  if (token === 'untab') return 'untab'
  return undefined
}

function persistChatTabToggle(
  host: SlashCommandHost,
  chatId: string,
  botId: string,
  topicChatTabEnabled: 'on' | 'off',
): boolean {
  const actor = readTabTarget(host.store.topicBoardRepo, chatId)?.actor
  if (actor && topicChatTabEnabled === 'on') {
    const bot = host.store.getBot(botId)
    if (!bot?.enabled || actor.chatId !== chatId || actor.botId !== botId ||
        actor.appId !== bot.larkAppId || !host.store.getGroup(botId, chatId)?.enabled) return false
  }
  const ownerBotId = actor ? botId : host.topics?.resolveOwnerBotId(chatId, botId) ?? botId
  const targetBotIds = new Set([botId, ownerBotId])
  for (const targetId of targetBotIds) {
    if (!host.store.getBot(targetId)) continue
    const existing = host.store.getGroup(targetId, chatId)
    host.store.upsertGroup({
      ...(existing ?? {}),
      botId: targetId,
      chatId,
      topicChatTabEnabled,
    })
  }
  return true
}

async function handleTasksBoardOrTabAction(
  host: SlashCommandHost,
  input: SlashCommandInput,
  action: TasksSubAction,
): Promise<void> {
  if (input.chatType !== 'group' || !input.chatId) {
    await input.reply('群顶看板与群顶栏标签页仅适用于群聊。')
    return
  }
  const chatId = input.chatId
  if (!host.topicBoard) {
    await input.reply('任务看板服务暂未就绪，请稍后重试。')
    return
  }

  if (host.topicBoard.isRemoving?.(chatId, input.bot.id)) {
    await input.reply('正在删除数字伙伴或解绑群聊，请稍后重试。')
    return
  }

  if (action === 'pin') {
    if (!host.topicBoard.enableBoardForCommand(chatId, input.bot.id)) {
      await input.reply('没有可用的在群数字伙伴，未开启看板。请确认群成员和绑定后重试。')
      return
    }
    const res = await host.topicBoard.syncBoardNow(chatId, input.bot.id, { ensurePin: true })
    if (!res.ok && !res.messageId) {
      await input.reply(`已开启本群动态任务看板，但同步失败：${res.error ?? '未知错误'}`)
      return
    }
    const card = res.action === 'patched' ? '已刷新原任务看板卡片' : '已在群主消息流发送动态任务看板'
    const pin = res.ok ? '已加入群 Pin' : res.error
    await input.reply([`${card}，${pin}`, res.warning].filter(Boolean).join('。') + '。')
    return
  }

  if (action === 'unpin') {
    host.store.disableChatTopicBoard(chatId)
    const res = await host.topicBoard.unpinBoard(chatId, input.bot.id)
    const status = res.ok
      ? '已关闭本群动态任务看板，已清理看板消息 Pin。'
      : `已停止自动更新。${res.error ?? '取消看板 Pin 失败'}。请用 /tasks unpin 重试。`
    await input.reply(status + (res.warning ?? ''))
    return
  }

  if (host.topicBoard.isTabClosing?.(chatId)) {
    await input.reply('正在移除本群标签页，请稍后重试。')
    return
  }

  if (action === 'tab') {
    if (!persistChatTabToggle(host, chatId, input.bot.id, 'on')) {
      await input.reply('群标签页已有维护伙伴，请使用原群绑定的原应用重试。')
      return
    }
    const res = await host.topicBoard.syncChatTab(chatId, input.bot.id)
    if (!res.ok) {
      await input.reply(`已记录群顶栏标签页开启状态，但挂载失败：${res.error ?? '未知错误'}`)
      return
    }
    const label =
      res.action === 'unchanged'
        ? '群顶栏「任务看板」标签页已是最新状态。'
        : res.action === 'updated'
          ? '已更新群顶栏「任务看板」标签页。'
          : '已为本群挂载群顶栏「任务看板」标签页。'
    await input.reply(label + '已确认飞书内嵌配置，群成员需能访问看板服务地址。')
    return
  }

  persistChatTabToggle(host, chatId, input.bot.id, 'off')
  const res = await host.topicBoard.removeChatTab(chatId, input.bot.id, 'if-unused')
  if (!res.ok) {
    await input.reply(`已关闭群顶栏标签页配置，但移除远端标签页失败：${res.error ?? '未知错误'}`)
    return
  }
  await input.reply(res.action === 'unchanged'
    ? '已关闭当前伙伴的群标签页配置。群内仍有其他伙伴启用看板，已保留标签页。'
    : '已关闭并移除本群顶栏「任务看板」标签页。')
}

interface ParsedTasksFilter {
  readonly status?: TopicStatus
  readonly query?: string
  readonly filterLabel?: string
}

interface TopicTranscriptTurn {
  readonly role: 'user' | 'assistant'
  readonly speaker?: string
  readonly text: string
}

interface StructuredTopicSummary {
  readonly goal: string
  readonly progress: string
  readonly nextSteps: string
  readonly fallbackMode: boolean
}

function parseTasksFilter(rawArgs: string): ParsedTasksFilter {
  const arg = rawArgs.trim()
  if (!arg) return {}
  const lower = arg.toLowerCase()
  if (lower === 'all' || arg === '全部') {
    return { filterLabel: '全部' }
  }
  if (lower === 'active' || arg === '进行中') {
    return { status: 'active', filterLabel: '进行中' }
  }
  if (lower === 'waiting' || arg === '待确认') {
    return { status: 'waiting', filterLabel: '待确认' }
  }
  if (lower === 'done' || arg === '已完成') {
    return { status: 'done', filterLabel: '已完成' }
  }
  return { query: arg, filterLabel: `筛选：${arg.slice(0, 20)}` }
}

function resolveGroupTopicContext(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): {
  readonly eligible: boolean
  readonly topic?: ChatTopicRecord
  readonly topicAnchor?: string
  readonly rootMessageId?: string
  readonly threadId?: string
  readonly sessionId?: string
} {
  const chatId = input.chatId?.trim() ?? ''
  if (input.chatType !== 'group' || !chatId) {
    return { eligible: false }
  }

  const effectiveGroup =
    input.group ??
    (typeof host.store.getEffectiveGroup === 'function'
      ? host.store.getEffectiveGroup(input.bot.id, chatId)
      : host.store.getGroup(input.bot.id, chatId))
  const effectiveSessionMode: GroupSessionMode =
    effectiveGroup && effectiveGroup.sessionMode !== 'inherit'
      ? effectiveGroup.sessionMode
      : input.bot.groupSessionMode
  const configuredReplyMode: GroupReplyMode =
    effectiveGroup && effectiveGroup.replyMode !== 'inherit'
      ? effectiveGroup.replyMode
      : input.bot.groupReplyMode
  const effectiveReplyMode: GroupReplyMode = input.threadId ? 'new-topic' : configuredReplyMode

  const routeScope = extractRouteScope(input.routeKey).trim()
  const isNonTopicMode =
    routeScope === 'chat' ||
    effectiveSessionMode === 'chat' ||
    effectiveSessionMode === 'per_message'
  if (isNonTopicMode) {
    return { eligible: false }
  }

  const effectiveSessionId = binding?.sessionId
  const anchorInfo = resolveCanonicalTopicAnchor({
    ...(input.rootId ? { rootId: input.rootId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    replyMode: effectiveReplyMode,
    routeKey: input.routeKey,
  })

  // In `new-topic` mode, a main-stream quote reply (`!threadId && rootId`) spawns a separate
  // topic rather than targeting the quoted thread; do not bind a bare command message as a topic.
  const isMainStreamQuoteInNewTopicMode =
    effectiveReplyMode === 'new-topic' && !input.threadId && Boolean(input.rootId)
  const hasRealTopicContext = Boolean(
    !isMainStreamQuoteInNewTopicMode &&
      (input.threadId ||
        input.rootId ||
        binding ||
        routeScope.startsWith('omt_') ||
        (routeScope.startsWith('om_') && routeScope !== input.messageId)),
  )

  const topic = hasRealTopicContext
    ? host.topics?.resolveTopic(chatId, {
        ...(anchorInfo?.topicAnchor ? { topicAnchor: anchorInfo.topicAnchor } : {}),
        ...(anchorInfo?.rootMessageId ? { rootMessageId: anchorInfo.rootMessageId } : {}),
        ...(anchorInfo?.threadId ? { threadId: anchorInfo.threadId } : {}),
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      })
    : undefined

  const eligible =
    hasRealTopicContext &&
    isGroupTopicEligible({
      chatType: input.chatType,
      sessionMode: effectiveSessionMode,
      routeKey: input.routeKey,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.rootId ? { rootId: input.rootId } : {}),
    })

  return {
    eligible,
    ...(topic ? { topic } : {}),
    ...(topic?.topicAnchor ?? anchorInfo?.topicAnchor
      ? { topicAnchor: topic?.topicAnchor ?? anchorInfo?.topicAnchor }
      : {}),
    ...(topic?.rootMessageId ?? anchorInfo?.rootMessageId
      ? { rootMessageId: topic?.rootMessageId ?? anchorInfo?.rootMessageId }
      : {}),
    ...(topic?.threadId ?? anchorInfo?.threadId
      ? { threadId: topic?.threadId ?? anchorInfo?.threadId }
      : {}),
    ...(effectiveSessionId ?? topic?.latestSessionId
      ? { sessionId: effectiveSessionId ?? topic?.latestSessionId }
      : {}),
  }
}

async function sendCardOrFallback(
  input: SlashCommandInput,
  card: Record<string, unknown>,
  fallbackText: string,
): Promise<void> {
  if (input.replyCard) {
    await input.replyCard(card, fallbackText)
    return
  }
  await input.reply(fallbackText)
}

async function handleTitleCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): Promise<void> {
  if (input.chatType !== 'group' || !input.chatId) {
    await input.reply('`/title` 仅适用于群聊话题。')
    return
  }
  if (!host.topics) {
    await input.reply('话题管理服务暂不可用。')
    return
  }

  const ctx = resolveGroupTopicContext(host, input, binding)
  if (!ctx.eligible && !ctx.topic) {
    await input.reply('请在具体群聊话题内使用 `/title <新标题>` 修改话题标题。')
    return
  }

  const nextTitle = input.command.args.trim()
  if (!nextTitle) {
    const current = ctx.topic?.title.trim()
    await input.reply(
      current
        ? `当前话题标题：📌 ${current}\n用法：/title <新标题>`
        : '当前话题尚未设置标题。\n用法：/title <新标题>',
    )
    return
  }

  const res = host.topics.renameTopic({
    chatId: input.chatId,
    botId: input.bot.id,
    rawTitle: nextTitle,
    ...(ctx.topicAnchor ? { topicAnchor: ctx.topicAnchor } : {}),
    ...(ctx.rootMessageId ? { rootMessageId: ctx.rootMessageId } : {}),
    ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    createIfMissing: true,
  })
  if (!res.ok) {
    await input.reply(res.error)
    return
  }
  await input.reply(`已将当前话题标题修改为：📌 ${res.topic.title}`)
}

async function handleDoneCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): Promise<void> {
  if (input.chatType !== 'group' || !input.chatId) {
    await input.reply('`/done` 仅适用于群聊话题。')
    return
  }
  const ctx = resolveGroupTopicContext(host, input, binding)
  if (!ctx.eligible && !ctx.topic) {
    await input.reply('请在具体群聊话题内使用 `/done` 标记话题完成。')
    return
  }

  try {
    const saved = await host.topics?.markDone({
      chatId: input.chatId,
      botId: input.bot.id,
      ...(ctx.topicAnchor ? { topicAnchor: ctx.topicAnchor } : {}),
      ...(ctx.rootMessageId ? { rootMessageId: ctx.rootMessageId } : {}),
      ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      reason: 'command_done',
      createIfMissing: Boolean(binding || ctx.threadId || ctx.rootMessageId),
    })
    if (saved?.status !== 'done') {
      await input.reply('未能保存话题完成状态，请稍后重试。')
      return
    }
  } catch {
    await input.reply('保存话题完成状态失败，未归档当前会话，请稍后重试。')
    return
  }
  await host.unbindRoute(input.routeKey, { archive: true })
  await input.reply('已标记当前话题为已完成（后续在此话题继续发言会自动重新开启）。')
}

async function handleTasksCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
): Promise<void> {
  if (input.chatType !== 'group' || !input.chatId) {
    await input.reply('`/tasks` 仅适用于群聊，请在群聊中发送 `/tasks` 查看本群任务清单。')
    return
  }

  const chatId = input.chatId
  const subAction = parseTasksSubAction(input.command.args)
  if (subAction) {
    await handleTasksBoardOrTabAction(host, input, subAction)
    return
  }
  const filter = parseTasksFilter(input.command.args)
  const counts = host.store.topicRepo.countTopicsByChat(chatId)
  let topics: ChatTopicRecord[]
  let totalMatched: number

  if (filter.status || filter.query) {
    topics = host.store.topicRepo.listTopicsByChat(chatId, {
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.query ? { query: filter.query } : {}),
      limit: MAX_TASKS_DISPLAY,
    })
    totalMatched = filter.query
      ? host.store.topicRepo.countTopicsByChatFiltered(chatId, {
          ...(filter.status ? { status: filter.status } : {}),
          query: filter.query,
        })
      : filter.status
        ? counts[filter.status]
        : topics.length
  } else {
    // Prioritize open items (active -> waiting) before filling remaining slots with recent done topics.
    const activeItems = host.store.topicRepo.listTopicsByChat(chatId, {
      status: 'active',
      limit: MAX_TASKS_DISPLAY,
    })
    const remainingAfterActive = Math.max(0, MAX_TASKS_DISPLAY - activeItems.length)
    const waitingItems =
      remainingAfterActive > 0
        ? host.store.topicRepo.listTopicsByChat(chatId, {
            status: 'waiting',
            limit: remainingAfterActive,
          })
        : []
    const remainingAfterOpen = Math.max(
      0,
      MAX_TASKS_DISPLAY - activeItems.length - waitingItems.length,
    )
    const doneItems =
      remainingAfterOpen > 0
        ? host.store.topicRepo.listTopicsByChat(chatId, {
            status: 'done',
            limit: remainingAfterOpen,
          })
        : []
    topics = [...activeItems, ...waitingItems, ...doneItems]
    totalMatched = counts.active + counts.waiting + counts.done
  }

  const effectiveGroup =
    input.group ??
    (typeof host.store.getEffectiveGroup === 'function'
      ? host.store.getEffectiveGroup(input.bot.id, chatId)
      : host.store.getGroup(input.bot.id, chatId))
  const cardBot = resolveEffectiveCardBot(input.bot, effectiveGroup)

  const cardItems: TopicListCardItem[] = topics.map((t) => {
    const ownerBot = host.store.getBot(t.ownerBotId)
    const threadUrl = buildFeishuThreadAppLink(chatId, t.threadId)
    const sessionUrl =
      cardBot.dshSessionLinkInCard && t.latestSessionId
        ? host.sessionWebUrl(t.latestSessionId)
        : undefined
    return {
      title: t.title || '未命名话题',
      status: t.status,
      ...(ownerBot?.name ? { ownerName: ownerBot.name } : {}),
      ...(t.creatorName ? { creatorName: t.creatorName } : {}),
      ...(t.lastActorName ? { lastActorName: t.lastActorName } : {}),
      updatedAtMs: t.updatedAtMs,
      turnCount: t.turnCount,
      ...(threadUrl ? { threadUrl } : {}),
      ...(sessionUrl ? { sessionUrl } : {}),
    }
  })

  const card = buildTopicListCard({
    ...(effectiveGroup?.chatName ? { chatName: effectiveGroup.chatName } : {}),
    ...(filter.filterLabel ? { filterLabel: filter.filterLabel } : {}),
    counts,
    items: cardItems,
    totalMatched,
  })
  const fallbackLines = [
    `本群任务清单（进行中 ${counts.active} · 待确认 ${counts.waiting} · 已完成 ${counts.done}）`,
    ...(cardItems.length === 0
      ? ['暂无匹配的话题任务。']
      : cardItems.map((i) => `- [${i.status}] ${i.title}`)),
  ]
  await sendCardOrFallback(input, card, fallbackLines.join('\n'))
}

function collectPreviewTurns(
  items: readonly { readonly kind: string; readonly text?: string; readonly synthetic?: boolean }[],
): TopicTranscriptTurn[] {
  const out: TopicTranscriptTurn[] = []
  for (const item of items) {
    if (item.synthetic) continue
    if (item.kind !== 'user' && item.kind !== 'assistant') continue
    const raw = item.text?.trim() ?? ''
    if (!raw) continue
    const clean =
      item.kind === 'user' ? extractPureUserIntent(raw) : raw.replace(/\s+\n/g, '\n').trim()
    if (!clean) continue
    if (item.kind === 'user' && /^\/(?:summary|tasks|topics|title|done|help)\b/i.test(clean)) {
      continue
    }
    out.push({ role: item.kind, text: redactSecretsAndPii(clean) })
  }
  return out
}

function collectFeishuHistoryTurns(messages: readonly LarkHistoryMessage[]): TopicTranscriptTurn[] {
  const out: TopicTranscriptTurn[] = []
  for (const m of messages) {
    const clean = extractPureUserIntent(m.text)
    if (!clean) continue
    if (clean === FEISHU_CARD_FALLBACK_TEXT) continue
    if (m.senderType === 'user' && /^\/(?:summary|tasks|topics|title|done|help)\b/i.test(clean)) {
      continue
    }
    out.push({
      role: m.senderType === 'bot' ? 'assistant' : 'user',
      ...(m.senderName ? { speaker: m.senderName } : {}),
      text: redactSecretsAndPii(clean),
    })
  }
  return out
}

function formatTranscriptForSummary(turns: readonly TopicTranscriptTurn[]): string {
  const lines: string[] = []
  let total = 0
  // Keep opening user intent + most recent tail within character budget.
  const selected =
    turns.length > 20 ? [...turns.slice(0, 4), ...turns.slice(-16)] : turns
  for (const turn of selected) {
    const prefix = turn.role === 'user' ? `用户${turn.speaker ? `(${turn.speaker})` : ''}` : `助手${turn.speaker ? `(${turn.speaker})` : ''}`
    const snippet = turn.text.length > 600 ? `${turn.text.slice(0, 599)}…` : turn.text
    const line = `${prefix}: ${snippet}`
    if (total + line.length > MAX_SUMMARY_TRANSCRIPT_CHARS) break
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

function parseLlmSummaryJson(raw: string): { goal: string; progress: string; nextSteps: string } | undefined {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return undefined
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>
    const goal = typeof parsed.goal === 'string' ? parsed.goal.trim() : ''
    const progress = typeof parsed.progress === 'string' ? parsed.progress.trim() : ''
    const nextSteps = typeof parsed.nextSteps === 'string' ? parsed.nextSteps.trim() : ''
    if (!goal && !progress) return undefined
    return { goal, progress, nextSteps }
  } catch {
    return undefined
  }
}

async function generateLlmTopicSummary(
  host: SlashCommandHost,
  input: SlashCommandInput,
  transcript: string,
  topicTitle: string,
  status: TopicStatus,
): Promise<StructuredTopicSummary | undefined> {
  if (
    !host.ctx.llm ||
    typeof host.ctx.llm.stream !== 'function' ||
    typeof host.runtimes?.resolveNativeLlmTarget !== 'function'
  ) {
    return undefined
  }
  const routerProvider = input.bot.router?.provider?.trim() || undefined
  const routerModel = input.bot.router?.model?.trim() || undefined
  const target = await host.runtimes
    .resolveNativeLlmTarget({
      ...(routerProvider ? { provider: routerProvider } : {}),
      ...(routerModel ? { model: routerModel } : {}),
    })
    // Best-effort lightweight summary target lookup; deterministic fallback handles absence.
    .catch(() => undefined)
  if (!target) return undefined

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SUMMARY_LLM_TIMEOUT_MS)
  timer.unref?.()
  const onShutdown = () => controller.abort()
  host.shutdownSignal?.addEventListener('abort', onShutdown, { once: true })

  try {
    const system = [
      '你是飞书群聊话题回顾助手。根据给定话题对话记录，提炼精炼中文摘要并严格输出合法 JSON：',
      '{"goal":"原始目标（1-2句）","progress":"当前进展（2-4条要点或简短段落）","nextSteps":"待办与阻塞（无则写「暂无明确待办或阻塞」）"}',
      '禁止编造未出现的事实，禁止输出手机号、邮箱或密钥，不要在 JSON 外输出额外说明。',
    ].join('\n')
    const user = `话题标题：${topicTitle || '未命名话题'}\n当前状态：${status}\n\n对话记录：\n${transcript}`
    const stream = host.ctx.llm.stream({
      provider: target.provider,
      model: target.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens: 700,
      temperature: 0.2,
      signal: controller.signal,
    })
    const chunks: string[] = []
    const blocks: string[] = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        chunks.push(chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text) {
        blocks.push(chunk.block.text)
      } else if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') {
        return undefined
      }
    }
    const parsed = parseLlmSummaryJson(chunks.join('') || blocks.join(''))
    if (!parsed) return undefined
    return {
      ...parsed,
      fallbackMode: false,
    }
  } catch {
    // Graceful degradation: timeout or model error falls back to deterministic extraction.
    return undefined
  } finally {
    clearTimeout(timer)
    host.shutdownSignal?.removeEventListener('abort', onShutdown)
  }
}

function buildDeterministicSummary(
  turns: readonly TopicTranscriptTurn[],
  topic: ChatTopicRecord | undefined,
): StructuredTopicSummary {
  const firstUser = turns.find((t) => t.role === 'user')
  const assistantTurns = turns.filter((t) => t.role === 'assistant')
  const recentAssistants = assistantTurns.slice(-2)
  const latestUser = [...turns].reverse().find((t) => t.role === 'user')

  const trimSnippet = (raw: string, maxChars: number): string => {
    const clean = raw.replace(/\s+/g, ' ').trim()
    const chars = [...clean]
    if (chars.length <= maxChars) return clean
    return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
  }

  const goal = firstUser
    ? trimSnippet(firstUser.text, 240)
    : topic?.title || '（未提取到明确初始目标）'

  const progress =
    recentAssistants.length > 0
      ? recentAssistants
          .map((a) => `- ${trimSnippet(a.text, 220)}`)
          .join('\n')
      : latestUser
        ? `最近讨论：${trimSnippet(latestUser.text, 220)}`
        : '（暂无明确进展记录）'

  const status = topic?.status ?? 'active'
  const nextSteps =
    status === 'done'
      ? '当前话题已标记完成，暂无待办项。'
      : status === 'waiting'
        ? '当前存在待人工审批或确认的交互项，等待群成员处理后继续推进。'
        : '话题仍在推进中，可继续在话题内补充需求或完成后发送 `/done` 结单。'

  return { goal, progress, nextSteps, fallbackMode: true }
}

async function handleSummaryCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): Promise<void> {
  if (input.chatType !== 'group' || !input.chatId) {
    await input.reply('`/summary` 仅适用于群聊话题。')
    return
  }

  const ctx = resolveGroupTopicContext(host, input, binding)
  if (!ctx.sessionId && !ctx.threadId && !ctx.topic) {
    await input.reply('请在已有对话记录的群聊话题内使用 `/summary` 生成回顾。')
    return
  }

  let turns: TopicTranscriptTurn[] = []
  if (ctx.sessionId) {
    try {
      const preview = await readSessionPreview(host.ctx, ctx.sessionId, { maxEvents: 400 })
      if (preview.found && preview.items.length > 0) {
        turns = collectPreviewTurns(preview.items)
      }
    } catch {
      // Fall back to Feishu thread history when local session preview is unavailable.
    }
  }

  const historyTargetId = ctx.threadId ?? ctx.rootMessageId
  if (turns.length < 2 && historyTargetId && host.listThreadMessages) {
    try {
      const history = await host.listThreadMessages(input.bot.id, input.chatId, historyTargetId, 30)
      const feishuTurns = collectFeishuHistoryTurns(history)
      if (feishuTurns.length > turns.length) {
        turns = feishuTurns
      }
    } catch {
      // Best-effort Feishu thread history fallback.
    }
  }

  if (turns.length === 0) {
    await input.reply('当前话题暂无足够对话内容可供总结。')
    return
  }

  const status: TopicStatus = ctx.topic?.status ?? 'active'
  const effectiveTitle =
    ctx.topic?.title.trim() ||
    deriveHeuristicTopicTitle(turns[0]?.text) ||
    '当前话题'
  const transcript = formatTranscriptForSummary(turns)
  const generated =
    (await generateLlmTopicSummary(host, input, transcript, effectiveTitle, status)) ??
    buildDeterministicSummary(turns, ctx.topic)

  const summaryPlainText = [
    `原始目标：${generated.goal}`,
    `当前进展：${generated.progress}`,
    `待办与阻塞：${generated.nextSteps}`,
  ].join('\n')

  if (ctx.topic && host.topics) {
    host.topics.saveSummary(ctx.topic.chatId, ctx.topic.topicAnchor, summaryPlainText)
  }

  const effectiveGroup =
    input.group ??
    (typeof host.store.getEffectiveGroup === 'function'
      ? host.store.getEffectiveGroup(input.bot.id, input.chatId)
      : host.store.getGroup(input.bot.id, input.chatId))
  const cardBot = resolveEffectiveCardBot(input.bot, effectiveGroup)
  const sessionUrl = ctx.sessionId ? host.sessionWebUrl(ctx.sessionId) : undefined
  const threadUrl = buildFeishuThreadAppLink(input.chatId, ctx.threadId)

  const card = buildTopicSummaryCard({
    topicTitle: effectiveTitle,
    status,
    goal: generated.goal,
    progress: generated.progress,
    nextSteps: generated.nextSteps,
    ...(ctx.topic?.turnCount ? { turnCount: ctx.topic.turnCount } : {}),
    fallbackMode: generated.fallbackMode,
    bot: cardBot,
    ...(sessionUrl ? { sessionUrl } : {}),
    ...(threadUrl ? { threadUrl } : {}),
  })
  await sendCardOrFallback(input, card, `话题回顾 · ${effectiveTitle}\n\n${summaryPlainText}`)
}

/**
 * Thin dispatcher for Phase 1 topic slash commands (`/title`, `/done`, `/tasks`, `/topics`, `/summary`).
 * Returns `true` when the command was handled.
 */
export async function handleTopicSlashCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): Promise<boolean> {
  switch (input.command.name) {
    case 'title':
      await handleTitleCommand(host, input, binding)
      return true
    case 'done':
      await handleDoneCommand(host, input, binding)
      return true
    case 'tasks':
    case 'topics':
      await handleTasksCommand(host, input)
      return true
    case 'board':
      await handleTasksBoardOrTabAction(host, input, 'pin')
      return true
    case 'summary':
      await handleSummaryCommand(host, input, binding)
      return true
    default:
      return false
  }
}

/**
 * Syncs `/close` in a Feishu group topic with `TopicService.markDone`.
 */
export async function syncTopicOnCloseCommand(
  host: SlashCommandHost,
  input: SlashCommandInput,
  binding: LarkSessionBinding | undefined,
): Promise<void> {
  if (!host.topics || input.chatType !== 'group' || !input.chatId) return
  const ctx = resolveGroupTopicContext(host, input, binding)
  if (!ctx.eligible && !ctx.topic) return
  await host.topics.markDone({
    chatId: input.chatId,
    botId: input.bot.id,
    ...(ctx.topicAnchor ? { topicAnchor: ctx.topicAnchor } : {}),
    ...(ctx.rootMessageId ? { rootMessageId: ctx.rootMessageId } : {}),
    ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    reason: 'command_close',
    createIfMissing: Boolean(binding),
  })
}
