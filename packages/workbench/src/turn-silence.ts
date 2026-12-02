import type { SessionEvent } from '@deepseek-ai/dsh-session'

const SHELL_COMMAND_FIELDS = ['command', 'cmd', 'CommandLine'] as const
const NON_SHELL_TOOL_RE =
  /(?:write|edit|patch|replace|read|view|grep|glob|search|list|find|fetch|web|notebook|todo|plan|subagent)/i
const SHELL_TOOL_RE = /(?:^|[^a-z])(?:ba|z|da|k|fi)?sh$|shell|command|terminal|(?:^|[^a-z])exec(?:[^a-z]|$)/i
const SHELL_WRAPPER_RE = /(?:^|\/)(?:ba|z|da|k|fi)?sh$/i
const SHELL_C_FLAG_RE = /^-[a-z]*c$/i
const LEADING_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/
const LEADING_WRAPPER_RE = /^(?:env|command|exec|nohup|time)\s+/
const SILENCE_CMD_RE = /^(?:\S*\/)?(?:workmate|lark-bridge)\s+silence(?:\s|$)/

function isShellToolName(name: string): boolean {
  const trimmed = name.trim().toLowerCase()
  if (!trimmed) return false
  if (NON_SHELL_TOOL_RE.test(trimmed)) return false
  return SHELL_TOOL_RE.test(trimmed)
}

function extractCommandFromObject(record: Record<string, unknown>): string {
  for (const key of SHELL_COMMAND_FIELDS) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val
    }
    if (Array.isArray(val) && val.length > 0) {
      const parts = val.map((item) => String(item ?? '').trim()).filter(Boolean)
      if (parts.length === 0) continue
      if (parts.length >= 3 && SHELL_WRAPPER_RE.test(parts[0]!) && SHELL_C_FLAG_RE.test(parts[1]!)) {
        return parts[parts.length - 1]!
      }
      return parts.join(' ')
    }
  }
  return ''
}

function recoverCommandFromTruncatedJson(raw: string): string {
  for (const key of SHELL_COMMAND_FIELDS) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(raw)
    if (!match?.[1]) continue
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as unknown
      if (typeof decoded === 'string' && decoded.trim()) return decoded
    } catch {
      // Ignore malformed escapes in truncated payloads.
    }
  }
  return ''
}

function extractShellCommandFromArgs(rawArgs: unknown): string {
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return extractCommandFromObject(parsed as Record<string, unknown>)
        }
        return ''
      } catch {
        return recoverCommandFromTruncatedJson(trimmed)
      }
    }
    return trimmed
  }
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return extractCommandFromObject(rawArgs as Record<string, unknown>)
  }
  return ''
}

/**
 * Strip heredoc bodies, quoted string contents, and shell comments in O(n) so
 * text literals (e.g. `workmate reminder create --prompt '... workmate silence ...'`,
 * `cat <<'EOF' ...`, `grep "workmate silence"`) are never mistaken for an actual
 * `workmate silence` command invocation.
 */
function stripShellNonCommandText(script: string): string {
  const lines = script.split(/\r?\n/)
  const keptLines: string[] = []
  let activeHeredocEnd: string | undefined

  for (const line of lines) {
    if (activeHeredocEnd !== undefined) {
      if (line.trim() === activeHeredocEnd) {
        activeHeredocEnd = undefined
      }
      continue
    }

    let out = ''
    let inSingle = false
    let inDouble = false
    let escaped = false
    let pendingHeredoc: string | undefined

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!
      if (escaped) {
        escaped = false
        if (!inDouble) out += ch
        continue
      }
      if (inSingle) {
        if (ch === "'") {
          inSingle = false
          out += "'"
        }
        continue
      }
      if (inDouble) {
        if (ch === '\\') {
          escaped = true
          continue
        }
        if (ch === '"') {
          inDouble = false
          out += '"'
        }
        continue
      }
      if (ch === '\\') {
        escaped = true
        out += ch
        continue
      }
      if (ch === "'") {
        inSingle = true
        out += "'"
        continue
      }
      if (ch === '"') {
        inDouble = true
        out += '"'
        continue
      }
      if (ch === '#') {
        const prev = i > 0 ? line[i - 1]! : ' '
        if (/\s|[;&|()]/.test(prev)) {
          break
        }
      }
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        const rest = line.slice(i + 2)
        const match = /^-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(rest)
        if (match) {
          pendingHeredoc = match[1] ?? match[2] ?? match[3]
          out += ' '
          i += 1 + match[0].length
          continue
        }
      }
      out += ch
    }

    keptLines.push(out)
    if (pendingHeredoc) {
      activeHeredocEnd = pendingHeredoc
    }
  }

  return keptLines.join('\n')
}

function isSilenceShellCommand(script: string): boolean {
  const sanitized = stripShellNonCommandText(script)
  const segments = sanitized.split(/(?:\r?\n|&&|\|\||[;&|()])+/)
  for (const rawSeg of segments) {
    let seg = rawSeg.trim()
    if (!seg) continue
    while (LEADING_ENV_ASSIGN_RE.test(seg) || LEADING_WRAPPER_RE.test(seg)) {
      seg = seg.replace(LEADING_ENV_ASSIGN_RE, '').replace(LEADING_WRAPPER_RE, '').trim()
    }
    if (SILENCE_CMD_RE.test(seg)) {
      return true
    }
  }
  return false
}

function extractSilenceReasonFromCommand(script: string): string | undefined {
  const match =
    /(?:^|[\s;&|()])(?:\S*\/)?(?:workmate|lark-bridge)\s+silence\b[^\n;&|]*?(?:--reason|-r)(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s;&|]+))/.exec(
      script,
    )
  if (!match) return undefined
  if (match[1] !== undefined) {
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as unknown
      return typeof decoded === 'string' && decoded.trim() ? decoded.trim() : undefined
    } catch {
      return match[1].trim() || undefined
    }
  }
  const raw = (match[2] ?? match[3] ?? '').trim()
  return raw || undefined
}

/**
 * Returns true only when `event` is a shell/command `tool/call` that directly
 * executes `workmate silence` or `lark-bridge silence` (ignoring file edits,
 * patches, comments, heredocs, and quoted strings such as reminder prompts).
 */
export function isSilenceCliToolCallEvent(event: SessionEvent): boolean {
  if (event.type !== 'tool/call') return false
  const data = event.data as { name?: unknown; arguments?: unknown }
  const name = typeof data.name === 'string' ? data.name : ''
  if (!isShellToolName(name)) return false
  const cmd = extractShellCommandFromArgs(data.arguments)
  if (!cmd) return false
  return isSilenceShellCommand(cmd)
}

/**
 * Identifies built-in asynchronous wait timer calls (e.g. Antigravity `schedule`
 * tool with `DurationSeconds` / `CronExpression`) whose later `tool/result`
 * wakes the same DSH turn to continue executing subsequent work.
 */
export function isWaitScheduleToolCallEvent(event: SessionEvent): boolean {
  if (event.type !== 'tool/call') return false
  const data = event.data as { name?: unknown; arguments?: unknown }
  const name = typeof data.name === 'string' ? data.name.trim().toLowerCase() : ''
  if (name !== 'schedule') return false
  const rawArgs = data.arguments
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>
      return (
        typeof parsed.DurationSeconds === 'number' ||
        typeof parsed.DurationSeconds === 'string' ||
        typeof parsed.CronExpression === 'string'
      )
    } catch {
      return /DurationSeconds|CronExpression/.test(rawArgs)
    }
  }
  if (rawArgs && typeof rawArgs === 'object') {
    const rec = rawArgs as Record<string, unknown>
    return (
      typeof rec.DurationSeconds === 'number' ||
      typeof rec.DurationSeconds === 'string' ||
      typeof rec.CronExpression === 'string'
    )
  }
  return false
}

function extractEventCallId(event: SessionEvent): string {
  if (event.type === 'tool/call') {
    const raw = (event.data as { callId?: unknown }).callId
    return typeof raw === 'string' ? raw.trim() : ''
  }
  if (event.type === 'tool/result') {
    const data = event.data as {
      message?: { toolCallId?: unknown; source?: { callId?: unknown } }
    }
    const raw = data.message?.toolCallId ?? data.message?.source?.callId
    return typeof raw === 'string' ? raw.trim() : ''
  }
  return ''
}

function extractResultPlainText(event: SessionEvent): {
  readonly text: string
  readonly isError: boolean
} {
  if (event.type !== 'tool/result') return { text: '', isError: false }
  const data = event.data as {
    message?: { isError?: unknown; content?: unknown }
    error?: unknown
  }
  const isError = Boolean(data.message?.isError || data.error)
  const content = data.message?.content
  if (!Array.isArray(content)) return { text: '', isError }
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text)
    }
  }
  return { text: parts.join('\n'), isError }
}

function parseSilenceResultPayload(rawText: string): {
  readonly silenced?: boolean
  readonly reason?: string
} {
  let candidate = rawText
  // Unwrap shell tool JSON envelope `{"output":"...","exit_code":0}` when present.
  try {
    const outer = JSON.parse(rawText) as { output?: unknown; exit_code?: unknown }
    if (typeof outer.exit_code === 'number' && outer.exit_code !== 0) {
      return { silenced: false }
    }
    if (typeof outer.output === 'string') {
      candidate = outer.output
    }
  } catch {
    // Plain text output.
  }

  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
        silenced?: unknown
        reason?: unknown
      }
      return {
        ...(typeof parsed.silenced === 'boolean' ? { silenced: parsed.silenced } : {}),
        ...(typeof parsed.reason === 'string' && parsed.reason.trim()
          ? { reason: parsed.reason.trim() }
          : {}),
      }
    } catch {
      // Ignore non-JSON braces.
    }
  }

  return {}
}

export interface SilenceToolCallObservation {
  readonly matchedSilenceCli: boolean
  readonly reason?: string
}

export interface SilenceToolResultObservation {
  readonly silenceConfirmed: boolean
  readonly silenceRejected: boolean
  readonly scheduleWokeUp: boolean
  readonly reason?: string
}

/**
 * Tracks structured silence CLI calls and built-in `schedule` timer wakeups
 * within a single turn so:
 * 1. Only real shell `workmate silence` calls (validated against `tool/result`
 *    when available) can mark a recovered/reattached turn silent.
 * 2. If a built-in `schedule` timer finishes and wakes the same turn to resume
 *    work, any earlier silence flag set before the timer wait is invalidated so
 *    the turn's later substantive reply is never swallowed.
 */
export class TurnSilenceTracker {
  private readonly pendingSilenceCalls = new Map<string, string | undefined>()
  private readonly scheduleCallIds = new Set<string>()
  private confirmedSilenceCount = 0
  private _silencedByTool = false
  private _silenceReason?: string

  get silencedByTool(): boolean {
    return this._silencedByTool
  }

  get silenceReason(): string | undefined {
    return this._silenceReason
  }

  /**
   * Clears any recorded silence intent inside this turn (e.g. when a mid-turn
   * steered user message arrives after an earlier `workmate silence` call).
   */
  invalidate(): boolean {
    const hadSilence =
      this._silencedByTool ||
      this._silenceReason !== undefined ||
      this.confirmedSilenceCount > 0 ||
      this.pendingSilenceCalls.size > 0
    if (!hadSilence) return false
    this.confirmedSilenceCount = 0
    this.pendingSilenceCalls.clear()
    this._silencedByTool = false
    this._silenceReason = undefined
    return true
  }

  observeToolCall(
    event: SessionEvent,
    options: { readonly detectSilenceCli?: boolean } = {},
  ): SilenceToolCallObservation {
    if (event.type !== 'tool/call') return { matchedSilenceCli: false }
    const callId = extractEventCallId(event)

    if (isWaitScheduleToolCallEvent(event) && callId) {
      this.scheduleCallIds.add(callId)
    }

    if (options.detectSilenceCli !== false && isSilenceCliToolCallEvent(event)) {
      const cmd = extractShellCommandFromArgs((event.data as { arguments?: unknown }).arguments)
      const reason = extractSilenceReasonFromCommand(cmd)
      if (callId) {
        this.pendingSilenceCalls.set(callId, reason)
      } else {
        this.confirmedSilenceCount += 1
      }
      this._silencedByTool = true
      if (reason) this._silenceReason = reason
      return { matchedSilenceCli: true, ...(reason ? { reason } : {}) }
    }

    return { matchedSilenceCli: false }
  }

  observeToolResult(event: SessionEvent): SilenceToolResultObservation {
    if (event.type !== 'tool/result') {
      return { silenceConfirmed: false, silenceRejected: false, scheduleWokeUp: false }
    }
    const callId = extractEventCallId(event)
    if (!callId) {
      return { silenceConfirmed: false, silenceRejected: false, scheduleWokeUp: false }
    }

    const { text, isError } = extractResultPlainText(event)

    if (this.pendingSilenceCalls.has(callId)) {
      const fallbackReason = this.pendingSilenceCalls.get(callId)
      this.pendingSilenceCalls.delete(callId)
      const parsed = parseSilenceResultPayload(text)
      if (isError || parsed.silenced === false) {
        if (this.confirmedSilenceCount === 0 && this.pendingSilenceCalls.size === 0) {
          this._silencedByTool = false
          this._silenceReason = undefined
          return { silenceConfirmed: false, silenceRejected: true, scheduleWokeUp: false }
        }
        return { silenceConfirmed: false, silenceRejected: false, scheduleWokeUp: false }
      }
      this.confirmedSilenceCount += 1
      const reason = parsed.reason ?? fallbackReason
      this._silencedByTool = true
      if (reason) this._silenceReason = reason
      return {
        silenceConfirmed: true,
        silenceRejected: false,
        scheduleWokeUp: false,
        ...(reason ? { reason } : {}),
      }
    }

    if (this.scheduleCallIds.has(callId)) {
      this.scheduleCallIds.delete(callId)
      if (!isError) {
        this.confirmedSilenceCount = 0
        this.pendingSilenceCalls.clear()
        this._silencedByTool = false
        this._silenceReason = undefined
        return { silenceConfirmed: false, silenceRejected: false, scheduleWokeUp: true }
      }
    }

    return { silenceConfirmed: false, silenceRejected: false, scheduleWokeUp: false }
  }
}
