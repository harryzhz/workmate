import { stripCapabilityLinks } from '@workmate/channel-lark'
import type { Context } from '@deepseek-ai/cordis'
import { publicReplyBlocks, trimReplyEdges } from '@workmate/live'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'

const DEFAULT_MAX_EVENTS = 1500
const MIN_MAX_EVENTS = 100
const MAX_MAX_EVENTS = 3000
const MAX_SCAN_EVENTS = 50_000
const READ_PAGE_SIZE = 200
const MAX_USER_TEXT_CHARS = 24_000
const MAX_ASSISTANT_TEXT_CHARS = 24_000
const MAX_REASONING_CHARS = 8_000
const MAX_TOOL_ARGS_CHARS = 4_000
const MAX_TOOL_RESULT_CHARS = 6_000
const MAX_TOTAL_PREVIEW_CHARS = 512_000
const COMPACT_TOOL_RESULT_CHARS = 240
const COMPACT_TOOL_ARGS_CHARS = 240
const COMPACT_REASONING_CHARS = 240

export interface SessionPreviewToolCall {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly result?: string
  readonly isError?: boolean
  readonly errorMessage?: string
}

export interface SessionPreviewUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly reasoningTokens?: number
}

export interface SessionPreviewItem {
  readonly id: string
  readonly kind: 'user' | 'assistant' | 'tool' | 'status'
  readonly timeMs: number
  readonly turn?: number
  readonly step?: number
  readonly synthetic?: boolean
  readonly text?: string
  readonly reasoning?: string
  readonly model?: string
  readonly usage?: SessionPreviewUsage
  readonly interrupted?: boolean
  readonly tool?: SessionPreviewToolCall
  readonly statusTone?: 'info' | 'warning' | 'error'
  readonly statusLabel?: string
}

export interface SessionPreviewStats {
  readonly turns: number
  readonly toolCalls: number
  readonly toolErrors: number
  readonly totalTokens: number
  readonly durationMs?: number
}

export interface SessionPreviewPayload {
  readonly sessionId: string
  readonly found: boolean
  readonly live: boolean
  readonly title?: string
  readonly createdAtMs?: number
  readonly cwd?: string
  readonly agentPreset?: string
  readonly model?: string
  readonly totalEvents: number
  readonly truncated: boolean
  readonly stats: SessionPreviewStats
  readonly items: readonly SessionPreviewItem[]
}

export interface SessionPreviewMeta {
  readonly sessionId: string
  readonly live: boolean
  readonly createdAtMs?: number
  readonly cwd?: string
  readonly agentPreset?: string
  readonly truncated?: boolean
  readonly maxEvents?: number
}

interface RawContentBlock {
  readonly type?: string
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly arguments?: string
  readonly attachment?: { readonly name?: string }
}

interface ProjectionAccumulator {
  readonly items: SessionPreviewItem[]
  readonly itemTurnGroups: number[]
  readonly toolIndexByCallId: Map<string, number>
  title?: string
  agentPreset?: string
  model?: string
  turns: number
  toolCalls: number
  toolErrors: number
  totalTokens: number
  currentTurnGroup: number
  turnGroupHasNonUserItem: boolean
  scannedEvents: number
  firstTimeMs?: number
  lastTimeMs?: number
}

function emptyPreview(sessionId: string): SessionPreviewPayload {
  return {
    sessionId,
    found: false,
    live: false,
    totalEvents: 0,
    truncated: false,
    stats: { turns: 0, toolCalls: 0, toolErrors: 0, totalTokens: 0 },
    items: [],
  }
}

function truncateText(raw: string, maxChars: number): string {
  const text = stripCapabilityLinks(raw)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars).trimEnd()}\n…（已截断，原文共 ${text.length} 字符）`
}

function compactEarlyText(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars).trimEnd()}\n…（${label}，原文共 ${text.length} 字符）`
}

function extractBlocksText(blocks: readonly RawContentBlock[] | undefined): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return ''
  const parts: string[] = []
  for (const b of blocks) {
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
      parts.push(b.text)
    } else if (b.type === 'image') {
      parts.push('[图片附件]')
    } else if (b.type === 'file') {
      const name = b.attachment?.name?.trim()
      parts.push(name ? `[文件: ${name}]` : '[文件附件]')
    }
  }
  return parts.join('\n').trim()
}

function computeUsageTokens(usage: SessionPreviewUsage | undefined): number {
  if (!usage) return 0
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
    return usage.totalTokens
  }
  const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
  const cacheRead = Number.isFinite(usage.cacheReadTokens ?? 0) ? (usage.cacheReadTokens ?? 0) : 0
  return Math.max(0, input + output + cacheRead)
}

function normalizeUsage(raw: unknown): SessionPreviewUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const inputTokens = typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens) ? u.inputTokens : 0
  const outputTokens = typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens) ? u.outputTokens : 0
  const totalTokens = typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) ? u.totalTokens : undefined
  const cacheReadTokens =
    typeof u.cacheReadTokens === 'number' && Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : undefined
  const reasoningTokens =
    typeof u.reasoningTokens === 'number' && Number.isFinite(u.reasoningTokens) ? u.reasoningTokens : undefined
  if (inputTokens === 0 && outputTokens === 0 && !totalTokens && !cacheReadTokens && !reasoningTokens) {
    return undefined
  }
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

function extractTurnEndNotice(
  reason: unknown,
): { readonly tone: 'info' | 'warning' | 'error'; readonly label: string } | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const rec = reason as {
    readonly kind?: string
    readonly error?: { readonly message?: string; readonly code?: string }
  }
  if (rec.kind === 'error') {
    const detail = rec.error?.message?.trim() || rec.error?.code?.trim()
    return {
      tone: 'error',
      label: detail ? `执行出错：${truncateText(detail, 240)}` : '本轮执行出错',
    }
  }
  if (rec.kind === 'aborted') return { tone: 'warning', label: '本轮已中止' }
  if (rec.kind === 'interrupted') return { tone: 'warning', label: '会话曾意外中断' }
  if (rec.kind === 'max-tokens') return { tone: 'warning', label: '已达到模型单轮输出长度上限' }
  return undefined
}

function pushProjectedItem(acc: ProjectionAccumulator, item: SessionPreviewItem): number {
  const idx = acc.items.length
  acc.items.push(item)
  acc.itemTurnGroups.push(acc.currentTurnGroup)
  if (item.kind !== 'user') {
    acc.turnGroupHasNonUserItem = true
  }
  return idx
}

function upsertToolItem(
  acc: ProjectionAccumulator,
  input: {
    readonly id: string
    readonly timeMs: number
    readonly turn?: number
    readonly step?: number
    readonly callId: string
    readonly name: string
    readonly args: string
  },
): void {
  const cleanArgs = truncateText(input.args, MAX_TOOL_ARGS_CHARS)
  const existingIdx = input.callId ? acc.toolIndexByCallId.get(input.callId) : undefined
  if (existingIdx !== undefined) {
    const prev = acc.items[existingIdx]!
    if (prev.tool) {
      acc.items[existingIdx] = {
        ...prev,
        tool: {
          ...prev.tool,
          name: input.name || prev.tool.name,
          arguments: cleanArgs || prev.tool.arguments,
        },
      }
    }
    return
  }
  acc.toolCalls += 1
  const nextIdx = pushProjectedItem(acc, {
    id: input.id,
    kind: 'tool',
    timeMs: input.timeMs,
    ...(input.turn !== undefined ? { turn: input.turn } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
    tool: {
      callId: input.callId,
      name: input.name || 'tool',
      arguments: cleanArgs,
    },
  })
  if (input.callId) {
    acc.toolIndexByCallId.set(input.callId, nextIdx)
  }
}

function appendUserMessageEvent(
  acc: ProjectionAccumulator,
  data: unknown,
  seqKey: number,
  timeMs: number,
): void {
  const d = data as
    | {
        readonly content?: readonly RawContentBlock[] | string
        readonly message?: {
          readonly content?: readonly RawContentBlock[] | string
          readonly source?: { readonly kind?: string }
        }
        readonly source?: { readonly kind?: string }
        readonly turn?: number
      }
    | undefined
  const rawContent = d?.content ?? d?.message?.content
  const text =
    typeof rawContent === 'string'
      ? rawContent.trim()
      : extractBlocksText(Array.isArray(rawContent) ? rawContent : undefined)
  if (!text) return
  if (acc.turnGroupHasNonUserItem) {
    acc.currentTurnGroup += 1
    acc.turnGroupHasNonUserItem = false
  }
  const sourceKind = d?.source?.kind ?? d?.message?.source?.kind
  const synthetic = Boolean(sourceKind && sourceKind !== 'user')
  pushProjectedItem(acc, {
    id: `user-${seqKey}`,
    kind: 'user',
    timeMs,
    ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
    ...(synthetic ? { synthetic: true } : {}),
    text: truncateText(text, MAX_USER_TEXT_CHARS),
  })
}

function appendAssistantMessageEvent(
  acc: ProjectionAccumulator,
  data: unknown,
  seqKey: number,
  timeMs: number,
): void {
  const d = data as
    | {
        readonly turn?: number
        readonly step?: number
        readonly interrupted?: boolean
        readonly usage?: unknown
        readonly message?: {
          readonly content?: readonly RawContentBlock[]
          readonly source?: { readonly model?: string }
        }
      }
    | undefined
  const content = Array.isArray(d?.message?.content) ? d.message.content : []
  const msgModel = d?.message?.source?.model?.trim()
  if (msgModel) acc.model = msgModel
  const usage = normalizeUsage(d?.usage)
  acc.totalTokens += computeUsageTokens(usage)

  const reasoningParts: string[] = []
  const textParts: string[] = []
  const inlineTools: Array<{ readonly callId: string; readonly name: string; readonly args: string }> = []

  for (const block of content) {
    if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
      reasoningParts.push(block.text.trim())
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      textParts.push(block.text)
    } else if (block.type === 'tool-call') {
      inlineTools.push({
        callId: typeof block.id === 'string' ? block.id : '',
        name: typeof block.name === 'string' ? block.name : 'tool',
        args: typeof block.arguments === 'string' ? block.arguments : '',
      })
    }
  }

  const reasoning = reasoningParts.join('\n\n')
  const text = trimReplyEdges(publicReplyBlocks(textParts).join('\n\n'))
  if (text || reasoning || d?.interrupted) {
    pushProjectedItem(acc, {
      id: `asst-${seqKey}`,
      kind: 'assistant',
      timeMs,
      ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
      ...(typeof d?.step === 'number' ? { step: d.step } : {}),
      ...(text ? { text: truncateText(text, MAX_ASSISTANT_TEXT_CHARS) } : {}),
      ...(reasoning ? { reasoning: truncateText(reasoning, MAX_REASONING_CHARS) } : {}),
      ...(msgModel ? { model: msgModel } : {}),
      ...(usage ? { usage } : {}),
      ...(d?.interrupted ? { interrupted: true } : {}),
    })
  }

  for (let tIdx = 0; tIdx < inlineTools.length; tIdx += 1) {
    const tc = inlineTools[tIdx]!
    upsertToolItem(acc, {
      id: `tool-${seqKey}-${tIdx}`,
      timeMs,
      ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
      ...(typeof d?.step === 'number' ? { step: d.step } : {}),
      callId: tc.callId,
      name: tc.name,
      args: tc.args,
    })
  }
}

function appendToolResultEvent(
  acc: ProjectionAccumulator,
  data: unknown,
  seqKey: number,
  timeMs: number,
): void {
  const d = data as
    | {
        readonly turn?: number
        readonly step?: number
        readonly error?: { readonly reason?: string; readonly code?: string; readonly name?: string }
        readonly message?: {
          readonly toolCallId?: string
          readonly source?: { readonly callId?: string }
          readonly content?: readonly RawContentBlock[]
          readonly isError?: boolean
        }
      }
    | undefined
  const callId =
    (typeof d?.message?.toolCallId === 'string' && d.message.toolCallId) ||
    (typeof d?.message?.source?.callId === 'string' && d.message.source.callId) ||
    ''
  const isError = Boolean(d?.message?.isError || d?.error)
  const errorMessage = stripCapabilityLinks(d?.error?.reason?.trim() || d?.error?.code?.trim() || '')
  const rawResult = extractBlocksText(d?.message?.content)
  const result = rawResult ? truncateText(rawResult, MAX_TOOL_RESULT_CHARS) : undefined

  const existingIdx = callId ? acc.toolIndexByCallId.get(callId) : undefined
  if (existingIdx !== undefined) {
    const prev = acc.items[existingIdx]!
    if (!prev.tool) return
    if (isError && !prev.tool.isError) acc.toolErrors += 1
    acc.items[existingIdx] = {
      ...prev,
      tool: {
        ...prev.tool,
        ...(result !== undefined ? { result } : {}),
        ...(isError ? { isError: true } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      },
    }
    return
  }

  acc.toolCalls += 1
  if (isError) acc.toolErrors += 1
  pushProjectedItem(acc, {
    id: `tool-res-${seqKey}`,
    kind: 'tool',
    timeMs,
    ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
    ...(typeof d?.step === 'number' ? { step: d.step } : {}),
    tool: {
      callId,
      name: 'tool',
      arguments: '',
      ...(result !== undefined ? { result } : {}),
      ...(isError ? { isError: true } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    },
  })
}

interface RawPreviewEvent {
  readonly type: string
  readonly seq?: number
  readonly time?: number
  readonly data?: unknown
}

function processSinglePreviewEvent(
  acc: ProjectionAccumulator,
  ev: RawPreviewEvent,
  seqKey: number,
  timeMs: number,
): void {
  if (ev.type === 'session/title') {
    const t = (ev.data as { title?: unknown } | undefined)?.title
    if (typeof t === 'string' && t.trim()) acc.title = stripCapabilityLinks(t.trim())
    return
  }
  if (ev.type === 'model/selection' || ev.type === 'request/context') {
    const d = ev.data as { model?: unknown; agentPreset?: unknown } | undefined
    if (typeof d?.model === 'string' && d.model.trim()) acc.model = d.model.trim()
    if (typeof d?.agentPreset === 'string' && d.agentPreset.trim()) acc.agentPreset = d.agentPreset.trim()
    return
  }
  if (ev.type === 'turn/start') {
    acc.turns += 1
    if (acc.items.length > 0) {
      acc.currentTurnGroup += 1
      acc.turnGroupHasNonUserItem = false
    }
    return
  }
  if (ev.type === 'user/message') {
    appendUserMessageEvent(acc, ev.data, seqKey, timeMs)
    return
  }
  if (ev.type === 'assistant/message') {
    appendAssistantMessageEvent(acc, ev.data, seqKey, timeMs)
    return
  }
  if (ev.type === 'tool/call') {
    const d = ev.data as
      | { readonly turn?: number; readonly step?: number; readonly callId?: string; readonly name?: string; readonly arguments?: string }
      | undefined
    upsertToolItem(acc, {
      id: `tool-${seqKey}`,
      timeMs,
      ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
      ...(typeof d?.step === 'number' ? { step: d.step } : {}),
      callId: typeof d?.callId === 'string' ? d.callId : '',
      name: typeof d?.name === 'string' ? d.name : 'tool',
      args: typeof d?.arguments === 'string' ? d.arguments : '',
    })
    return
  }
  if (ev.type === 'tool/result') {
    appendToolResultEvent(acc, ev.data, seqKey, timeMs)
    return
  }
  if (ev.type === 'turn/end') {
    const notice = extractTurnEndNotice((ev.data as { reason?: unknown } | undefined)?.reason)
    if (notice) {
      pushProjectedItem(acc, {
        id: `status-${seqKey}`,
        kind: 'status',
        timeMs,
        statusTone: notice.tone,
        statusLabel: notice.label,
      })
    }
    acc.turnGroupHasNonUserItem = true
  }
}

function createProjectionAccumulator(agentPreset?: string): ProjectionAccumulator {
  return {
    items: [],
    itemTurnGroups: [],
    toolIndexByCallId: new Map(),
    ...(agentPreset ? { agentPreset } : {}),
    turns: 0,
    toolCalls: 0,
    toolErrors: 0,
    totalTokens: 0,
    currentTurnGroup: 0,
    turnGroupHasNonUserItem: false,
    scannedEvents: 0,
  }
}

function feedPreviewEvent(acc: ProjectionAccumulator, rawEvent: SessionEvent): void {
  const ev = rawEvent as unknown as RawPreviewEvent
  const idx = acc.scannedEvents
  acc.scannedEvents += 1
  const timeMs = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : 0
  if (timeMs > 0) {
    if (acc.firstTimeMs === undefined || timeMs < acc.firstTimeMs) acc.firstTimeMs = timeMs
    if (acc.lastTimeMs === undefined || timeMs > acc.lastTimeMs) acc.lastTimeMs = timeMs
  }
  const seqKey = typeof ev.seq === 'number' ? ev.seq : idx
  processSinglePreviewEvent(acc, ev, seqKey, timeMs)
}

function estimateItemChars(item: SessionPreviewItem): number {
  return (
    (item.text?.length ?? 0) +
    (item.reasoning?.length ?? 0) +
    (item.tool?.arguments.length ?? 0) +
    (item.tool?.result?.length ?? 0) +
    (item.statusLabel?.length ?? 0)
  )
}

function collectSkeletonIndices(
  items: readonly SessionPreviewItem[],
  turnGroups: readonly number[],
): Set<number> {
  const skeleton = new Set<number>()
  const terminalAsstWithText = new Map<number, number>()
  const terminalAsstAny = new Map<number, number>()

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    const group = turnGroups[i] ?? 0
    if (item.kind === 'user' || item.kind === 'status') {
      skeleton.add(i)
    } else if (item.kind === 'assistant') {
      terminalAsstAny.set(group, i)
      if (item.text || item.interrupted) {
        terminalAsstWithText.set(group, i)
      }
    }
  }
  for (const [group, anyIdx] of terminalAsstAny.entries()) {
    skeleton.add(terminalAsstWithText.get(group) ?? anyIdx)
  }
  return skeleton
}

/**
 * Budget compaction that scans sequentially while preserving the full Turn skeleton
 * (`user`, terminal `assistant`, `status` from `turn/end`) and keeping the latest turn
 * intact. Early turns' bulky `tool/result` payloads are trimmed first, followed by early
 * non-skeleton items, and only extreme skeleton overflow trims oldest turns from the head.
 */
function compactProjectedItems(
  rawItems: readonly SessionPreviewItem[],
  turnGroups: readonly number[],
  options: {
    readonly maxItems: number
    readonly scannedEvents: number
    readonly maxEvents: number
    readonly maxTotalChars: number
    readonly preTruncated: boolean
  },
): { readonly items: readonly SessionPreviewItem[]; readonly truncated: boolean } {
  const { maxItems, scannedEvents, maxEvents, maxTotalChars, preTruncated } = options
  let totalChars = 0
  for (const it of rawItems) {
    totalChars += estimateItemChars(it)
  }

  const overEventBudget = preTruncated || scannedEvents > maxEvents
  if (!overEventBudget && rawItems.length <= maxItems && totalChars <= maxTotalChars) {
    return { items: rawItems, truncated: false }
  }

  const working: SessionPreviewItem[] = [...rawItems]
  const skeleton = collectSkeletonIndices(working, turnGroups)
  const latestTurnGroup = turnGroups.length > 0 ? turnGroups[turnGroups.length - 1]! : 0
  let truncated = preTruncated

  // Pass 1: Trim bulky tool results (and arguments if still over char budget) on earlier turns first.
  for (let i = 0; i < working.length; i += 1) {
    if (!overEventBudget && totalChars <= maxTotalChars) break
    if ((turnGroups[i] ?? 0) >= latestTurnGroup) continue
    const item = working[i]!
    if (item.kind !== 'tool' || !item.tool) continue
    let nextTool = item.tool
    let changed = false
    if (nextTool.result && nextTool.result.length > COMPACT_TOOL_RESULT_CHARS) {
      const compacted = compactEarlyText(
        nextTool.result,
        COMPACT_TOOL_RESULT_CHARS,
        '早期轮次工具输出已压缩',
      )
      totalChars -= nextTool.result.length - compacted.length
      nextTool = { ...nextTool, result: compacted }
      changed = true
    }
    if (totalChars > maxTotalChars && nextTool.arguments.length > COMPACT_TOOL_ARGS_CHARS) {
      const compacted = compactEarlyText(
        nextTool.arguments,
        COMPACT_TOOL_ARGS_CHARS,
        '早期轮次工具参数已压缩',
      )
      totalChars -= nextTool.arguments.length - compacted.length
      nextTool = { ...nextTool, arguments: compacted }
      changed = true
    }
    if (changed) {
      working[i] = { ...item, tool: nextTool }
      truncated = true
    }
  }

  // Pass 2: Trim bulky reasoning on earlier non-skeleton assistant steps if still over char budget.
  if (totalChars > maxTotalChars) {
    for (let i = 0; i < working.length && totalChars > maxTotalChars; i += 1) {
      if ((turnGroups[i] ?? 0) >= latestTurnGroup || skeleton.has(i)) continue
      const item = working[i]!
      if (item.kind !== 'assistant' || !item.reasoning) continue
      if (item.reasoning.length <= COMPACT_REASONING_CHARS) continue
      const compacted = compactEarlyText(
        item.reasoning,
        COMPACT_REASONING_CHARS,
        '早期轮次思考已压缩',
      )
      totalChars -= item.reasoning.length - compacted.length
      working[i] = { ...item, reasoning: compacted }
      truncated = true
    }
  }

  // Pass 3: Drop excess non-skeleton items (earliest turns first), preserving 100% of turn skeletons.
  const dropped = new Set<number>()
  let remainingCount = working.length
  const evictPass = (predicate: (index: number, item: SessionPreviewItem) => boolean): void => {
    for (let i = 0; i < working.length; i += 1) {
      if (remainingCount <= maxItems && totalChars <= maxTotalChars) break
      if (dropped.has(i) || skeleton.has(i)) continue
      const item = working[i]!
      if (!predicate(i, item)) continue
      dropped.add(i)
      remainingCount -= 1
      totalChars -= estimateItemChars(item)
      truncated = true
    }
  }

  if (remainingCount > maxItems || totalChars > maxTotalChars) {
    evictPass((i, item) => (turnGroups[i] ?? 0) < latestTurnGroup && item.kind === 'tool')
    evictPass((i, item) => (turnGroups[i] ?? 0) < latestTurnGroup && item.kind === 'assistant')
    evictPass((_i, item) => item.kind === 'tool')
    evictPass((_i, item) => item.kind === 'assistant')
  }

  let kept =
    dropped.size > 0 ? working.filter((_item, idx) => !dropped.has(idx)) : working

  // Pass 4: Extreme skeleton overflow — drop oldest skeleton turns from the head, NEVER the tail.
  if (kept.length > maxItems) {
    kept = kept.slice(kept.length - maxItems)
    truncated = true
  }

  return { items: kept, truncated }
}

function finalizeProjection(
  acc: ProjectionAccumulator,
  meta: SessionPreviewMeta,
): SessionPreviewPayload {
  const maxEvents = clampPreviewMaxEvents(meta.maxEvents)
  const compacted = compactProjectedItems(acc.items, acc.itemTurnGroups, {
    maxItems: maxEvents,
    scannedEvents: acc.scannedEvents,
    maxEvents,
    maxTotalChars: MAX_TOTAL_PREVIEW_CHARS,
    preTruncated: Boolean(meta.truncated),
  })
  const hasTurns = acc.items.some((it) => it.kind === 'user' || it.kind === 'assistant')
  const effectiveTurns = acc.turns > 0 ? acc.turns : hasTurns ? 1 : 0
  const durationMs =
    acc.firstTimeMs !== undefined &&
    acc.lastTimeMs !== undefined &&
    acc.lastTimeMs >= acc.firstTimeMs
      ? acc.lastTimeMs - acc.firstTimeMs
      : undefined
  const createdAtMs = meta.createdAtMs ?? acc.firstTimeMs

  return {
    sessionId: meta.sessionId,
    found: true,
    live: meta.live,
    ...(acc.title ? { title: acc.title } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(meta.cwd ? { cwd: meta.cwd } : {}),
    ...(acc.agentPreset ? { agentPreset: acc.agentPreset } : {}),
    ...(acc.model ? { model: acc.model } : {}),
    totalEvents: acc.scannedEvents,
    truncated: compacted.truncated,
    stats: {
      turns: effectiveTurns,
      toolCalls: acc.toolCalls,
      toolErrors: acc.toolErrors,
      totalTokens: acc.totalTokens,
      ...(durationMs !== undefined ? { durationMs } : {}),
    },
    items: compacted.items,
  }
}

/**
 * Pure projection from DSH session events to a bounded, read-only conversation & trajectory preview.
 */
export function projectSessionEventsToPreview(
  events: readonly SessionEvent[],
  meta: SessionPreviewMeta,
): SessionPreviewPayload {
  const acc = createProjectionAccumulator(meta.agentPreset)
  for (let i = 0; i < events.length; i += 1) {
    feedPreviewEvent(acc, events[i]!)
  }
  return finalizeProjection(acc, meta)
}

export function clampPreviewMaxEvents(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_MAX_EVENTS
  return Math.max(MIN_MAX_EVENTS, Math.min(MAX_MAX_EVENTS, Math.floor(raw)))
}

/**
 * Reads a live or persisted DSH session log sequentially and projects it into a bounded
 * read-only preview payload, preserving every turn's skeleton (`user`, terminal `assistant`,
 * `turn/end` status) and trimming early bulky `tool/result` payloads first when over budget.
 */
export async function readSessionPreview(
  ctx: Context,
  rawSessionId: string,
  options: { readonly maxEvents?: number } = {},
): Promise<SessionPreviewPayload> {
  const sessionId = rawSessionId.trim()
  const maxEvents = clampPreviewMaxEvents(options.maxEvents)
  if (!sessionId) return emptyPreview('')

  const sid = brandString<SessionId>(sessionId)
  const liveSessions = (ctx as unknown as { sessions?: { get?: (id: SessionId) => Session | undefined } }).sessions
  const live = liveSessions?.get?.(sid)
  if (live && typeof live.snapshotEvents === 'function') {
    const snap = live.snapshotEvents()
    const header = (live as { header?: { createdAt?: number; cwd?: string; agentPreset?: string } }).header
    const hardCapped = snap.length > MAX_SCAN_EVENTS
    const acc = createProjectionAccumulator(header?.agentPreset)
    const startIdx = hardCapped ? snap.length - MAX_SCAN_EVENTS : 0
    for (let i = startIdx; i < snap.length; i += 1) {
      feedPreviewEvent(acc, snap[i]!)
    }
    return finalizeProjection(acc, {
      sessionId,
      live: true,
      ...(typeof header?.createdAt === 'number' ? { createdAtMs: header.createdAt } : {}),
      ...(header?.cwd ? { cwd: header.cwd } : {}),
      ...(header?.agentPreset ? { agentPreset: header.agentPreset } : {}),
      truncated: hardCapped,
      maxEvents,
    })
  }

  const persistence =
    typeof ctx.get === 'function'
      ? (ctx.get('sessionPersistence' as never) as SessionPersistence | undefined)
      : undefined
  if (!persistence) return emptyPreview(sessionId)

  let handle
  try {
    handle = await persistence.open(sid, 'read')
  } catch {
    return emptyPreview(sessionId)
  }

  try {
    const header = handle.header
    const acc = createProjectionAccumulator(header?.agentPreset)
    let offset = 0
    let hardCapped = false
    while (acc.scannedEvents < MAX_SCAN_EVENTS) {
      const remaining = MAX_SCAN_EVENTS - acc.scannedEvents
      const pageSize = Math.min(READ_PAGE_SIZE, remaining + 1)
      const res = await handle.read(offset, pageSize)
      if (!res.events || res.events.length === 0) break
      if (acc.scannedEvents + res.events.length > MAX_SCAN_EVENTS) {
        for (let i = 0; i < remaining; i += 1) {
          feedPreviewEvent(acc, res.events[i]!)
        }
        hardCapped = true
        break
      }
      for (const ev of res.events) {
        feedPreviewEvent(acc, ev)
      }
      offset += res.events.length
      if (res.events.length < pageSize) break
    }

    return finalizeProjection(acc, {
      sessionId,
      live: false,
      ...(typeof header?.createdAt === 'number' ? { createdAtMs: header.createdAt } : {}),
      ...(header?.cwd ? { cwd: header.cwd } : {}),
      ...(header?.agentPreset ? { agentPreset: header.agentPreset } : {}),
      truncated: hardCapped,
      maxEvents,
    })
  } finally {
    await handle.close().catch(() => {})
  }
}
