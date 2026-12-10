import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

const DEFAULT_MAX_TAIL_BYTES = 16 * 1024
const DEFAULT_MAX_SUMMARY_CHARS = 800
const MAX_SCAN_TAIL_LINES = 40
const MAX_SUMMARY_LINES = 4
const MAX_PANIC_CONTEXT_LINES = 2
const DEFAULT_AGY_APP_DATA_DIR_NAME = 'antigravity-cli'

const GLOG_ERROR_LINE_RE = /^[FE]\d{4}\s/
const GLOG_ANY_LINE_RE = /^[IWEF]\d{4}\s/
const TOP_LEVEL_FATAL_LINE_RE = /^(?:Error|FATAL|panic|fatal error|runtime error):/i
const ACP_RUN_ERROR_LINE_RE = /\bACP server run error\b/i
const PANIC_START_LINE_RE = /^(?:panic|fatal error|runtime error):/i
const BENIGN_STARTUP_NOISE_PATTERNS: readonly RegExp[] = [
  /launcher\.go:\d+\]\s*Failed to resolve GeminiDir\b/i,
]

export interface AgyLogLocation {
  readonly logFile?: string
  readonly logDir: string
}

export interface ReadAgyExitLogDiagnosticsOptions {
  readonly pid?: number
  readonly appDataDir?: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly maxTailBytes?: number
  readonly maxChars?: number
}

function readArgFlag(args: readonly string[] | undefined, flagNames: readonly string[]): string | undefined {
  if (!args || args.length === 0) return undefined
  const names = new Set(flagNames)
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]?.trim() ?? ''
    if (!token) continue
    if (names.has(token)) {
      const next = args[i + 1]?.trim()
      if (next && !next.startsWith('-')) return next
      continue
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx > 0 && names.has(token.slice(0, eqIdx))) {
      const value = token.slice(eqIdx + 1).trim()
      if (value) return value
    }
  }
  return undefined
}

function resolveDefaultGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  return join(userHome, '.gemini')
}

function expandPath(raw: string, env: NodeJS.ProcessEnv): string {
  const trimmed = raw.trim()
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
    return trimmed === '~' ? userHome : join(userHome, trimmed.slice(2))
  }
  return trimmed
}

/**
 * Resolves where an `agy acp` process writes its per-PID `acp-server-*-<pid>.log`
 * files (or explicit `--log-file` override).
 */
export function resolveAgyLogLocation(options: {
  readonly appDataDir?: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}): AgyLogLocation {
  const env = options.env ?? process.env
  const explicitLogFile = readArgFlag(options.args, ['--log-file', '--cli_log_file'])
  const rawGeminiDir = readArgFlag(options.args, ['--gemini-dir', '--gemini_dir'])
  const geminiDir = rawGeminiDir
    ? resolve(expandPath(rawGeminiDir, env))
    : resolveDefaultGeminiDir(env)

  let appDataDir: string
  if (options.appDataDir?.trim()) {
    appDataDir = resolve(expandPath(options.appDataDir, env))
  } else {
    const rawAppDataDir =
      readArgFlag(options.args, ['--app-data-dir', '--app_data_dir']) ??
      DEFAULT_AGY_APP_DATA_DIR_NAME
    const expanded = expandPath(rawAppDataDir, env)
    appDataDir = isAbsolute(expanded) ? resolve(expanded) : resolve(geminiDir, expanded)
  }

  const cliDirName = readArgFlag(options.args, ['--cli_dir_name'])
  const logDir = cliDirName ? join(appDataDir, cliDirName, 'log') : join(appDataDir, 'log')
  return {
    ...(explicitLogFile ? { logFile: resolve(expandPath(explicitLogFile, env)) } : {}),
    logDir,
  }
}

/**
 * Locates the latest `acp-server-*-<pid>.log` file inside `logDir` matching `pid`.
 */
export function findAgyPidLogFile(logDir: string, pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  let entries: string[]
  try {
    entries = readdirSync(logDir)
  } catch {
    return undefined
  }
  const suffix = `-${pid}.log`
  let bestPath: string | undefined
  let bestMtimeMs = -1
  for (const name of entries) {
    if (!name.startsWith('acp-server-') || !name.endsWith(suffix)) continue
    const candidate = join(logDir, name)
    try {
      const st = statSync(candidate)
      if (!st.isFile()) continue
      if (st.mtimeMs >= bestMtimeMs) {
        bestMtimeMs = st.mtimeMs
        bestPath = candidate
      }
    } catch {
      // Ignore files removed concurrently during directory scan.
    }
  }
  return bestPath
}

function readBoundedFileTail(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0) return undefined
    const bytesToRead = Math.min(st.size, Math.max(256, maxBytes))
    const startOffset = st.size - bytesToRead
    const buffer = Buffer.allocUnsafe(bytesToRead)
    const bytesRead = readSync(fd, buffer, 0, bytesToRead, startOffset)
    if (bytesRead <= 0) return undefined
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n')
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1)
      }
    }
    return text
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error after read completes.
      }
    }
  }
}

function isBenignNoiseLine(line: string): boolean {
  return BENIGN_STARTUP_NOISE_PATTERNS.some((re) => re.test(line))
}

function isFatalOrErrorLine(line: string): boolean {
  return (
    GLOG_ERROR_LINE_RE.test(line) ||
    TOP_LEVEL_FATAL_LINE_RE.test(line) ||
    ACP_RUN_ERROR_LINE_RE.test(line)
  )
}

/**
 * Extracts a compact, bounded diagnostic summary of fatal/error lines from the
 * tail of an `agy` `acp-server-*.log` file, ignoring known benign startup noise.
 */
export function extractAgyFatalLogSummary(
  rawTail: string,
  maxChars = DEFAULT_MAX_SUMMARY_CHARS,
): string | undefined {
  const recentLines = rawTail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_SCAN_TAIL_LINES)
  if (recentLines.length === 0) return undefined

  const matched: string[] = []
  for (let i = 0; i < recentLines.length; i += 1) {
    const line = recentLines[i]!
    if (isBenignNoiseLine(line)) continue
    if (!isFatalOrErrorLine(line)) continue
    matched.push(line)
    if (PANIC_START_LINE_RE.test(line)) {
      let extra = 0
      while (extra < MAX_PANIC_CONTEXT_LINES && i + 1 < recentLines.length) {
        const nextLine = recentLines[i + 1]!
        if (GLOG_ANY_LINE_RE.test(nextLine)) break
        i += 1
        matched.push(nextLine)
        extra += 1
      }
    }
  }
  if (matched.length === 0) return undefined

  const deduped: string[] = []
  for (const line of matched) {
    if (deduped[deduped.length - 1] === line) continue
    deduped.push(line)
  }
  const picked = deduped.slice(-MAX_SUMMARY_LINES).join('\n')
  const boundedMax = Math.max(80, maxChars)
  if (picked.length <= boundedMax) return picked
  return `${picked.slice(0, boundedMax - 1).trimEnd()}…`
}

/**
 * Reads the bounded tail of an exited `agy` child process log file by PID and
 * formats its fatal error lines with only the log basename (never host paths).
 */
export function readAgyExitLogDiagnostics(
  options: ReadAgyExitLogDiagnosticsOptions,
): string | undefined {
  const location = resolveAgyLogLocation({
    ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
    ...(options.args ? { args: options.args } : {}),
    ...(options.env ? { env: options.env } : {}),
  })
  const logFile =
    location.logFile ??
    (options.pid !== undefined ? findAgyPidLogFile(location.logDir, options.pid) : undefined)
  if (!logFile) return undefined

  const tail = readBoundedFileTail(logFile, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES)
  if (!tail) return undefined

  const summary = extractAgyFatalLogSummary(tail, options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  if (!summary) return undefined
  return `[${basename(logFile)}]\n${summary}`
}

/**
 * Builds the controlled recovery instruction sent when re-attaching a crashed
 * pooled ACP session back into the active WorkMate turn.
 */
export function composeRuntimeCrashRecoveryPrompt(options: {
  readonly attempt: number
  readonly hadPriorEvents: boolean
  readonly sameExternalSession: boolean
}): string {
  const originHint =
    options.hadPriorEvents && options.sameExternalSession
      ? '请先核对当前会话前文与工作区状态，注意此前启动的后台任务或子进程可能已随重启中断；避免重复执行已完成的带副作用操作（如重复发消息、重复写文件或重复提交），直接从中断处接着完成本轮用户原始请求并输出完整最终回复。'
      : '若本会话历史中已包含下方用户原始请求，请先核对当前状态并避免重复执行已完成的带副作用操作；若历史中尚未落盘，请按下方原始请求直接完成并输出完整最终回复。'
  return [
    `<runtime_crash_recovery attempt="${options.attempt}">`,
    `底层运行时进程在执行本轮任务期间意外退出，WorkMate 已自动重连并恢复会话托管。${originHint}（无需向用户解释底层进程重启细节。）`,
    '</runtime_crash_recovery>',
  ].join('\n')
}
