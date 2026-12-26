import {
  composeRecentContextImagesReminder,
  type AttachedRecentContextImageSummary,
} from './recent-context-images.js'
import { SILENT_REPLY_SENTINEL } from './reply-text.js'
import type {
  GroupReplyMode,
  InboundLarkMessage,
  LarkBotConfig,
  LarkGroupConfig,
} from './types.js'
import { describeWorkdayReason, type WorkdayInfo } from './workday.js'
import { escapeXmlAttr, unescapeXmlAttr } from './xml-attr.js'

const MAX_PREFETCHED_QUOTE_CHARS = 4000

function unwrapSystemReminder(block: string): string {
  const trimmed = block.trim()
  const match = /^<system_reminder>\s*([\s\S]*?)\s*<\/system_reminder>$/i.exec(trimmed)
  return match?.[1]?.trim() ?? trimmed
}

export const FEISHU_PII_COMPLIANCE_NOTE =
  '合规约束：飞书渠道返回消息严禁包含手机号或邮箱地址，否则会被飞书安全策略拦截导致对方收不到消息（如需提及请用文字代称或脱敏表述）。'

export function composeSystemReminder(
  sections: readonly (string | undefined)[],
): string | undefined {
  const active = sections
    .map((s) => (s ? unwrapSystemReminder(s) : ''))
    .filter(Boolean)
  if (active.length === 0) return undefined
  return `<system_reminder>\n${active.join('\n\n')}\n</system_reminder>`
}

export function composeRoleReminder(
  bot: LarkBotConfig,
  group?: LarkGroupConfig,
): string | undefined {
  const botActive = bot.role.enabled && Boolean(bot.role.systemPrompt.trim() || bot.role.name.trim())
  const groupRole = group?.role

  if (groupRole?.mode === 'override') {
    const body = groupRole.systemPrompt.trim()
    const title = groupRole.name.trim()
    if (!body && !title) return undefined
    return [
      `<role${title ? ` name="${escapeXmlAttr(title)}"` : ''}>`,
      body || `你的角色是：${title}`,
      '</role>',
    ].join('\n')
  }

  const sections: string[] = []
  const roleTitle = groupRole?.name.trim() || (botActive ? bot.role.name.trim() : '')
  if (botActive) {
    sections.push(bot.role.systemPrompt.trim() || `你的角色是：${bot.role.name.trim()}`)
  }
  if (groupRole?.mode === 'append' && groupRole.systemPrompt.trim()) {
    sections.push(groupRole.systemPrompt.trim())
  }
  if (sections.length === 0) return undefined

  return [
    `<role${roleTitle ? ` name="${escapeXmlAttr(roleTitle)}"` : ''}>`,
    sections.join('\n\n'),
    '</role>',
  ].join('\n')
}

export interface PrefetchedQuotedMessageSummary {
  readonly messageId: string
  readonly senderName?: string
  readonly senderType?: 'user' | 'bot'
  readonly msgType: string
  readonly text?: string
  readonly imageCount: number
  readonly attachedImageCount: number
  readonly hasUnfetchedResources?: boolean
}

/**
 * Extracts Feishu message IDs whose full content has already been injected into a
 * session prompt (either as an inbound turn message, a coalesced batch item, or an
 * expanded `<quoted_message>` block). Fallback CLI-hint lines without expanded content
 * are intentionally ignored so a previously failed quote fetch can still be retried.
 */
export function extractInjectedLarkMessageIdsFromText(
  text: string,
  target: Set<string> = new Set(),
): Set<string> {
  if (!text) return target
  const tagAttrRe = /<(?:lark_context|quoted_message)\b[^>]*\bmessage_id="([^"]+)"/g
  for (const match of text.matchAll(tagAttrRe)) {
    const id = match[1] ? unescapeXmlAttr(match[1]).trim() : ''
    if (id) target.add(id)
  }
  const coalescedRe = /(?:^|\n)\[\d+\]\s+[^\n]*\(message_id="([^"]+)"\):/g
  for (const match of text.matchAll(coalescedRe)) {
    const id = match[1] ? unescapeXmlAttr(match[1]).trim() : ''
    if (id) target.add(id)
  }
  return target
}

export interface LarkConversationContextInput {
  readonly bot: Pick<LarkBotConfig, 'id' | 'name' | 'larkAppId'>
  readonly botOpenId?: string
  readonly sessionId?: string
  readonly msg: InboundLarkMessage
  readonly chatName?: string
  readonly senderName?: string
  readonly trigger?:
    | 'p2p'
    | 'mention'
    | 'active-thread'
    | 'substitute'
    | 'listener'
    | 'peer-collab'
    | 'peer-ask'
  readonly allowSilentEmptyReply?: boolean
  readonly replyMode?: GroupReplyMode
  readonly useCard?: boolean
  readonly includeFullGuide?: boolean
  readonly prefetchedQuote?: PrefetchedQuotedMessageSummary
  /** Attached images automatically carried over from very recent prior group messages. */
  readonly recentContextImages?: readonly AttachedRecentContextImageSummary[]
  /**
   * True when `msg.parentId` was already injected into an earlier turn (or an earlier
   * message in the same coalesced batch) of this session, so its full text and images
   * must not be repeated.
   */
  readonly quoteAlreadyInSession?: boolean
  /**
   * Compact single-line collaboration peer anchor injected on follow-up turns of
   * a collab-enabled group session so long conversations retain teammate awareness.
   */
  readonly collabFollowupNote?: string
  readonly finalCollabRound?: boolean
}

function buildLarkContextAttrs(input: LarkConversationContextInput): string[] {
  const { bot, msg } = input
  return [
    `bot_id="${escapeXmlAttr(bot.id)}"`,
    `bot_name="${escapeXmlAttr(bot.name)}"`,
    `app_id="${escapeXmlAttr(bot.larkAppId)}"`,
    ...(input.botOpenId ? [`bot_open_id="${escapeXmlAttr(input.botOpenId)}"`] : []),
    ...(input.sessionId ? [`session_id="${escapeXmlAttr(input.sessionId)}"`] : []),
    `chat_type="${escapeXmlAttr(msg.chatType)}"`,
    `chat_id="${escapeXmlAttr(msg.chatId)}"`,
    ...(input.chatName ? [`chat_name="${escapeXmlAttr(input.chatName)}"`] : []),
    ...(input.trigger ? [`trigger="${escapeXmlAttr(input.trigger)}"`] : []),
    `message_id="${escapeXmlAttr(msg.messageId)}"`,
    ...(msg.rootId || msg.threadId
      ? [`thread_id="${escapeXmlAttr((msg.rootId || msg.threadId)!)}"`]
      : []),
    ...(msg.parentId ? [`quoted_message_id="${escapeXmlAttr(msg.parentId)}"`] : []),
    ...(msg.senderOpenId ? [`sender_open_id="${escapeXmlAttr(msg.senderOpenId)}"`] : []),
    ...(msg.senderUnionId ? [`sender_union_id="${escapeXmlAttr(msg.senderUnionId)}"`] : []),
    ...(input.senderName ? [`sender_name="${escapeXmlAttr(input.senderName)}"`] : []),
    `sender_type="${msg.senderType}"`,
  ]
}

function formatQuotedMessageLines(input: LarkConversationContextInput): string[] {
  const { msg } = input
  if (!msg.parentId) return []

  if (input.quoteAlreadyInSession) {
    // Pure thread continuation (`parentId === rootId`) carries the root id on every
    // reply in Feishu threads; omit the repeated quote body once the root is in context.
    // Explicit mid-thread quotes keep a minimal pointer without re-sending body/images.
    if (msg.rootId && msg.parentId === msg.rootId) return []
    return [
      `引用消息：${msg.parentId}（内容已在本会话前文中，可直接结合上文回复；若前文已被压缩可运行 \`workmate message ${msg.parentId}\` 查原文）`,
    ]
  }

  const q = input.prefetchedQuote
  if (!q || q.messageId !== msg.parentId) {
    return [
      `引用消息：${msg.parentId}（查看全文或下载附件：\`workmate message ${msg.parentId}\`）`,
    ]
  }

  const qAttrs = [
    `message_id="${escapeXmlAttr(q.messageId)}"`,
    `msg_type="${escapeXmlAttr(q.msgType)}"`,
    ...(q.senderName ? [`sender="${escapeXmlAttr(q.senderName)}"`] : []),
    ...(q.senderType ? [`sender_type="${q.senderType}"`] : []),
    ...(q.imageCount > 0 ? [`images="${q.imageCount}"`] : []),
  ]
  const rawText = q.text?.trim() ?? ''
  const truncated = rawText.length > MAX_PREFETCHED_QUOTE_CHARS
  const displayText = truncated ? `${rawText.slice(0, MAX_PREFETCHED_QUOTE_CHARS)}…` : rawText
  const notes: string[] = []
  if (q.attachedImageCount > 0) {
    notes.push(`已自动附带 ${q.attachedImageCount} 张引用图片`)
  }
  if (q.imageCount > q.attachedImageCount) {
    notes.push(
      `另有 ${q.imageCount - q.attachedImageCount} 张引用图片未附带，可运行 \`workmate message ${msg.parentId}\` 查看`,
    )
  }
  if (truncated || q.hasUnfetchedResources) {
    notes.push(`完整内容或附件可运行 \`workmate message ${msg.parentId}\``)
  }
  const quoteContent =
    displayText || (q.imageCount > 0 ? `[图片消息，共 ${q.imageCount} 张]` : `[${q.msgType}]`)
  return [
    `<quoted_message ${qAttrs.join(' ')}>`,
    quoteContent,
    ...(notes.length > 0 ? [`（${notes.join('；')}）`] : []),
    '</quoted_message>',
  ]
}

function resolveReplyConstraintLine(input: LarkConversationContextInput): string | undefined {
  if (input.finalCollabRound) return undefined
  if (input.trigger === 'mention' && input.allowSilentEmptyReply !== true) {
    return `回复约束：用户已显式 @ 提及你，本轮禁止静默、调用 \`workmate silence\` 或输出 \`${SILENT_REPLY_SENTINEL}\`（本轮已送达的普通提问卡按 pending 提示收尾）；若问题超出角色职责范围，请用一句话简短礼貌说明职责边界并拒答。`
  }
  if (input.trigger === 'active-thread') {
    if (input.includeFullGuide === false) {
      return `回复约束：活跃话题内免 @ 续聊；仅属旁白、仅 @ 他人或无需介入确认且准备立即结束本轮时调 \`workmate silence\` 或输出 \`${SILENT_REPLY_SENTINEL}\`（长任务中途/被定时唤醒勿误静默，勿回拒答语）。`
    }
    return `回复约束：当前为活跃话题内免 @ 续聊；仅当判断消息属旁白、仅 @ 他人或无需介入确认且准备立即结束本轮时，调用 \`workmate silence\` 或仅输出 \`${SILENT_REPLY_SENTINEL}\` 保持静默（长任务中途或收到后台任务完成唤醒时切勿误静默吞掉最终回复），勿回复拒答语。`
  }
  if (input.trigger === 'peer-collab') {
    return `回复约束：当前消息来自协作同伴智能体；若仅是确认、致谢或结论已收口无需补充，请直接调用 \`workmate silence\` 或仅输出 \`${SILENT_REPLY_SENTINEL}\` 保持静默，切勿礼貌性互回造成循环。`
  }
  if (input.trigger === 'peer-ask') {
    return '回复约束：当前为同机协作静默快问，你的回复仅返回给发起伙伴且不会发往群聊；请直接给出精炼准确的查核结论，勿调用 `workmate silence` 或 `workmate send`。'
  }
  if (
    input.allowSilentEmptyReply === false &&
    (input.trigger === 'p2p' || input.trigger === 'substitute' || input.trigger === 'listener')
  ) {
    return `回复约束：本轮禁止静默、调用 \`workmate silence\` 或输出 \`${SILENT_REPLY_SENTINEL}\`（本轮已送达的普通提问卡按 pending 提示收尾）；若问题超出角色职责范围或暂无法处理，请用一句话简短直接说明原因。`
  }
  return undefined
}

const ORDINARY_QUESTION_NOTE =
  '日常提问省略 `--timeout`，仅按用户明确要求或专项测试另设，勿用几秒超时提前结束。本轮普通提问卡已送达就算已回复，不再另发等待提醒或复述问题和选项。无其他输入或新信息时按 pending 提示收尾。保留新进展、风险和最终答复。'

export function composeLarkContextReminder(input: LarkConversationContextInput): string {
  const attrs = buildLarkContextAttrs(input)
  const bodyLines: string[] = []

  const peerMentions = input.msg.mentions.filter(
    (m) => m.openId && m.openId !== input.botOpenId && m.openId !== input.msg.botOpenId,
  )
  if (peerMentions.length > 0) {
    const formatted = peerMentions
      .map((m) => `${m.name || m.key}(open_id="${m.openId}")`)
      .join('、')
    bodyLines.push(`提及成员：${formatted}`)
  }

  bodyLines.push(...formatQuotedMessageLines(input))

  const recentContextImagesBlock = composeRecentContextImagesReminder(input.recentContextImages)
  if (recentContextImagesBlock) {
    bodyLines.push(recentContextImagesBlock)
  }

  const replyConstraint = resolveReplyConstraintLine(input)
  if (replyConstraint) {
    bodyLines.push(replyConstraint)
  }

  if (input.collabFollowupNote?.trim()) {
    bodyLines.push(input.collabFollowupNote.trim())
  }
  if (input.includeFullGuide !== false) {
    bodyLines.push(
      '飞书工具：发送本地图片/文件/卡片、长等待（如 `schedule`）前中途阶段播报、读取群或话题历史、查询本群成员 `open_id`（`<at id="ou_xxx">姓名</at>`）及管理提醒/定时任务，使用 `workmate` CLI（见 `workmate` 技能）；未开启过程消息时，默认仅将本轮最终回复发往飞书，请确保最终回复自包含完整结论。',
      '交互确认：需要用户做单选/多选确认、一次性确认多个问题或补充自定义选项时，优先调用交互提问工具（`ask_question` / `AskUserQuestion` / `ask_user_question` 或 `workmate ask`）发送飞书交互卡片，避免只发纯文字选项让用户打字（简单是非追问除外）。普通提问返回 pending、ASK_PENDING 或等待超时时，停止依赖答案的操作并结束本轮，不猜答案、不重问、不轮询。未确认送达时按工具提示说明可用入口。收到回答后按实际选择续办，跳过不代表授权。',
      FEISHU_PII_COMPLIANCE_NOTE,
    )
  }

  if (input.includeFullGuide !== false || (input.trigger && input.trigger !== 'peer-ask')) {
    bodyLines.push(ORDINARY_QUESTION_NOTE)
  }

  if (bodyLines.length === 0) {
    return `<lark_context ${attrs.join(' ')} />`
  }
  return [`<lark_context ${attrs.join(' ')}>`, ...bodyLines, '</lark_context>'].join('\n')
}

export interface ScheduleTargetContextItem {
  readonly botId: string
  readonly botName: string
  readonly larkAppId: string
  readonly botOpenId?: string
  readonly chatType?: 'group' | 'p2p'
  readonly chatId: string
  readonly chatName: string
  readonly userName?: string
  readonly replyToMessageId?: string
}

export interface ScheduleContextReminderInput {
  readonly scheduleId: string
  readonly title: string
  readonly enabled: boolean
  readonly deliveryMode: 'chat' | 'thread'
  readonly notifyOn: 'non_empty' | 'always' | 'error_only'
  readonly skipNonWorkdays?: boolean
  readonly workday?: WorkdayInfo
  readonly targets: readonly ScheduleTargetContextItem[]
}

export function composeScheduleContextReminder(input: ScheduleContextReminderInput): string {
  const attrs = [
    `schedule_id="${escapeXmlAttr(input.scheduleId)}"`,
    `title="${escapeXmlAttr(input.title)}"`,
    `delivery_mode="${input.deliveryMode}"`,
    `notify_on="${input.notifyOn}"`,
    ...(input.skipNonWorkdays ? ['skip_non_workdays="true"'] : []),
    ...(input.workday
      ? [
          `today="${escapeXmlAttr(input.workday.date)}"`,
          `is_workday="${input.workday.isWorkday ? 'true' : 'false'}"`,
          `day_reason="${escapeXmlAttr(input.workday.reason)}"`,
          ...(input.workday.holidayName
            ? [`holiday="${escapeXmlAttr(input.workday.holidayName)}"`]
            : []),
        ]
      : []),
  ]
  const lines: string[] = [`<schedule ${attrs.join(' ')}>`]

  if (input.workday) {
    lines.push(
      `- 今日日历（确定性工具判定，勿自行推算）：${input.workday.date} ${describeWorkdayReason(input.workday)}；如需判断其他日期是否为工作日/非工作日，运行 \`workmate workday [YYYY-MM-DD]\`。`,
    )
  }

  if (!input.enabled || input.targets.length === 0) {
    lines.push('通知目标：未配置默认群（如需主动推送飞书消息，使用 `workmate send`）。')
    lines.push(`- ${FEISHU_PII_COMPLIANCE_NOTE}`)
    lines.push('</schedule>')
    return lines.join('\n')
  }

  for (const t of input.targets) {
    const botMeta = `bot_id="${t.botId}", app_id="${t.larkAppId}"${t.botOpenId ? `, bot_open_id="${t.botOpenId}"` : ''}`
    const threadMeta =
      input.deliveryMode === 'thread' && t.replyToMessageId
        ? `, reply_to="${t.replyToMessageId}"`
        : ''
    const targetDesc =
      t.chatType === 'p2p'
        ? t.userName
          ? `私聊「${t.userName}」`
          : '私聊'
        : `群聊「${t.chatName}」`
    lines.push(
      `- 投递目标：智能体「${t.botName}」(${botMeta}) -> ${targetDesc}(chat_id="${t.chatId}"${threadMeta})`,
    )
  }

  const outputRule =
    input.notifyOn === 'non_empty'
      ? `无需通知时仅输出 \`${SILENT_REPLY_SENTINEL}\`（或空文本）；`
      : input.notifyOn === 'error_only'
        ? `仅在存在异常时输出告警报告，正常时仅输出 \`${SILENT_REPLY_SENTINEL}\`（或空文本）；`
        : '每次执行均输出汇总结果；'

  lines.push(
    `- 输出规则：直接输出简体中文 Markdown 报告（${outputRule}勿用 \`workmate send\` 重复发送正文；附带本地图片/文件时再用 \`workmate send\`）。`,
    `- 提及规则：如需 @ 群成员，先运行 \`workmate members --bot <botId> --chat <chatId> --query <姓名>\` 按需获取本群真实 \`open_id\`，再输出 \`<at id="ou_xxx">姓名</at>\`；不在群内人员写姓名并标注「（不在本群）」，禁止编造或跨应用混用 \`open_id\`。`,
    `- ${FEISHU_PII_COMPLIANCE_NOTE}`,
  )
  lines.push('</schedule>')
  return lines.join('\n')
}

export interface ComposeTurnPromptOptions {
  /**
   * Optional leading native slash command (e.g. `'/swarm'`) placed at character 0
   * before `<system_reminder>` for runtimes whose slash command parser requires index 0.
   */
  readonly leadingSlashCommand?: string
}

export function composeTurnPrompt(
  reminders: readonly string[],
  userText: string,
  options?: ComposeTurnPromptOptions,
): string {
  const cleanUser = userText.trim()
  const systemBlock = composeSystemReminder(reminders)
  const slash = options?.leadingSlashCommand?.trim()
  if (slash) {
    const escapedSlash = slash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const alreadyPrefixed = new RegExp(`^${escapedSlash}(?:\\s|$)`, 'i').test(cleanUser)
    const head = alreadyPrefixed
      ? cleanUser
      : cleanUser
        ? `${slash} ${cleanUser}`
        : slash
    return systemBlock ? `${head}\n\n${systemBlock}` : head
  }
  const userBlock = `<user_message>\n${cleanUser || '[空消息]'}\n</user_message>`
  return systemBlock ? `${systemBlock}\n\n${userBlock}` : userBlock
}
