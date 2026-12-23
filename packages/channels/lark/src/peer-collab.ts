import { isReadableMemberName } from './lark-directory.js'
import type { InboundLarkMessage, LarkHistoryMessage } from './types.js'
import type {
  CollabPeerRosterEntry,
  CollabPeerRosterSnapshot,
  GroupCollabConfig,
  PeerArtifactKind,
  PeerArtifactRef,
} from './peer-collab-types.js'

const ARTIFACT_LABELS: Readonly<Record<PeerArtifactKind, string>> = {
  doc: '文档',
  pr: 'PR',
  branch: '分支',
  file: '附件',
  url: '链接',
  issue: '工单',
  context_file: '本地上下文',
}

export function formatPeerArtifactLine(ref: PeerArtifactRef): string | undefined {
  const value = ref.value.trim()
  if (!value) return undefined
  const label = ref.label?.trim() || ARTIFACT_LABELS[ref.kind] || ref.kind
  return `• ${label}：${value}`
}

const POLITE_CLOSING_TOKEN =
  '(?:收到|好的|好哒|好呀|明白|了解了?|知道了?|同意|赞同|认可|没问题|可以|辛苦了?|多谢|谢谢|感谢(?:同步)?|\\+1|ok|okay|ack|lgtm|done|thanks|thx|got it|sounds good|looks good)'
const PURE_POLITE_CLOSING_RE = new RegExp(
  `^${POLITE_CLOSING_TOKEN}(?:[\\s,，、!！。.~～👍👌🎉🙏✅]+${POLITE_CLOSING_TOKEN})*[\\s!！。.~～👍👌🎉🙏✅]*$`,
  'i',
)

const URL_OR_REF_RE = /https?:\/\/|\b(?:pr|mr|branch|commit|issue)\b|#[0-9]+/i
const QUESTION_MARK_RE = /[?？]/

/**
 * Deterministic zero-LLM filter for pure polite acknowledgments / closings from
 * peer bots (e.g. "收到", "同意", "辛苦了", "LGTM") so peer-collab loops never
 * spin even when Smart Triage is disabled.
 */
export function isPurePoliteClosingText(
  rawText: string,
  options: { readonly hasImages?: boolean } = {},
): boolean {
  if (options.hasImages) return false
  const cleaned = rawText
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ')
    .replace(/@_user_\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return true
  if (cleaned.length > 32) return false
  if (QUESTION_MARK_RE.test(cleaned) || URL_OR_REF_RE.test(cleaned)) return false
  return PURE_POLITE_CLOSING_RE.test(cleaned)
}

/**
 * Counts prior collapsed bot speaker turns in a thread since the most recent
 * human (`senderType === 'user'`) message.
 *
 * Consecutive messages from the same bot (e.g. CoT bubble + reply card + file
 * attachment + plain-text `@peer` handoff) collapse into a single speaker turn,
 * so a multi-message turn never consumes multiple hops prematurely.
 *
 * Returns `0` for the first bot-to-bot handoff after a human turn, `1` for the
 * second, and so on — matching `evaluateBotDirectMention`'s `hopCount < maxHops`.
 */
export function countPriorPeerCollabHops(
  messages: readonly Pick<
    LarkHistoryMessage,
    'messageId' | 'senderType' | 'senderOpenId' | 'msgType'
  >[],
  options: {
    readonly currentMessageId: string
    readonly currentSenderOpenId?: string
    readonly allowedPeerOpenIds: ReadonlySet<string>
    readonly selfBotOpenId?: string
    /**
     * Maps participant ID aliases (e.g. app-scoped `open_id` `ou_*` and
     * Feishu `im.message.list` bot `app_id` `cli_*`) to a single canonical
     * participant key so history runs collapse accurately without off-by-one.
     */
    readonly participantCanonicalKeyById?: ReadonlyMap<string, string>
  },
): number {
  const participantIds = new Set<string>(options.allowedPeerOpenIds)
  if (options.selfBotOpenId?.trim()) participantIds.add(options.selfBotOpenId.trim())
  if (options.currentSenderOpenId?.trim()) participantIds.add(options.currentSenderOpenId.trim())

  const resolveCanonical = (rawId: string | undefined): string | undefined => {
    const clean = rawId?.trim()
    if (!clean) return undefined
    const mapped = options.participantCanonicalKeyById?.get(clean)
    if (mapped) return mapped
    return participantIds.has(clean) ? clean : undefined
  }

  let lastHumanIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.senderType === 'user') {
      lastHumanIdx = i
      break
    }
  }

  const tail = messages.slice(lastHumanIdx + 1)
  const speakerRuns: string[] = []
  let sawCurrent = false

  for (const item of tail) {
    if (item.messageId === options.currentMessageId) {
      sawCurrent = true
    }
    if (item.senderType !== 'bot') continue
    if (item.msgType === 'file' || item.msgType === 'image' || item.msgType === 'sticker') {
      continue
    }
    const canonical = resolveCanonical(item.senderOpenId)
    if (!canonical) continue
    if (speakerRuns[speakerRuns.length - 1] !== canonical) {
      speakerRuns.push(canonical)
    }
  }

  if (!sawCurrent && options.currentSenderOpenId?.trim()) {
    const curCanonical =
      resolveCanonical(options.currentSenderOpenId) ?? options.currentSenderOpenId.trim()
    if (speakerRuns[speakerRuns.length - 1] !== curCanonical) {
      speakerRuns.push(curCanonical)
    }
  }

  return Math.max(0, speakerRuns.length - 1)
}

/**
 * Resolves the most recent human participant in a thread from the current bot's
 * own Feishu app perspective (safe against cross-app `open_id` isolation).
 */
export function findLastHumanSenderInHistory(
  messages: readonly Pick<LarkHistoryMessage, 'senderType' | 'senderOpenId' | 'senderName'>[],
): { readonly openId: string; readonly name?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i]
    if (!item || item.senderType !== 'user') continue
    const openId = item.senderOpenId?.trim()
    if (!openId) continue
    const name = item.senderName?.trim()
    return { openId, ...(name && name !== openId ? { name } : {}) }
  }
  return undefined
}

/**
 * Formats a clean native Feishu `text` handoff message (`<at user_id="...">`)
 * guaranteed to populate `event.message.mentions` for cross-host peer bots.
 */
export function formatFeishuHandoffMessageText(input: {
  readonly targetOpenId: string
  readonly targetName?: string
  readonly summary: string
  readonly artifacts?: readonly PeerArtifactRef[]
}): string {
  const cleanTargetId = input.targetOpenId.trim()
  const cleanTargetName = input.targetName?.trim() || ''
  const atTag = `<at user_id="${cleanTargetId}">${cleanTargetName}</at>`
  const summary = input.summary.trim()
  const lines: string[] = [summary ? `${atTag} ${summary}` : atTag]

  for (const ref of input.artifacts ?? []) {
    // Host-local context file references are same-host only and must never leak into public Feishu messages.
    if (ref.kind === 'context_file') continue
    const line = formatPeerArtifactLine(ref)
    if (line) lines.push(line)
  }

  return lines.join('\n')
}

export type BareCollabCancelCommand =
  | { readonly mode: 'all' }
  | { readonly mode: 'target'; readonly target: string }

/**
 * Parses a bare `/cancel` or `/stop` command sent by a human inside a group
 * thread (no `@mention`):
 * - `/cancel` or `/stop` (no args) -> `{ mode: 'all' }` (emergency all-stop broadcast)
 * - `/cancel <target>` or `/stop <target>` -> `{ mode: 'target', target }` (single-agent stop)
 */
export function parseBareCollabCancelCommand(
  msg: Pick<InboundLarkMessage, 'chatType' | 'senderType' | 'mentions' | 'text' | 'rootId' | 'threadId'>,
): BareCollabCancelCommand | undefined {
  if (msg.chatType !== 'group' || msg.senderType !== 'user') return undefined
  if (!msg.rootId && !msg.threadId) return undefined
  if (msg.mentions.length > 0) return undefined
  const trimmed = msg.text.trim()
  const match = /^\/(?:cancel|stop)(?:\s+(.+))?$/i.exec(trimmed)
  if (!match) return undefined
  const target = match[1]?.trim() || ''
  if (!target) return { mode: 'all' }
  return { mode: 'target', target }
}

/**
 * True when a human sends a bare `/cancel` or `/stop` inside a group thread
 * (no `@mention`, no target argument), used as an emergency all-stop broadcast
 * for collaboration threads.
 */
export function isBareCollabCancelMessage(
  msg: Pick<InboundLarkMessage, 'chatType' | 'senderType' | 'mentions' | 'text' | 'rootId' | 'threadId'>,
): boolean {
  return parseBareCollabCancelCommand(msg)?.mode === 'all'
}

export function isPeerAskIdTarget(target: string): boolean {
  return /^ask_[a-z0-9-]+$/i.test(target.trim())
}

/**
 * Checks whether a single-agent stop target string matches the given bot
 * identity (bot id, display name, or bot OpenID, case-insensitive for id/name).
 */
export function matchesSingleAgentStopTarget(
  target: string,
  self: { readonly botId: string; readonly botName: string; readonly botOpenId?: string },
): boolean {
  const q = target.trim().replace(/^@/, '')
  if (!q) return false
  if (self.botOpenId && q === self.botOpenId.trim()) return true
  const qLower = q.toLowerCase()
  return qLower === self.botId.trim().toLowerCase() || qLower === self.botName.trim().toLowerCase()
}

export type MentionedStopResolution =
  | { readonly role: 'self' }
  | { readonly role: 'delegate'; readonly target: string }
  | { readonly role: 'ignore_target_duplicate' }

/**
 * Resolves multi-mention `/stop` or `/cancel` messages such as `@Lead /stop @Worker`
 * or `@Alpha @Beta /stop`:
 * - When leading mention(s) precede `/stop` with no target argument (e.g. `@Worker /stop`
 *   or `@Alpha @Beta /stop`), each leading mentioned bot stops itself (`self`).
 * - When a leading `@Lead /stop @Worker` mentions another target after the slash
 *   command, `@Lead` delegates targeted stop to `@Worker` while `@Worker` (and any
 *   extra leading bot mentions) ignore the duplicate delivery to avoid double replies.
 */
export function resolveMentionedStopCommand(input: {
  readonly msg: Pick<InboundLarkMessage, 'text' | 'mentions' | 'botOpenId'>
  readonly commandArgs: string
  readonly selfBotOpenId?: string
  readonly collabPeerOpenIds?: ReadonlySet<string>
}): MentionedStopResolution {
  const selfOpenId = (input.selfBotOpenId || input.msg.botOpenId || '').trim()
  const rawArgs = input.commandArgs.trim()
  const slashIdx = input.msg.text.search(/\/(?:cancel|stop)\b/i)

  const leadingMentions =
    slashIdx > 0
      ? input.msg.mentions
          .map((m) => ({ mention: m, idx: input.msg.text.indexOf(m.key) }))
          .filter((entry) => entry.idx >= 0 && entry.idx < slashIdx)
          .sort((a, b) => a.idx - b.idx)
      : []

  const selfMention = selfOpenId
    ? input.msg.mentions.find((m) => m.openId === selfOpenId)
    : undefined
  const selfIdx = selfMention ? input.msg.text.indexOf(selfMention.key) : -1
  const selfIsTrailingOnly =
    Boolean(selfOpenId) &&
    slashIdx > 0 &&
    selfIdx > slashIdx &&
    leadingMentions.some((entry) => entry.mention.openId !== selfOpenId)

  if (selfIsTrailingOnly) {
    return { role: 'ignore_target_duplicate' }
  }

  if (!rawArgs) {
    return { role: 'self' }
  }

  // If rawArgs is a Feishu mention key like `@_user_2`, resolve it to the mentioned peer's openId or name.
  const matchedMention = input.msg.mentions.find(
    (m) => m.key === rawArgs || rawArgs.includes(m.key),
  )
  if (matchedMention && selfOpenId && matchedMention.openId === selfOpenId) {
    return { role: 'self' }
  }

  const delegatingLeadingMentions = input.collabPeerOpenIds
    ? leadingMentions.filter(
        (entry) =>
          Boolean(entry.mention.openId) &&
          (entry.mention.openId === selfOpenId || input.collabPeerOpenIds!.has(entry.mention.openId!)),
      )
    : leadingMentions

  if (
    selfOpenId &&
    delegatingLeadingMentions.length > 1 &&
    delegatingLeadingMentions[0]!.mention.openId &&
    delegatingLeadingMentions[0]!.mention.openId !== selfOpenId
  ) {
    return { role: 'ignore_target_duplicate' }
  }

  if (matchedMention) {
    const target = matchedMention.openId?.trim() || matchedMention.name?.trim() || rawArgs
    return { role: 'delegate', target }
  }

  return { role: 'delegate', target: rawArgs }
}

export interface MultiMentionCoordinatorElection {
  readonly mentionedPeers: readonly { readonly openId: string; readonly name: string }[]
  readonly coordinatorOpenId: string
  readonly coordinatorName: string
  readonly isSelfCoordinator: boolean
}

/**
 * Deterministic multi-`@` coordinator election for a human group message in a
 * collab-enabled group:
 * 1. Collects all mentioned bot OpenIDs belonging to `{self} ∪ collab.peers`
 *    in their original mention order.
 * 2. Returns `undefined` when fewer than 2 collab bots were mentioned.
 * 3. Elects `collab.coordinatorOpenId` if it was mentioned; otherwise elects
 *    the first mentioned collab bot.
 */
export function resolveMultiMentionCoordinator(input: {
  readonly msg: Pick<InboundLarkMessage, 'chatType' | 'senderType' | 'mentions' | 'botOpenId'>
  readonly collab?: GroupCollabConfig
  readonly selfBotOpenId?: string
  readonly selfBotName?: string
}): MultiMentionCoordinatorElection | undefined {
  const { msg, collab } = input
  if (msg.chatType !== 'group' || msg.senderType !== 'user' || !collab?.enabled) {
    return undefined
  }
  const selfOpenId = (input.selfBotOpenId || msg.botOpenId || '').trim()
  if (!selfOpenId) return undefined

  const peerNameByOpenId = new Map<string, string>()
  peerNameByOpenId.set(selfOpenId, input.selfBotName?.trim() || selfOpenId)
  for (const peer of collab.peers) {
    const id = peer.openId.trim()
    if (!id) continue
    peerNameByOpenId.set(id, peer.name.trim() || id)
  }

  const seen = new Set<string>()
  const mentionedPeers: Array<{ readonly openId: string; readonly name: string }> = []
  for (const mention of msg.mentions) {
    const id = mention.openId?.trim()
    if (!id || seen.has(id) || !peerNameByOpenId.has(id)) continue
    seen.add(id)
    mentionedPeers.push({
      openId: id,
      name: mention.name?.trim() || peerNameByOpenId.get(id) || id,
    })
  }
  if (mentionedPeers.length < 2 || !seen.has(selfOpenId)) {
    return undefined
  }

  const configuredCoord = collab.coordinatorOpenId?.trim() || ''
  const coordEntry =
    (configuredCoord ? mentionedPeers.find((p) => p.openId === configuredCoord) : undefined) ??
    mentionedPeers[0]!

  return {
    mentionedPeers,
    coordinatorOpenId: coordEntry.openId,
    coordinatorName: coordEntry.name,
    isSelfCoordinator: coordEntry.openId === selfOpenId,
  }
}

export function composeMultiMentionCoordinatorReminder(
  coMentionedPeers: readonly { readonly openId: string; readonly name: string }[],
  finalRound = false,
): string {
  if (coMentionedPeers.length === 0) return ''
  const names = coMentionedPeers.map((p) => p.name || p.openId).join('、')
  return [
    '<peer_collab_coordinator>',
    `本消息同时提及了协作伙伴（${names}）。你已作为本轮主控伙伴优先发言，其他同机伙伴已退让等待，不会重复抢答。`,
    finalRound
      ? '请一并回应用户的问题，汇总各伙伴已完成和剩余的工作。'
      : '请先给出你的分析、框架或结论；需要其他伙伴补充、评审或接力执行时，在结束本轮前调用 `workmate peer handoff --to <伙伴> --summary "<摘要>"`（切勿在正文手写多个 @ 触发并发）。',
    '</peer_collab_coordinator>',
  ].join('\n')
}

export function composePeerAskPrompt(input: {
  readonly fromBotName: string
  readonly fromRoleSummary?: string
  readonly chatName?: string
  readonly question: string
  readonly context?: string
  readonly artifacts?: readonly PeerArtifactRef[]
  readonly timeoutSec?: number
  readonly maxToolCalls?: number
}): string {
  const timeoutSec =
    input.timeoutSec !== undefined && Number.isFinite(input.timeoutSec) && input.timeoutSec > 0
      ? Math.round(input.timeoutSec)
      : undefined
  const maxToolCalls =
    input.maxToolCalls !== undefined && Number.isFinite(input.maxToolCalls) && input.maxToolCalls > 0
      ? Math.round(input.maxToolCalls)
      : undefined
  const modeAttr = ' mode="fast-consult"'
  const timeoutAttr = timeoutSec ? ` timeout_sec="${timeoutSec}"` : ''
  const toolCapAttr = maxToolCalls ? ` max_tool_calls="${maxToolCalls}"` : ''
  const toolBudgetHint = maxToolCalls ? `，工具调用上限 ${maxToolCalls} 步` : ''
  const budgetLine = timeoutSec
    ? `本次为受控只读快问（同步等待超时预算 ${timeoutSec} 秒${toolBudgetHint}）：仅做事实查核、只读检索与单点口径确认，严禁修改业务代码或展开长耗时重构；若问题涉及多步线上独立验收、修改代码或明显无法在预算内完成，请立即简短回复范围评估并建议发起伙伴改用 \`workmate peer handoff\` 异步交棒，切勿长跑至超时被强杀。`
    : `本次为受控只读快问（轻量同步查询${toolBudgetHint}）：仅做事实查核与只读检索，严禁修改业务代码或展开长耗时重构；若涉及多步独立验收、修改代码或长耗时排查，请立即简短说明并建议发起伙伴改用 \`workmate peer handoff\` 异步交棒，切勿长跑至超时。`
  const lines = [
    `<peer_ask from="${input.fromBotName.replace(/"/g, '&quot;')}"${input.chatName ? ` chat="${input.chatName.replace(/"/g, '&quot;')}"` : ''}${modeAttr}${timeoutAttr}${toolCapAttr}>`,
    `同机协作伙伴「${input.fromBotName}」${input.fromRoleSummary ? `（${input.fromRoleSummary}）` : ''}在后台向你发起同步静默咨询。`,
    '请直接给出准确、精炼的结论或所需数据（你的最终回复会直接返回给发起伙伴，不会公开发到群聊，切勿主动调用 `workmate send` 刷屏群聊）。',
    budgetLine,
    '若执行过程中涉及高危操作需人类确认，可直接调用 `workmate approval request` 或 `workmate ask`，审批卡会自动回到原业务群话题由人类发起人确认。',
    '</peer_ask>',
    '',
    `问题：${input.question.trim()}`,
  ]
  if (input.context?.trim()) {
    lines.push('', `补充上下文：\n${input.context.trim()}`)
  }
  if (input.artifacts && input.artifacts.length > 0) {
    const artifactLines = input.artifacts
      .map((ref) => formatPeerArtifactLine(ref))
      .filter((line): line is string => Boolean(line))
    if (artifactLines.length > 0) {
      lines.push('', '参考产物：', ...artifactLines)
    }
  }
  return lines.join('\n')
}

function escapeCollabXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatPeerCapabilities(peer: CollabPeerRosterEntry): string {
  const modeLabel = peer.mode === 'local' ? '同机在线' : '跨机飞书'
  const actions: string[] = []
  if (peer.allowHandoff) actions.push('handoff')
  if (peer.mode === 'local' && peer.allowAsk) actions.push('ask')
  if (actions.length === 0) return modeLabel
  return `${modeLabel}，支持 ${actions.join(' / ')}`
}

function truncateRoleBrief(raw: string | undefined, maxChars = 28): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean
}

type CollabPromptInput = CollabPeerRosterSnapshot & { readonly finalRound?: boolean }

function teamHumanActionNote(input: CollabPromptInput): string {
  if (!input.teamManaged) return ''
  const sender = '与本条消息发送者同名、同头像的机器人'
  const self = isReadableMemberName(input.selfFeishuName)
    ? `当前回复伙伴「${input.selfFeishuName}」`
    : sender
  const select = '在原话题输入 @，从列表选中'
  const rules = [
    '小队暂停：仅确需人介入时，公开回复或交互卡第一句就说清请谁到哪里对什么做什么，或给出可复制的回复；再说明原因、完成标准和谁接着做什么。身份不明只称发起人或相应负责人，别把上游机器人当人。',
    '同批问题一次问清。决策优先用提问卡，列选项、影响、推荐及理由；操作给入口和步骤，只要最少回执或资料，不在群里索要密钥。',
    '已送达且有效的原卡（含普通提问等待超时）只引导在原卡选择或填写并提交，说清哪张卡和内容，不重问、不另要点名或文字。未送达或失效只给可行路径；审批超时未授权，不代批、不默认授权，不编造链接或承诺自动恢复。',
    `无有效原卡且确需文字回复（含补资料、选择或回执），首句请对方${select}${self}，在同一条消息中发所需内容。仅发文字可能收不到；飞书选人只用这里指定的名称或发送者特征，不猜内部别名、不输出 ID、不代为点名机器人。`,
    '内部可解决、等待 CI、已完成、纯致谢或用户叫停时，不要人确认、传话或续接。',
  ]
  if (input.finalRound) {
    const canSelectCoordinator = isReadableMemberName(input.coordinatorFeishuName)
    const target = canSelectCoordinator
      ? `主控「${input.coordinatorFeishuName}」`
      : input.coordinatorName ? sender : self
    if (input.selfRole === 'member' && !canSelectCoordinator) {
      rules.push('本轮不指引用户找主控，不沿用历史分工。需要续接时由你本人接收和跟进，后续安排用「我」说明，不要提主控或让其他人转达。')
    }
    rules.push(
      `仅当只差继续接力，首句请发起人${select}${target}，并给出同条发送、以「继续」开头且写明剩余任务的可复制原话；再说明已达上限和下一步。继续不等于授权其他操作。`,
    )
  }
  return rules.join('')
}

/**
 * Composes a first-turn `<collab_peers>` reminder block listing all configured
 * peer bots in a collaboration-enabled group so the agent knows its teammates,
 * responsibilities, and routing modes even on single-mention or listener turns.
 */
export function composeCollabPeersReminder(input: CollabPromptInput): string {
  if (input.peers.length === 0) return ''
  const roleHeader =
    input.selfRole === 'coordinator'
      ? `你是本群统筹主控；单话题最多自动接力 ${input.maxHops} 轮`
      : input.coordinatorName?.trim()
        ? `主控：${input.coordinatorName.trim()}；单话题最多自动接力 ${input.maxHops} 轮`
        : `单话题最多自动接力 ${input.maxHops} 轮`

  const attrs = [
    `role="${input.selfRole}"`,
    `max_hops="${input.maxHops}"`,
    ...(input.coordinatorName?.trim()
      ? [`coordinator="${escapeCollabXmlAttr(input.coordinatorName.trim())}"`]
      : []),
  ]
  const lines = [
    `<collab_peers ${attrs.join(' ')}>`,
    `本群已开启多智能体协作（${roleHeader}）：`,
  ]
  for (const peer of input.peers) {
    const roleTag = peer.isCoordinator ? '，主控' : ''
    const summary = (peer.roleSummary ?? '').replace(/\s+/g, ' ').trim()
    lines.push(
      `- ${peer.name}（${formatPeerCapabilities(peer)}${roleTag}）${summary ? `：${summary}` : ''}`,
    )
  }

  const hasHandoff = input.peers.some((p) => p.allowHandoff)
  const hasLocalAsk = input.peers.some((p) => p.mode === 'local' && p.allowAsk)
  const hasLocalHandoff = input.peers.some((p) => p.mode === 'local' && p.allowHandoff)

  if (!input.finalRound && (hasHandoff || hasLocalAsk)) {
    const actions: string[] = []
    if (hasHandoff) {
      actions.push(
        `在回复前调用 \`workmate peer handoff --to "<伙伴>" --summary "<摘要>"\`${hasLocalHandoff ? '（同机可附 `--context-file <路径>` 传本地调研文件）' : ''} 异步公开交棒`,
      )
    }
    if (hasLocalAsk) {
      actions.push(
        '调用 `workmate peer ask --to "<同机伙伴>" --question "<问题>"` 后台静默快问（仅适用于 1–2 分钟内的单点口径确认/轻量只读查核，默认超时 120s，显式 `--timeout` 上限 600s）',
      )
    }
    const routingHint =
      hasHandoff && hasLocalAsk
        ? '凡预计超过 2 分钟、涉及多步线上复核/独立验收、改代码或长耗时排查的任务，必须直接使用 `workmate peer handoff` 异步交棒，严禁先用 `peer ask` 同步久等超时再补交棒；'
        : ''
    lines.push(
      `协作指引：涉及伙伴职责范围的执行、审查或复核时，按需${actions.join('，或')}；${routingHint}禁止在正文手写多个 @ 触发并发。`,
    )
  }

  const actionNote = teamHumanActionNote(input)
  if (actionNote) lines.push(actionNote)
  lines.push('</collab_peers>')
  return lines.join('\n')
}

/**
 * Composes a compact single-line collaboration anchor injected into `<lark_context>`
 * on subsequent turns of a long session so the agent retains teammate awareness
 * without repeating the full `<collab_peers>` block.
 */
export function composeCollabPeersFollowupNote(input: CollabPromptInput): string {
  const humanAction = teamHumanActionNote(input)
  if (input.finalRound) return humanAction
  const actionable = input.peers.filter((p) => p.allowHandoff || (p.mode === 'local' && p.allowAsk))
  if (actionable.length === 0) return humanAction
  const roster = actionable
    .map((p) => {
      const brief = truncateRoleBrief(p.roleSummary)
      return brief ? `${p.name}（${brief}）` : p.name
    })
    .join('、')
  const cmds: string[] = []
  if (actionable.some((p) => p.allowHandoff)) cmds.push('handoff')
  if (actionable.some((p) => p.mode === 'local' && p.allowAsk)) cmds.push('ask')
  const actionNote =
    cmds.includes('handoff') && cmds.includes('ask')
      ? '用 `workmate peer handoff / ask`（多步复核/改代码用 `handoff`，勿手写多 @）'
      : `用 \`workmate peer ${cmds.join(' / ')}\` 协同（勿手写多 @）`
  return `协作伙伴：${roster}；${actionNote}。${humanAction}`
}
