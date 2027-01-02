import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { pluginRecordOf, type SessionEvent } from '@deepseek-ai/dsh-session'
import { unescapeXmlAttr } from '@workmate/channel-lark'
import type { TelemetryUsageEventInput } from './observability-types.js'
import { isOriginPluginRecordType, type LarkOriginRecord } from './types.js'

export interface SessionStepAttribution {
  readonly botId: string
  readonly chatId: string
  readonly chatType: 'group' | 'p2p' | 'internal' | ''
  readonly trigger: string
  readonly agentPreset: string
  readonly model?: string
}

export interface NormalizedTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

export interface ExtractedTurnSender {
  readonly openId: string
  readonly unionId: string
  readonly senderId: string
  readonly senderName: string
  readonly senderType: 'user' | 'bot'
}

export function normalizeTokenUsage(usage?: TokenUsage): NormalizedTokenUsage {
  if (!usage) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
  }
  const inputTokens = Math.max(0, Math.round(usage.inputTokens || 0))
  const outputTokens = Math.max(0, Math.round(usage.outputTokens || 0))
  const cacheReadTokens = Math.max(0, Math.round(usage.cacheReadTokens || 0))
  const cacheWriteTokens = Math.max(0, Math.round(usage.cacheWriteTokens || 0))
  const reasoningTokens = Math.max(0, Math.round(usage.reasoningTokens || 0))
  const disjointSum = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  const reportedTotal =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? Math.round(usage.totalTokens)
      : 0
  const totalTokens = Math.max(disjointSum, reportedTotal)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  }
}

// A permission can have a qualifier, resource and action, e.g. 对应的文档编辑权限.
// Do not consume unrelated objects or conjunctions as in 缺少字段但权限校验通过.
const PERMISSION_TERM =
  /(?:该|此|对应|相应|相关|必要|所需|足够|(?:飞书)?应用自管理(?:\/字段)?|字段|消息|文件|附件|文档|目录|数据|访问|操作|查看|读取|写入|读写|编辑|管理|创建|删除|发送|接收|上传|下载)/
// Distinguish a standalone 权限检查 from the action in 没有权限检查目录.
const PERMISSION_DESCRIPTION =
  /(?:问题|异常|限制|要求|已通过|(?:检查|校验|验证|正常)(?:已?通过|成功|$|[\r\n，。！？；,.!?;]))/
const MISSING_PERMISSION = new RegExp(
  `(?:没有|缺少|无)(?:${PERMISSION_TERM.source}的?){0,3}权限(?!${PERMISSION_DESCRIPTION.source})`,
)

const TOKEN_METRIC = /token (?:counts?|usage|budget|limits?|length)/
const WORD_SEPARATORS = /[ \t:_-]+/g
const AUTH_CODE = /(?:401|403)/
// Bind HTTP status lines and status/code fields before normalizing field names or interpreting units.
const HTTP_PROTOCOL = /http(?:\/\d+(?:\.\d+)*)?/
const STATUS_FIELD = /(?:http|response)?(?:status(?:code)?|code)/
const EXPLICIT_AUTH_STATUS = new RegExp(
  String.raw`(?<![a-z0-9])(?:http|(?:${HTTP_PROTOCOL.source}|${STATUS_FIELD.source})(?:[ \t_-]+|[ \t]*[:=][ \t]*))` +
    String.raw`${AUTH_CODE.source}(?![a-z0-9])`,
)
// In "400 tokens 403", "tokens" is the preceding value's unit, not the next value's label.
const BARE_AUTH_STATUS = new RegExp(
  String.raw`\b(?:(${TOKEN_METRIC.source}|(?<!\d )tokens)(?: ?= ?| ))?${AUTH_CODE.source}\b( tokens\b)?`,
  'g',
)
const AUTH_FAILURE_SIGNALS = [
  /\b(?:forbidden|(?:un|not )(?:authori[sz]ed|authenticated))\b/,
  /\b(?:(?:access|permission) denied|no permission to|insufficient permissions?)\b/,
  /\b(?:failed to authenticate|requires authentication)\b/,
  /(?<!\bno )\b(?:oauth|auth(?:entication|ori[sz]ation)?)(?: \([^()\r\n]*\))? ?(?:(?:is|was|has|had)(?: been)? )?(?:failed|failure|error|denied)\b/,
  new RegExp(
    String.raw`\b(?:invalid|incorrect|expired|revoked|missing|bad) (?!${TOKEN_METRIC.source}\b)(?:credentials?|api ?key|token)\b`,
  ),
  /\b(?:token|credentials?|api ?key) (?:(?:is|are|was|were|has|have|had)(?: been)? )?(?:invalid|not valid|expired|revoked|missing)\b/,
  /(?:鉴权|认证|授权|权限(?:检查|校验|验证))(?:失败|错误|未通过|被拒绝)|未(?:授权|认证)/,
  /无权(?:访问|操作|查看|发送|编辑)|权限(?:范围)?不足|权限被拒绝/,
  MISSING_PERMISSION,
  /(?:令牌|凭证|凭据|密钥|\btoken) ?已?(?:过期|失效|无效|被撤销)/,
  /(?:无效|过期|缺少)的? ?(?:访问令牌|令牌|凭证|凭据|密钥|token\b)/,
]

const AUTH_SUBJECT = /(?:(?:oauth|auth(?:entication|ori[sz]ation)?)(?: \([^()\r\n]*\))?|token|credentials?|api ?key)/
const AUTH_REQUIREMENT = new RegExp(
  String.raw`\b(no (?:additional |separate )?)?${AUTH_SUBJECT.source}` +
    String.raw`(?: (?:or|and) ${AUTH_SUBJECT.source})?(?: (?:is|are|was|were))? ?required\b`,
  'g',
)

function hasAuthStatus(summary: string): boolean {
  if (!AUTH_CODE.test(summary)) return false
  if (EXPLICIT_AUTH_STATUS.test(summary)) return true
  // Bind numeric token fields only for the number check. Keep machine error names intact below.
  const fields = summary
    .replace(/(?<![a-z0-9])tokens(?:[_-][a-z0-9]+)*[ \t]*[:=][ \t]*(?=\d)/g, 'token count ')
    .replace(WORD_SEPARATORS, ' ')
  for (const [, metric, unit] of fields.matchAll(BARE_AUTH_STATUS)) {
    if (!metric && !unit) return true
  }
  return false
}

function hasAuthFailure(summary: string): boolean {
  if (hasAuthStatus(summary)) return true
  // Normalize machine codes and compound token names without joining separate lines.
  const words = summary
    .replace(WORD_SEPARATORS, ' ')
    .replace(/\b(?:(?:tenant|app|user) )?(?:access|refresh|oauth|auth|bearer|api) token\b/g, 'token')
  if (AUTH_FAILURE_SIGNALS.some((pattern) => pattern.test(words))) return true
  // "No ... required" negates only that requirement, not a later failure or requirement.
  for (const [, negated] of words.matchAll(AUTH_REQUIREMENT)) {
    if (!negated) return true
  }
  return false
}

export function inferErrorCodeFromSummary(summary: string): string {
  const s = summary.toLowerCase()
  // Match "stall" in "turn_stalled" and beside Chinese text, but not inside "installed".
  if (/timeout|timed?\s*out|超时|(?<![a-z0-9])stall(?:ed)?(?![a-z0-9])/.test(s)) return 'timeout'
  if (/429|rate[\s_-]?limit|9999140[03]|11232|限流|频控|quota/.test(s)) return 'rate_limited'
  if (hasAuthFailure(s)) return 'auth_error'
  if (/5\d\d|unavailable|overloaded|网关/.test(s)) return 'upstream_5xx'
  if (/econn|enotfound|network|socket|fetch failed|连接|网络/.test(s)) return 'network_error'
  if (/230006|撤回|recall/.test(s)) return 'message_recalled'
  if (/中断|abort|取消|停止/.test(s)) return 'turn_aborted'
  if (/投递失败|推送失败|发送失败|deliver(?:y)?[\s_-]?error|sendreply/.test(s)) return 'delivery_error'
  if (/分流|triage/.test(s)) return 'triage_fallback'
  return 'turn_error'
}

export function isToolResultErrorEventData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false
  const rec = data as {
    readonly isError?: unknown
    readonly error?: unknown
    readonly message?: { readonly isError?: unknown } | null
  }
  return Boolean(rec.isError || rec.message?.isError || rec.error)
}

export function formatClockLabel(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function readHeaderAgentPreset(header: unknown): string {
  const raw = (header as { agentPreset?: unknown } | undefined)?.agentPreset
  return typeof raw === 'string' ? raw.trim() : ''
}

export function extractMessageSource(data: unknown): {
  readonly provider: string
  readonly model: string
} {
  const src = (
    data as
      | {
          message?: {
            source?: { kind?: unknown; provider?: unknown; model?: unknown }
          }
        }
      | undefined
  )?.message?.source
  if (!src || typeof src !== 'object') return { provider: '', model: '' }
  return {
    provider: typeof src.provider === 'string' ? src.provider.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
  }
}

export function extractModelSelectionFromEvent(event: SessionEvent): {
  readonly provider?: string
  readonly model?: string
  readonly agentPreset?: string
} | null {
  const eventType = String(event.type)
  if (eventType === 'agent-preset/selected') {
    const raw = (event.data as { agentPreset?: unknown } | undefined)?.agentPreset
    const agentPreset = typeof raw === 'string' ? raw.trim() : ''
    return agentPreset ? { agentPreset } : null
  }
  if (eventType === 'model/selection') {
    const data = event.data as { provider?: unknown; model?: unknown } | undefined
    const provider = typeof data?.provider === 'string' ? data.provider.trim() : ''
    const model = typeof data?.model === 'string' ? data.model.trim() : ''
    return provider || model
      ? { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
      : null
  }
  if (eventType === 'request/header') {
    const cfg = (
      event.data as { header?: { config?: { provider?: unknown; model?: unknown } } } | undefined
    )?.header?.config
    const provider = typeof cfg?.provider === 'string' ? cfg.provider.trim() : ''
    const model = typeof cfg?.model === 'string' ? cfg.model.trim() : ''
    return provider || model
      ? { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
      : null
  }
  return null
}

/**
 * Extracts a `LarkOriginRecord` from either a DSH v4 `plugin/record` wrapper
 * (`pluginRecordOf(event)`) or a legacy direct plugin event shape.
 */
export function extractOriginFromSessionEvent(event: SessionEvent): LarkOriginRecord | null {
  const rec = pluginRecordOf(event as never) as
    | { type?: unknown; data?: unknown; payload?: unknown }
    | undefined
  if (rec && isOriginPluginRecordType(rec.type)) {
    const value = (rec.data ?? rec.payload) as LarkOriginRecord | undefined
    if (value && typeof value === 'object' && typeof value.botId === 'string' && value.botId) {
      return value
    }
  }
  if (isOriginPluginRecordType((event as { type?: unknown }).type)) {
    const data = (event as unknown as { data?: LarkOriginRecord }).data
    if (data && typeof data === 'object' && typeof data.botId === 'string' && data.botId) {
      return data
    }
  }
  return null
}

function extractUserMessageTextFromEvent(event: SessionEvent): string {
  if (event.type !== 'user/message') return ''
  const data = event.data as {
    content?: ReadonlyArray<{ type?: unknown; text?: unknown }>
    message?: { content?: ReadonlyArray<{ type?: unknown; text?: unknown }> }
  }
  const blocks = data?.content ?? data?.message?.content ?? []
  const parts: string[] = []
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text)
    }
  }
  return parts.join('\n')
}

function extractXmlAttrValue(attrBlock: string, attrName: string): string {
  const re = new RegExp(`\\b${attrName}="([^"]*)"`)
  const m = re.exec(attrBlock)
  return m?.[1] ? unescapeXmlAttr(m[1]).trim() : ''
}

export function extractSenderFromUserMessageEvent(
  event: SessionEvent,
): ExtractedTurnSender | null {
  const text = extractUserMessageTextFromEvent(event)
  if (!text) return null
  const ctxMatch = /<lark_context\s+([^>]+?)\s*\/?>/.exec(text)
  if (!ctxMatch?.[1]) return null
  const attrs = ctxMatch[1]
  const openId = extractXmlAttrValue(attrs, 'sender_open_id')
  const unionId = extractXmlAttrValue(attrs, 'sender_union_id')
  const senderName = extractXmlAttrValue(attrs, 'sender_name')
  const rawType = extractXmlAttrValue(attrs, 'sender_type')
  const senderId = unionId || openId
  if (!senderId && !senderName) return null
  return {
    openId,
    unionId,
    senderId,
    senderName,
    senderType: rawType === 'bot' || rawType === 'app' ? 'bot' : 'user',
  }
}

/**
 * Stateful single-pass replayer that projects a session's event sequence into
 * `TelemetryUsageEventInput` rows (`llm_step` + `tool_error`), shared between
 * persisted-log backfill and in-memory live catch-up (SSOT).
 */
export class SessionStepReplayCollector {
  private agentPreset: string
  private provider = ''
  private model: string
  private currentTurn?: number
  private currentSender: ExtractedTurnSender | null = null
  private readonly senderByTurn = new Map<number, ExtractedTurnSender | null>()
  readonly batch: TelemetryUsageEventInput[] = []
  maxSeenSeq: number

  constructor(
    private readonly opts: {
      readonly sessionId: string
      readonly attr: SessionStepAttribution
      readonly headerAgentPreset?: string
      readonly minExclusiveSeq: number
      readonly maxExclusiveSeq?: number
      readonly onObservedSender?: (sender: ExtractedTurnSender, timeMs?: number) => void
      readonly enrichSender?: (sender: ExtractedTurnSender | null) => ExtractedTurnSender | null
    },
  ) {
    this.agentPreset = opts.headerAgentPreset || opts.attr.agentPreset
    this.model = opts.attr.model ?? ''
    this.maxSeenSeq = opts.minExclusiveSeq
  }

  feed(ev: SessionEvent, fallbackSeq: number): boolean {
    const seq = Number(ev.seq ?? fallbackSeq)
    if (this.opts.maxExclusiveSeq !== undefined && seq >= this.opts.maxExclusiveSeq) {
      return false
    }

    if (ev.type === 'turn/start') {
      const t = Number((ev.data as { turn?: unknown } | undefined)?.turn)
      if (Number.isFinite(t)) this.currentTurn = t
    } else if (ev.type === 'user/message') {
      this.currentSender = extractSenderFromUserMessageEvent(ev)
      const rawTurn = (ev.data as { turn?: unknown } | undefined)?.turn
      const turn =
        typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : this.currentTurn
      if (turn !== undefined) {
        this.senderByTurn.set(turn, this.currentSender)
      }
      if (this.currentSender?.openId) {
        this.opts.onObservedSender?.(this.currentSender, ev.time)
      }
    }

    const metaUpdate = extractModelSelectionFromEvent(ev)
    if (metaUpdate) {
      if (metaUpdate.agentPreset) this.agentPreset = metaUpdate.agentPreset
      if (metaUpdate.provider) this.provider = metaUpdate.provider
      if (metaUpdate.model) this.model = metaUpdate.model
    }
    if (ev.type === 'assistant/message') {
      const msgSource = extractMessageSource(ev.data)
      if (msgSource.provider) this.provider = msgSource.provider
      if (msgSource.model) this.model = msgSource.model
    }

    if (seq <= this.opts.minExclusiveSeq) return true
    if (seq > this.maxSeenSeq) this.maxSeenSeq = seq

    const resolveSender = (turn?: number): ExtractedTurnSender | null => {
      const raw =
        turn !== undefined && this.senderByTurn.has(turn)
          ? (this.senderByTurn.get(turn) ?? null)
          : this.currentSender
      return this.opts.enrichSender ? this.opts.enrichSender(raw) : raw
    }

    if (ev.type === 'assistant/message') {
      const data = ev.data as {
        turn?: number
        usage?: TokenUsage
        message?: {
          content?: readonly { type?: string }[]
          source?: { provider?: unknown; model?: unknown }
        }
      }
      const toolCalls = (data.message?.content ?? []).filter((b) => b?.type === 'tool-call').length
      const tokens = normalizeTokenUsage(data.usage)
      if (tokens.totalTokens === 0 && toolCalls === 0) return true
      const msgSource = extractMessageSource(data)
      const stepSender = resolveSender(data.turn)
      const ts = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : Date.now()
      this.batch.push({
        id: `step:${this.opts.sessionId}:${seq}`,
        timestampMs: ts,
        recordKind: 'llm_step',
        botId: this.opts.attr.botId,
        chatId: this.opts.attr.chatId,
        chatType: this.opts.attr.chatType,
        sessionId: this.opts.sessionId,
        ...(stepSender?.senderId ? { senderId: stepSender.senderId } : {}),
        ...(stepSender?.senderName ? { senderName: stepSender.senderName } : {}),
        ...(stepSender ? { senderType: stepSender.senderType } : {}),
        trigger: this.opts.attr.trigger,
        agentPreset: this.agentPreset,
        provider: msgSource.provider || this.provider,
        model: msgSource.model || this.model,
        outcome: 'completed',
        ...tokens,
        toolCalls,
      })
    } else if (ev.type === 'tool/result') {
      const data = ev.data as { turn?: number }
      if (!isToolResultErrorEventData(data)) return true
      const stepSender = resolveSender(data.turn)
      const ts = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : Date.now()
      this.batch.push({
        id: `toolerr:${this.opts.sessionId}:${seq}`,
        timestampMs: ts,
        recordKind: 'llm_step',
        botId: this.opts.attr.botId,
        chatId: this.opts.attr.chatId,
        chatType: this.opts.attr.chatType,
        sessionId: this.opts.sessionId,
        ...(stepSender?.senderId ? { senderId: stepSender.senderId } : {}),
        ...(stepSender?.senderName ? { senderName: stepSender.senderName } : {}),
        ...(stepSender ? { senderType: stepSender.senderType } : {}),
        trigger: this.opts.attr.trigger,
        agentPreset: this.agentPreset,
        provider: this.provider,
        model: this.model,
        outcome: 'completed',
        errorCode: 'tool_error',
        toolErrors: 1,
      })
    }
    return true
  }
}
