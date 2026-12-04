#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { resolveDataDir, runDbCliCommand, runOfflineDoctor } from '@workmate/workbench/db-cli'
import {
  describeWorkdayReason,
  formatLocalDateKey,
  inspectWorkday,
  nextWorkday,
} from '@workmate/channel-lark'
import { handlePeerCommand } from './peer-command.mjs'
import { handleAuthCommand } from './commands/auth-command.mjs'
import { handleBotCommand } from './commands/bot-command.mjs'
import { handleGroupCommand } from './commands/group-command.mjs'
import { handleIdentityCommand } from './commands/identity-command.mjs'
import {
  handleOpsCommand,
  handlePromptCommand,
  handleTemplateCommand,
} from './commands/ops-command.mjs'
import { handleRuntimeCommand } from './commands/runtime-command.mjs'
import { handleSessionCommand } from './commands/session-command.mjs'

const HELP = `workmate — WorkMate 数字伙伴与全量控制台 CLI（零密钥暴露，自动感知当前会话上下文）

用法:
  workmate context [--session <id>]
  workmate bot <list|get|auto-create|import|create|update|set-avatar|enable|disable|toggle|reconnect|sync-profile|sync-chats|dream|delete|help>
  workmate group <list|get|sync|update|reset|collab|help>
  workmate auth <status|open-platform|user|job|help>
  workmate identity <status|enable|disable|config|me|tool|member|auth|audit|help>
  workmate runtime <list|models|concurrency|profile|help>
  workmate session <list|preview|unbind|sweep|dream|triage|help>
  workmate template <list|reset|help>
  workmate prompt generate --kind <role|listener> --desc "<描述>" [选项]
  workmate ops <cockpit|events|observability|peer-collab|checkpoint|diagnostics|clear-split-brain|viewer|console-login|help>
  workmate bots
  workmate chats [--bot <botId>]
  workmate members [--bot <botId>] [--chat <chatId>] [--query <关键词>]
  workmate users search <query> [--bot <botId>]
  workmate send [text] [选项]
  workmate silence [--reason <原因>] [--force] [--session <id>]
  workmate approval request --tool <名称> [--reason <说明>] [--timeout <秒>] [--session <id>]
  workmate approval list
  workmate ask --question <问题> [--header <标题>] [--detail <说明>] [--option <选项>] [--multi-select] [--timeout <秒>] [--session <id>]
  workmate ask --questions-json <JSON> | --questions-file <路径> [--timeout <秒>] [--session <id>]
  workmate ask list
  workmate peer list [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate peer status [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate peer handoff --to <伙伴名|botId|openId> --summary "<核心结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--issue <工单>] [--ref <URL>] [--context-file <[标签::]路径>] [--file <路径>] [--immediate]
  workmate peer ask --to <同机伙伴名|botId|openId> --question "<问题>" [--context "<补充上下文>"] [--doc <URL>] [--pr <URL>] [--branch <分支>] [--timeout <秒，默认120，上限600>]
    （peer ask 仅用于 1–2 分钟内单点口径确认/轻量只读查核，默认超时 120s、上限 600s；多步复核、长耗时排查或需对方改代码/独立验收必须直接使用 workmate peer handoff 异步交棒）
  workmate peer stop (--to <同机伙伴名|botId|openId> | --ask-id <askId>) [--scope ask|turn|all] [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate history [--bot <botId>] [--chat <chatId>] [--thread <rootOrThreadId|none>] [--limit <n>]
  workmate message <messageId> [--bot <botId>] [--download-dir <dir>] [--no-download] [--raw]
  workmate memory <list|search|get|facets|upsert|update|supersede|verify|forget|delete> [选项]
  workmate workday [YYYY-MM-DD] [--next]
  workmate reminder <list|create|update|cancel|run|delete> [选项]
  workmate worktree create <slug> [--prefix agent/] [--base HEAD] [--cwd <仓库目录>]
  workmate worktree list [--cwd <仓库目录>]
  workmate schedule <list|create|update|delete|bind|unbind|run|history|clear-ended> [选项]
  workmate db <status|migrate|verify|backup|export|rollback|compact> [--data-dir <目录>]
  workmate lifecycle <status|drain|resume-intake> [选项]
  workmate plugin <status|check|update|force-drain> [选项]
  workmate doctor [--data-dir <目录>] [--json]

提示：运行 \`workmate <bot|group|auth|runtime|session|template|prompt|ops> --help\` 查看对应领域的完整选项说明。

send 选项:
  --bot <botId>             指定发送智能体（默认使用当前会话绑定的智能体）
  --chat <chatId>           指定目标群聊 oc_xxx（默认使用当前会话所在群聊）
  --user <openId>           发送私聊消息给指定用户 ou_xxx
  --reply-to <messageId>    引用回复指定消息 om_xxx（在非话题内显式指定）
  --thread                  以话题形式回复（配合 --reply-to 或当前话题会话）
  --top-level               强制在群顶层发送（不挂入当前话题）
  --title <标题>             卡片标题
  --text-only               以纯文本或纯图片发送（不使用消息卡片）
  --content-file <路径>      从 UTF-8 文件读取正文（多行复杂 Markdown 推荐用法，也支持 stdin 管道）
  --card-file <路径>         直接发送飞书 Schema 2.0 卡片 JSON 文件
  --card-json <JSON>        直接发送飞书 Schema 2.0 卡片 JSON 字符串
  --image <路径>             上传并附带本地图片（可重复传参；正文中可用 ![说明](img:0) 定位）
  --image-mode <模式>        图片宽度模式：fit_horizontal（默认）| medium | small | tiny
  --file <路径>              上传并发送本地文件附件（可重复传参）
  --mention <openId[:姓名]>  在消息开头 @ 指定成员（可重复传参，open_id 须为当前智能体应用视角）
`

const SUBCOMMAND_HELP_DOMAINS = new Set([
  'bot',
  'group',
  'auth',
  'identity',
  'runtime',
  'session',
  'template',
  'prompt',
  'ops',
])

const MULTI_FLAGS = new Set([
  'image',
  'file',
  'mention',
  'cc',
  'option',
  'doc',
  'pr',
  'branch',
  'issue',
  'ref',
  'context-file',
  'collab-peer',
  'env',
])
const BOOL_FLAGS = new Set([
  'help',
  'h',
  'thread',
  'top-level',
  'text-only',
  'no-download',
  'raw',
  'dry-run',
  'force',
  'no-force',
  'redact',
  'to-json',
  'json',
  'pin',
  'unpin',
  'wait',
  'no-wait',
  'detached',
  'check',
  'allow-migrate-local',
  'allow-restart-required',
  'allow-in-session',
  'pause',
  'resume',
  'next',
  'skip-non-workdays',
  'multi-select',
  'immediate',
  'enable',
  'disable',
  'refresh',
  'refresh-storage',
  'hard',
  'admin',
  'once',
  'secret-stdin',
  'sync-events',
  'no-sync-events',
  'auto-enable-new-group',
  'no-auto-enable-new-group',
  'greeting',
  'no-greeting',
  'card',
  'no-card',
  'cot',
  'no-cot',
  'cot-tool-result',
  'no-cot-tool-result',
  'intermediate',
  'no-intermediate',
  'session-link',
  'no-session-link',
  'guest-readonly',
  'no-guest-readonly',
  'footer-model',
  'no-footer-model',
  'p2p',
  'no-p2p',
  'auto-steer',
  'no-auto-steer',
  'admin-cli',
  'no-admin-cli',
  'role-on',
  'role-off',
  'triage-on',
  'triage-off',
  'dream-on',
  'dream-off',
  'rule-reflection',
  'no-rule-reflection',
  'proactive-reminders',
  'no-proactive-reminders',
  'proactive-auto-code',
  'no-proactive-auto-code',
  'listener-on',
  'listener-off',
  'listener-silent-empty',
  'no-listener-silent-empty',
  'listener-auto-close',
  'no-listener-auto-close',
  'collab-on',
  'collab-off',
  'sync-local-peers',
  'no-sync-local-peers',
  'expose-preset',
  'no-expose-preset',
])

function parseCliArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    if (token === '-h') {
      flags.help = true
      continue
    }
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const eqIdx = token.indexOf('=')
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)
    let val = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    if (BOOL_FLAGS.has(key) && val === undefined) {
      const next = argv[i + 1]
      if (key === 'thread' && positionals[0] === 'history' && next !== undefined && !next.startsWith('-')) {
        flags[key] = next
        i += 1
        continue
      }
      flags[key] = true
      continue
    }
    if (val === undefined) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        val = next
        i += 1
      } else {
        val = 'true'
      }
    }
    if (MULTI_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = []
      flags[key].push(val)
    } else {
      flags[key] = val
    }
  }
  return { positionals, flags }
}

function ensureSelfIgnoredDir(rootDir) {
  mkdirSync(rootDir, { recursive: true })
  const ignoreFile = join(rootDir, '.gitignore')
  if (!existsSync(ignoreFile)) {
    writeFileSync(ignoreFile, '*\n', 'utf8')
  }
  return rootDir
}

function ensureWorkspaceArtifactDir(workspaceDir, ...segments) {
  const base = ensureSelfIgnoredDir(join(resolve(workspaceDir), '.workmate'))
  const target = join(base, ...segments)
  mkdirSync(target, { recursive: true })
  return target
}

function parseMentions(rawList) {
  return (rawList || []).map((raw) => {
    const str = String(raw).trim()
    const idx = str.indexOf(':')
    return idx >= 0
      ? { openId: str.slice(0, idx).trim(), name: str.slice(idx + 1).trim() }
      : { openId: str }
  })
}

function loadEndpointConfig() {
  const envUrl = process.env.WORKMATE_API_URL?.trim()
  const envToken = process.env.WORKMATE_CLI_TOKEN?.trim()
  if (envUrl && envToken) {
    const envDataDir = process.env.WORKMATE_DATA_DIR?.trim()
    return {
      apiBaseUrl: envUrl.replace(/\/+$/, ''),
      token: envToken,
      ...(envDataDir ? { dataDir: envDataDir } : {}),
    }
  }

  const workmateHome =
    process.env.WORKMATE_HOME?.trim() ||
    process.env.DSH_HOME?.trim() ||
    join(homedir(), '.workmate')
  const explicitEndpoint = process.env.WORKMATE_ENDPOINT_FILE?.trim()
  const endpointFile = explicitEndpoint || join(workmateHome, 'workmate', 'cli-endpoint.json')

  if (!existsSync(endpointFile)) {
    throw new Error(
      `未找到 WorkMate CLI 凭证文件 (${endpointFile})，请确认 WorkMate 服务已启动（可运行 \`workmate up\`）。`,
    )
  }
  const parsed = JSON.parse(readFileSync(endpointFile, 'utf8'))
  if (!parsed?.apiBaseUrl || !parsed?.token) {
    throw new Error(`WorkMate CLI 凭证文件格式无效：${endpointFile}`)
  }
  return {
    apiBaseUrl: String(parsed.apiBaseUrl).replace(/\/+$/, ''),
    token: String(parsed.token),
    dataDir: dirname(endpointFile),
  }
}

let defaultRequestHeaders = undefined

const RELOAD_RETRY_DELAYS_MS = [400, 600, 1000, 1500, 2000, 2000, 2000, 2000, 2000, 2000]

function parseCliRetryBudgetMs() {
  const raw = process.env.WORKMATE_CLI_RETRY_MAX_MS
  if (raw === undefined || raw === '') return 18_000
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 18_000
}

function isBridgeHotReloadInProgress(dataDir) {
  if (!dataDir) return false
  try {
    const statusFile = join(dataDir, 'plugin-update-status.json')
    if (!existsSync(statusFile)) return false
    const parsed = JSON.parse(readFileSync(statusFile, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return false
    const status = String(parsed.status || '')
    if (status !== 'removing' && status !== 'installing' && status !== 'restoring') return false
    const updatedAtMs = Number(parsed.updatedAtMs || 0)
    if (!Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs > 120_000) return false
    if (parsed.currentTarget === 'workmate') return true
    if (Array.isArray(parsed.items)) {
      return parsed.items.some((item) => item && item.id === 'workmate' && item.status === 'running')
    }
    return false
  } catch {
    return false
  }
}

function isTransientReloadResponse(status, isJson, parsedJson, rawText, dataDir) {
  // Never retry structured application errors (`{ ok: false, error }`) or HTTP 403.
  if (status === 403) return false
  if (isJson) return false
  if (parsedJson && typeof parsedJson === 'object' && parsedJson.ok === false) return false
  // On DSH 0.2.3+, when `/api/workmate` (`auth: 'anonymous'`) is briefly unregistered during an
  // active WorkMate HMR swap, outer `webserver/authorize` returns plain-text 401
  // ("unauthorized"). Only retry plain-text 401 while `plugin-update-status.json` confirms an
  // active WorkMate hot-reload swap so genuine auth misconfigurations fail immediately.
  if (status === 401) {
    return rawText.trim().toLowerCase() === 'unauthorized' && isBridgeHotReloadInProgress(dataDir)
  }
  return status === 404 || status === 502 || status === 503 || status === 504
}

/**
 * Uses `node:http(s)` instead of global `fetch()` when a request explicitly
 * requires a custom long timeout (e.g. `workmate peer ask`, up to 600s + 30s
 * buffer). Node's built-in `fetch` (undici) enforces a default 300s
 * `headersTimeout` that would prematurely sever long synchronous calls.
 */
function requestHttpWithTimeout(urlStr, { method, headers, bodyText, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr)
    const transport = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest
    const bodyBuf = bodyText !== undefined ? Buffer.from(bodyText, 'utf8') : undefined
    const reqHeaders = {
      ...headers,
      ...(bodyBuf !== undefined ? { 'content-length': String(bodyBuf.length) } : {}),
    }

    let settled = false
    let req
    const finish = (err, res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(res)
    }

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`本机桥接请求超时（${Math.round(timeoutMs / 1000)}s）`)
      req?.destroy(timeoutErr)
      finish(timeoutErr)
    }, timeoutMs)

    req = transport(
      parsedUrl,
      {
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('error', (err) => finish(err))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const rawText = Buffer.concat(chunks).toString('utf8')
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            text: async () => rawText,
          })
        })
      },
    )

    // Disable socket idle timeout so long synchronous waits rely on `timer`.
    req.setTimeout(0)
    req.on('error', (err) => finish(err))
    if (bodyBuf !== undefined) {
      req.end(bodyBuf)
    } else {
      req.end()
    }
  })
}

export async function apiRequest(endpoint, method, path, body, extraHeaders, options = {}) {
  const allowRetry = options.retryOnReload !== false
  const retryBudgetMs = allowRetry ? parseCliRetryBudgetMs() : 0
  const deadline = Date.now() + retryBudgetMs
  const requestTimeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : undefined

  for (let attempt = 0; ; attempt += 1) {
    let res
    try {
      const url = `${endpoint.apiBaseUrl}${path}`
      const headers = {
        authorization: `Bearer ${endpoint.token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(defaultRequestHeaders || {}),
        ...(extraHeaders || {}),
      }
      const bodyText = body !== undefined ? JSON.stringify(body) : undefined
      res =
        requestTimeoutMs !== undefined
          ? await requestHttpWithTimeout(url, {
              method,
              headers,
              bodyText,
              timeoutMs: requestTimeoutMs,
            })
          : await fetch(url, {
              method,
              headers,
              ...(bodyText !== undefined ? { body: bodyText } : {}),
            })
    } catch (err) {
      if (allowRetry && Date.now() < deadline && attempt < RELOAD_RETRY_DELAYS_MS.length) {
        const delayMs = Math.min(RELOAD_RETRY_DELAYS_MS[attempt], Math.max(50, deadline - Date.now()))
        await sleepMs(delayMs)
        continue
      }
      throw err
    }

    const rawText = await res.text().catch(() => '')
    let data = {}
    let isJson = false
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText)
        if (parsed && typeof parsed === 'object') {
          data = parsed
          isJson = true
        }
      } catch {
        // Non-JSON response (e.g. plain-text host 401/404 during HMR route swap).
      }
    }

    if (!res.ok || data.ok === false) {
      if (
        allowRetry &&
        isTransientReloadResponse(res.status, isJson, data, rawText, endpoint.dataDir) &&
        Date.now() < deadline &&
        attempt < RELOAD_RETRY_DELAYS_MS.length
      ) {
        const delayMs = Math.min(RELOAD_RETRY_DELAYS_MS[attempt], Math.max(50, deadline - Date.now()))
        await sleepMs(delayMs)
        continue
      }
      if (res.status === 401) {
        const detail = data.error ? ` (${data.error})` : ''
        throw new Error(
          `本机桥接接口认证失败（HTTP 401${detail}，并非飞书用户未授权）：请检查 cli-endpoint.json 是否指向当前运行的 WorkMate 实例、是否存在多实例冲突，或升级 @harryzhz/workmate 至最新版本。`,
        )
      }
      throw new Error(data.error || `HTTP ${res.status}`)
    }
    return data
  }
}

function resolveOperatorTokenPath(flags, endpoint) {
  const explicitDir = flags['data-dir'] ? resolveDataDir(flags['data-dir']) : undefined
  const dataDir = explicitDir || endpoint?.dataDir || resolveDataDir()
  return join(dataDir, 'operator-token')
}

function tryLoadOperatorToken(flags, endpoint) {
  const envToken = process.env.WORKMATE_OPERATOR_TOKEN?.trim()
  if (envToken && envToken.length >= 32) {
    return envToken
  }
  const tokenFile = resolveOperatorTokenPath(flags, endpoint)
  if (!existsSync(tokenFile)) {
    return undefined
  }
  const token = readFileSync(tokenFile, 'utf8').trim()
  return token.length >= 32 ? token : undefined
}

function loadOperatorToken(flags, endpoint) {
  const token = tryLoadOperatorToken(flags, endpoint)
  if (token) return token
  const tokenFile = resolveOperatorTokenPath(flags, endpoint)
  if (!existsSync(tokenFile)) {
    throw new Error(`未找到本机运维凭证 (${tokenFile})，请确认 WorkMate 服务已启动。`)
  }
  throw new Error(`本机运维凭证无效：${tokenFile}`)
}

async function readPipedStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function normalizeTimeHHMMSS(raw) {
  const trimmed = String(raw).trim()
  if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
    const [h, m] = trimmed.split(':')
    return `${h.padStart(2, '0')}:${m}:00`
  }
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(trimmed)) {
    const [h, m, s] = trimmed.split(':')
    return `${h.padStart(2, '0')}:${m}:${s}`
  }
  throw new Error(`无效的时间格式 "${raw}"，请使用 HH:MM（例如 09:30）`)
}

function buildScheduleTiming(flags, options = {}) {
  const { optional = false } = options
  const selectors = ['cron', 'daily', 'weekly', 'every', 'after'].filter((k) => flags[k] !== undefined)
  if (selectors.length > 1) {
    throw new Error('请仅指定一种定时规则（--cron、--daily、--weekly、--every 或 --after 不能同时使用）')
  }
  if (selectors.length === 0) {
    if (optional) {
      if (flags.tz !== undefined) {
        throw new Error('仅指定 --tz 无法更新定时规则，请同时指定 --cron、--daily 或 --weekly')
      }
      return undefined
    }
    throw new Error('请指定一种定时规则：--cron、--daily、--weekly、--every 或 --after')
  }
  const tz = String(flags.tz || 'Asia/Shanghai')
  if (flags.cron) {
    return { kind: 'cron', cron: { expression: String(flags.cron).trim(), time_zone: tz } }
  }
  if (flags.daily) {
    return { kind: 'daily', daily: { time: normalizeTimeHHMMSS(flags.daily), time_zone: tz } }
  }
  if (flags.weekly) {
    const raw = String(flags.weekly).trim()
    const [daysPart, timePart] = raw.split('@')
    if (!daysPart || !timePart) {
      throw new Error('--weekly 格式应为 "<星期列表>@<HH:MM>"，例如 "1,2,3,4,5@09:30"')
    }
    const weekdays = daysPart
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    if (weekdays.length === 0) throw new Error('--weekly 星期列表须为 1..7（1=周一, 7=周日）')
    return {
      kind: 'weekly',
      weekly: { time: normalizeTimeHHMMSS(timePart), time_zone: tz, weekdays },
    }
  }
  if (flags.every) {
    const sec = Number(flags.every)
    if (!Number.isFinite(sec) || sec <= 0) throw new Error('--every 须为正秒数')
    return { kind: 'every', every_seconds: Math.round(sec) }
  }
  if (flags.after) {
    const sec = Number(flags.after)
    if (!Number.isFinite(sec) || sec <= 0) throw new Error('--after 须为正秒数')
    return { kind: 'after', after_seconds: Math.round(sec) }
  }
  return undefined
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pollPluginUpdateOperation(endpoint, operationId, headers, maxWaitMs) {
  const terminalStates = new Set(['succeeded', 'failed', 'rolled_back'])
  const deadline = Date.now() + Math.max(30_000, maxWaitMs)
  let lastStage = ''
  let lastOp = null
  let consecutiveErrors = 0

  while (Date.now() < deadline) {
    try {
      const res = await apiRequest(
        endpoint,
        'GET',
        `/plugins/update-status?operationId=${encodeURIComponent(operationId)}`,
        undefined,
        headers,
        { retryOnReload: false },
      )
      consecutiveErrors = 0
      const op = res.operation
      if (op) {
        lastOp = op
        const stageKey = `${op.status}:${op.message}`
        if (stageKey !== lastStage) {
          lastStage = stageKey
          process.stderr.write(`[workmate plugin] ${op.status}: ${op.message}\n`)
        }
        if (terminalStates.has(op.status)) {
          return op
        }
      }
    } catch {
      consecutiveErrors += 1
      if (consecutiveErrors === 1) {
        process.stderr.write('[workmate plugin] 插件正在热重载，等待服务恢复连接…\n')
      }
    }
    await sleepMs(1500)
  }

  return (
    lastOp || {
      operationId,
      status: 'failed',
      message: '等待插件热更新完成超时',
      error: 'poll_timeout',
      hotReloaded: false,
      restartRequired: false,
      items: [],
    }
  )
}

async function handlePluginCommand(endpoint, positionals, flags) {
  const sub = (positionals[1] || 'status').toLowerCase()

  if (sub === 'status') {
    const qs = new URLSearchParams()
    if (flags.check) qs.set('check', '1')
    if (flags.force) qs.set('force', '1')
    const suffix = qs.toString()
    printJson(await apiRequest(endpoint, 'GET', `/plugins/updates${suffix ? `?${suffix}` : ''}`))
    return
  }

  if (sub === 'check') {
    const force = flags.force !== undefined ? Boolean(flags.force) : true
    printJson(await apiRequest(endpoint, 'POST', '/plugins/check', { force }))
    return
  }

  if (sub === 'update') {
    const target = String(positionals[2] || flags.target || 'all').trim()
    const delaySecEnv = Number(process.env.WORKMATE_DETACHED_DELAY_SEC || 0)
    if (Number.isFinite(delaySecEnv) && delaySecEnv > 0) {
      await sleepMs(delaySecEnv * 1000)
    }

    if (flags.detached) {
      const dataDir = resolveDataDir(flags['data-dir'])
      const logDir = join(dataDir, 'logs')
      mkdirSync(logDir, { recursive: true })
      const logPath = join(logDir, `plugin-update-${Date.now()}.log`)
      const delaySec = flags.delay !== undefined ? Math.max(1, Number(flags.delay) || 6) : 6
      const forwarded = ['plugin', 'update', target, '--allow-in-session']
      if (flags.version) forwarded.push('--version', String(flags.version))
      if (flags.timeout !== undefined) forwarded.push('--timeout', String(flags.timeout))
      if (flags.force) forwarded.push('--force')
      if (flags['allow-migrate-local']) forwarded.push('--allow-migrate-local')
      if (flags['allow-restart-required']) forwarded.push('--allow-restart-required')
      if (flags['data-dir']) forwarded.push('--data-dir', String(flags['data-dir']))
      if (flags['notify-bot']) forwarded.push('--notify-bot', String(flags['notify-bot']))
      if (flags['notify-chat']) forwarded.push('--notify-chat', String(flags['notify-chat']))

      const childEnv = { ...process.env, WORKMATE_DETACHED_DELAY_SEC: String(delaySec) }
      delete childEnv.DSH_SESSION_ID
      delete childEnv.DSH_IN_AGENT_SESSION
      delete childEnv.ANTIGRAVITY_CONVERSATION_ID
      const outFd = openSync(logPath, 'a')
      const child = spawn(process.execPath, [process.argv[1], ...forwarded], {
        detached: true,
        stdio: ['ignore', outFd, outFd],
        env: childEnv,
      })
      child.unref()
      printJson({
        ok: true,
        detached: true,
        pid: child.pid,
        target,
        delaySec,
        logPath,
        message: `已派发后台免重启热更新进程（延迟 ${delaySec}s 启动）`,
      })
      return
    }

    const inAgentSession = Boolean(
      process.env.DSH_SESSION_ID ||
        process.env.DSH_IN_AGENT_SESSION ||
        process.env.ANTIGRAVITY_CONVERSATION_ID,
    )
    const normalizedTarget = target.toLowerCase()
    const isSeamlessTarget =
      normalizedTarget === 'workmate' ||
      normalizedTarget === '@harryzhz/workmate' ||
      normalizedTarget === 'bridge'
    if (inAgentSession && !flags['allow-in-session'] && !isSeamlessTarget) {
      throw new Error(
        '拒绝在活跃 Agent 会话内直接热更新插件；请使用 --detached 派发后台热更新，或明确指定 `workmate plugin update workmate`（支持无损热更新）。',
      )
    }

    const operatorToken = loadOperatorToken(flags, endpoint)
    const headers = { 'x-workmate-operator': operatorToken }
    const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 90
    const drainTimeoutMs = Number.isFinite(timeoutSec) ? Math.max(0, timeoutSec * 1000) : 90_000

    const accepted = await apiRequest(
      endpoint,
      'POST',
      '/plugins/update',
      {
        target,
        ...(flags.version ? { version: String(flags.version).trim() } : {}),
        drainTimeoutMs,
        force: Boolean(flags.force),
        allowMigrateLocal: Boolean(flags['allow-migrate-local']),
        allowRestartRequired: Boolean(flags['allow-restart-required']),
      },
      headers,
    )

    if (flags['no-wait']) {
      printJson(accepted)
      return
    }

    const op = await pollPluginUpdateOperation(
      endpoint,
      accepted.operation.operationId,
      headers,
      drainTimeoutMs + 180_000,
    )
    const ok = op.status === 'succeeded'

    const notifyBot = flags['notify-bot'] ? String(flags['notify-bot']).trim() : ''
    const notifyChat = flags['notify-chat'] ? String(flags['notify-chat']).trim() : ''
    if (notifyBot && notifyChat) {
      const itemsText = (op.items || [])
        .map(
          (item) =>
            `- **${item.displayName}** (\`${item.packageName}\`)：${item.fromVersion ? `v${item.fromVersion}` : '未安装'} → v${item.toVersion}（${item.status === 'succeeded' ? (item.hotReloaded ? '已免重启热重载' : '需重启生效') : item.status === 'rolled_back' ? '安装失败已自动回滚' : '失败'}）`,
        )
        .join('\n')
      const text = [
        ok ? '✅ **WorkMate 热更新完成**' : '⚠️ **WorkMate 热更新未完成**',
        '',
        op.message || '',
        itemsText ? `\n${itemsText}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      await apiRequest(endpoint, 'POST', '/agent/send', {
        botId: notifyBot,
        chatId: notifyChat,
        replyInThread: false,
        title: ok ? 'WorkMate 热更新完成' : 'WorkMate 热更新告警',
        text,
      }).catch(() => {})
    }

    printJson({ ok, operation: op })
    if (!ok) {
      process.exitCode = 1
    }
    return
  }

  if (sub === 'force-drain') {
    const operatorToken = loadOperatorToken(flags, endpoint)
    const operationId = String(positionals[2] || flags['operation-id'] || '').trim()
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/plugins/update/force',
        operationId ? { operationId } : {},
        { 'x-workmate-operator': operatorToken },
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(
    '用法：workmate plugin status [--check] | check [--force] | update [workmate|all] [--version <vX.Y.Z>] [--detached] | force-drain [operationId]',
  )
}

function handleWorktreeCommand(positionals, flags) {
  const sub = positionals[1] ?? 'list'
  const repoCwd = resolve(String(flags.cwd || process.cwd()))
  let repoRoot = ''
  try {
    repoRoot = execFileSync('git', ['-C', repoCwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    throw new Error(`当前目录不在 Git 仓库中：${repoCwd}`)
  }

  if (sub === 'list') {
    const raw = execFileSync('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const worktrees = []
    let current = null
    for (const line of raw.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (current) worktrees.push(current)
        current = { path: line.slice(9).trim() }
      } else if (current && line.startsWith('branch ')) {
        current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
      } else if (current && line.startsWith('HEAD ')) {
        current.head = line.slice(5).trim()
      }
    }
    if (current) worktrees.push(current)
    printJson({ ok: true, repoRoot, worktrees })
    return
  }

  if (sub === 'create') {
    const rawSlug = String(positionals[2] || '').trim()
    const slug = rawSlug.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    if (!slug) {
      throw new Error('用法：workmate worktree create <slug> [--prefix agent/] [--base HEAD]')
    }
    const rawPrefix = flags.prefix !== undefined ? String(flags.prefix).trim() : 'agent/'
    const branchPrefix = rawPrefix ? (rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`) : ''
    const branch = `${branchPrefix}${slug}`
    const baseRef = String(flags.base || 'HEAD').trim()
    const worktreesRoot = ensureSelfIgnoredDir(join(repoRoot, '.worktrees'))
    const worktreePath = join(worktreesRoot, slug)
    if (existsSync(worktreePath)) {
      throw new Error(`Worktree 目录已存在：${worktreePath}`)
    }
    try {
      execFileSync(
        'git',
        ['-C', repoRoot, 'worktree', 'add', '-b', branch, worktreePath, baseRef],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr).trim() : ''
      throw new Error(stderr || (err instanceof Error ? err.message : String(err)))
    }
    printJson({ ok: true, repoRoot, worktreePath, branch, base: baseRef })
    return
  }

  throw new Error(`未知的 worktree 子命令 "${sub}"（支持 create | list）`)
}

async function handleMemoryCommand(endpoint, positionals, flags, sessionId, adminHeaders) {
  const sub = positionals[1] ?? 'list'

  if (sub === 'facets') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/memory/facets${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'list' || sub === 'search') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.scope) params.set('scope', String(flags.scope))
    if (flags['scope-id']) params.set('scopeId', String(flags['scope-id']))
    if (flags.type) params.set('type', String(flags.type))
    if (flags.status) params.set('status', String(flags.status))
    if (flags.limit) params.set('limit', String(flags.limit))
    if (sub === 'search') {
      const q = positionals.slice(2).join(' ').trim() || String(flags.query || flags.q || '').trim()
      if (!q) throw new Error('用法：workmate memory search "<关键词>" [--bot <botId>]')
      params.set('q', q)
    } else if (flags.query || flags.q) {
      params.set('q', String(flags.query || flags.q).trim())
    }
    printJson(await apiRequest(endpoint, 'GET', `/memory?${params.toString()}`))
    return
  }

  if (sub === 'get') {
    const memoryId = positionals[2]
    if (!memoryId) throw new Error('用法：workmate memory get <memoryId>')
    printJson(await apiRequest(endpoint, 'GET', `/memory/${encodeURIComponent(memoryId)}`))
    return
  }

  if (sub === 'upsert') {
    const type = String(flags.type || '').trim()
    const title = String(flags.title || '').trim()
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content
        ? String(flags.content).trim()
        : (await readPipedStdin()).trim()
    if (!type || !title || !content) {
      throw new Error(
        '用法：workmate memory upsert --type <feedback|user|project|reference> --title <标题> (--content <正文> | --content-file <路径>)',
      )
    }
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.scope ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.tags ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence ? { confidence: String(flags.confidence) } : {}),
      ...(flags.supersedes ? { supersedesId: String(flags.supersedes) } : {}),
      ...(flags.reason ? { supersedeReason: String(flags.reason) } : {}),
      ...(flags.pin ? { pinned: true } : {}),
      type,
      title,
      content,
    }
    printJson(await apiRequest(endpoint, 'POST', '/memory', payload))
    return
  }

  if (sub === 'supersede') {
    const memoryId = positionals[2]
    const reason = String(flags.reason || '').trim()
    if (!memoryId || !reason) {
      throw new Error(
        '用法：workmate memory supersede <memoryId> --reason <原因> [--type <type> --title <标题> --content <正文>]',
      )
    }
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content
        ? String(flags.content).trim()
        : undefined
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      reason,
      ...(flags.type ? { type: String(flags.type) } : {}),
      ...(flags.title ? { title: String(flags.title) } : {}),
      ...(content ? { content } : {}),
      ...(flags.scope ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.tags ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence ? { confidence: String(flags.confidence) } : {}),
      ...(flags.pin ? { pinned: true } : {}),
    }
    printJson(
      await apiRequest(endpoint, 'POST', `/memory/${encodeURIComponent(memoryId)}/supersede`, payload),
    )
    return
  }

  if (sub === 'verify') {
    const ids = positionals
      .slice(2)
      .flatMap((token) => String(token).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
    if (ids.length === 0) {
      throw new Error('用法：workmate memory verify <memoryId> [<memoryId2> ...] [--bot <botId>]')
    }
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ids,
    }
    printJson(await apiRequest(endpoint, 'POST', '/memory/verify', payload))
    return
  }

  if (sub === 'update') {
    const memoryId = positionals[2]
    if (!memoryId) {
      throw new Error(
        '用法：workmate memory update <memoryId> [--title <标题>] [--content <正文> | --content-file <路径>] [--type ...] [--scope ...] [--tags a,b] [--confidence high|medium] [--status ...] [--pin|--unpin]',
      )
    }
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content !== undefined
        ? String(flags.content).trim()
        : undefined
    const payload = {
      ...(flags.scope !== undefined ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] !== undefined ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.type !== undefined ? { type: String(flags.type) } : {}),
      ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(flags.tags !== undefined ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence !== undefined ? { confidence: String(flags.confidence) } : {}),
      ...(flags.status !== undefined ? { status: String(flags.status) } : {}),
      ...(flags.pin ? { pinned: true } : flags.unpin ? { pinned: false } : {}),
    }
    if (Object.keys(payload).length === 0) {
      throw new Error('请至少提供一个要修改的字段')
    }
    printJson(await apiRequest(endpoint, 'PUT', `/memory/${encodeURIComponent(memoryId)}`, payload))
    return
  }

  if (sub === 'forget' || sub === 'archive' || sub === 'delete') {
    const memoryId = positionals[2]
    if (!memoryId) throw new Error('用法：workmate memory forget|delete <memoryId> [--reason <原因>] [--hard]')
    const hard = sub === 'delete' && Boolean(flags.hard)
    const params = new URLSearchParams()
    if (hard) params.set('hard', '1')
    else if (flags.reason) params.set('reason', String(flags.reason))
    const qs = params.toString()
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/memory/${encodeURIComponent(memoryId)}${qs ? `?${qs}` : ''}`,
        undefined,
        hard ? adminHeaders() : undefined,
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(
    `未知的 memory 子命令 "${sub}"（支持 list | search | get | facets | upsert | update | supersede | verify | forget | delete）`,
  )
}

async function handleReminderCommand(
  endpoint,
  positionals,
  flags,
  sessionId,
  optionalOperatorHeaders,
) {
  const sub = positionals[1] ?? 'list'
  if (sub === 'list') {
    const status = String(flags.status || 'active').trim()
    const data = await apiRequest(
      endpoint,
      'GET',
      `/reminders?status=${encodeURIComponent(status)}`,
    )
    printJson(data)
    return
  }

  if (sub === 'create') {
    const title = String(flags.title || '').trim()
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8').trim()
      : flags.prompt
        ? String(flags.prompt).trim()
        : (await readPipedStdin()).trim()
    if (!title || !prompt) {
      throw new Error(
        '用法：workmate reminder create --title <标题> (--at "<YYYY-MM-DD HH:mm>" | --after <秒>) (--prompt <文本> | --prompt-file <路径>)',
      )
    }
    const mentions = parseMentions(flags.mention)
    const ccMentions = parseMentions(flags.cc)
    const worktree =
      flags.worktree && flags.branch
        ? {
            worktreePath: resolve(String(flags.worktree)),
            branch: String(flags.branch).trim(),
            ...(flags.pr ? { prUrl: String(flags.pr).trim() } : {}),
          }
        : undefined
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      ...(flags.user ? { userOpenId: String(flags.user) } : {}),
      ...(flags['reply-to'] ? { replyToMessageId: String(flags['reply-to']) } : {}),
      ...(flags.mode ? { deliveryMode: String(flags.mode) } : {}),
      ...(flags.kind ? { kind: String(flags.kind).trim() } : {}),
      ...(flags.cwd ? { workingDir: resolve(String(flags.cwd)) } : {}),
      ...(flags.reason ? { reason: String(flags.reason).trim() } : {}),
      ...(flags.urgency ? { urgency: String(flags.urgency).trim() } : {}),
      ...(flags.at ? { at: String(flags.at).trim() } : {}),
      ...(flags.after !== undefined ? { afterSeconds: Number(flags.after) } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(ccMentions.length > 0 ? { ccMentions } : {}),
      ...(worktree ? { worktree } : {}),
      title,
      prompt,
    }
    const data = await apiRequest(endpoint, 'POST', '/reminders', payload)
    printJson(data)
    return
  }

  if (sub === 'update') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error('用法：workmate reminder update <reminderId> [--title ...] [--at ...] [--prompt ...] [--mention ...] [--cc ...]')
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8').trim()
      : flags.prompt !== undefined
        ? String(flags.prompt).trim()
        : undefined
    const mentions = flags.mention !== undefined ? parseMentions(flags.mention) : undefined
    const ccMentions = flags.cc !== undefined ? parseMentions(flags.cc) : undefined
    const data = await apiRequest(
      endpoint,
      'PUT',
      `/reminders/${encodeURIComponent(reminderId)}`,
      {
        ...(sessionId ? { sessionId } : {}),
        ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
        ...(flags.at !== undefined ? { at: String(flags.at) } : {}),
        ...(flags.reason !== undefined ? { reason: String(flags.reason) } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(mentions !== undefined ? { mentions } : {}),
        ...(ccMentions !== undefined ? { ccMentions } : {}),
      },
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }

  if (sub === 'cancel' || sub === 'run') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error(`用法：workmate reminder ${sub} <reminderId>`)
    const data = await apiRequest(
      endpoint,
      'POST',
      `/reminders/${encodeURIComponent(reminderId)}/${sub}`,
      undefined,
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }

  if (sub === 'delete') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error('用法：workmate reminder delete <reminderId>')
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/reminders/${encodeURIComponent(reminderId)}`,
        undefined,
        optionalOperatorHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(`未知的 reminder 子命令 "${sub}"（支持 list | create | update | cancel | run | delete）`)
}

async function handleScheduleCommand(
  endpoint,
  positionals,
  flags,
  sessionId,
  adminHeaders,
  optionalOperatorHeaders,
  hasHostOperatorToken,
) {
  const sub = positionals[1] ?? 'list'
  const useConsoleAdmin = Boolean(flags.admin) || hasHostOperatorToken
  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/schedules'))
    return
  }
  if (sub === 'history') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule history <scheduleId> [--limit <n>] [--before <cursor>]')
    const params = new URLSearchParams()
    if (flags.limit) params.set('limit', String(flags.limit))
    if (flags.before) params.set('before', String(flags.before))
    const qs = params.toString()
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/schedules/${encodeURIComponent(scheduleId)}/history${qs ? `?${qs}` : ''}`,
      ),
    )
    return
  }
  if (sub === 'clear-ended') {
    printJson(
      await apiRequest(endpoint, 'POST', '/schedules/clear-ended', undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }
  if (sub === 'unbind') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule unbind <scheduleId>')
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/schedules/${encodeURIComponent(scheduleId)}`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }
  if (sub === 'create') {
    const title = String(flags.title || '').trim()
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8')
      : String(flags.prompt || '').trim()
    if (!title || !prompt) {
      throw new Error('用法：workmate schedule create --title <标题> (--prompt <文本> | --prompt-file <路径>) ...')
    }
    const timing = buildScheduleTiming(flags)
    const runAs = typeof flags['run-as'] === 'string' ? flags['run-as'].trim() : ''
    if (useConsoleAdmin) {
      const botId = flags.bot ? String(flags.bot).trim() : ''
      const chatId = flags.chat ? String(flags.chat).trim() : ''
      const hasTargets = Boolean(botId && chatId)
      const binding =
        hasTargets || runAs
          ? {
              enabled: hasTargets,
              targets: hasTargets ? [{ botId, chatId }] : [],
              deliveryMode: String(flags.mode || 'chat'),
              notifyOn: String(flags.notify || 'non_empty'),
              ...(flags.intermediate ? { sendIntermediateMessages: true } : {}),
              ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
              ...(runAs ? { runAsUnionId: runAs } : {}),
            }
          : undefined
      const data = await apiRequest(
        endpoint,
        'POST',
        '/schedules',
        {
          title,
          prompt,
          timing,
          ...(flags.once ? { targetKind: 'new_once' } : {}),
          ...(flags.cwd ? { cwd: String(flags.cwd) } : {}),
          ...(flags.preset ? { agentPreset: String(flags.preset) } : {}),
          ...(binding ? { binding } : {}),
        },
        adminHeaders(),
        { retryOnReload: false },
      )
      printJson(data)
      return
    }
    const data = await apiRequest(endpoint, 'POST', '/agent/schedules', {
      ...(sessionId ? { sessionId } : {}),
      title,
      prompt,
      timing,
      ...(flags.cwd ? { cwd: String(flags.cwd) } : {}),
      ...(flags.preset ? { agentPreset: String(flags.preset) } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      ...(flags.mode ? { deliveryMode: String(flags.mode) } : {}),
      ...(flags.notify ? { notifyOn: String(flags.notify) } : {}),
      ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
      ...(runAs ? { runAsUnionId: runAs } : {}),
    })
    printJson(data)
    return
  }
  if (sub === 'update') {
    const scheduleId = positionals[2]
    if (!scheduleId) {
      throw new Error(
        '用法：workmate schedule update <scheduleId> [--title <标题>] [--prompt <文本> | --prompt-file <路径>] [--daily <HH:MM> | --weekly <1,2..@HH:MM> | --cron <表达式> | --every <秒> | --after <秒>] [--tz Asia/Shanghai] [--cwd <目录>] [--preset <id>] [--pause | --resume]',
      )
    }
    if (flags.pause && flags.resume) {
      throw new Error('--pause 与 --resume 不能同时使用')
    }
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8')
      : flags.prompt !== undefined
        ? String(flags.prompt)
        : undefined
    const timing = buildScheduleTiming(flags, { optional: true })
    const payload = {
      ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(timing !== undefined ? { timing } : {}),
      ...(flags.cwd !== undefined ? { cwd: String(flags.cwd) } : {}),
      ...(flags.preset !== undefined ? { agentPreset: String(flags.preset) } : {}),
      ...(flags.pause ? { active: false } : {}),
      ...(flags.resume ? { active: true } : {}),
    }
    if (Object.keys(payload).length === 0) {
      throw new Error('请至少指定一个要更新的字段（--title、--prompt、--daily/--weekly/--cron、--cwd、--preset、--pause 或 --resume）')
    }
    const data = useConsoleAdmin
      ? await apiRequest(
          endpoint,
          'PATCH',
          `/schedules/${encodeURIComponent(scheduleId)}/rule`,
          payload,
          adminHeaders(),
          { retryOnReload: false },
        )
      : await apiRequest(
          endpoint,
          'PATCH',
          `/agent/schedules/${encodeURIComponent(scheduleId)}`,
          payload,
        )
    printJson(data)
    return
  }
  if (sub === 'delete') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule delete <scheduleId>')
    printJson(
      useConsoleAdmin
        ? await apiRequest(
            endpoint,
            'DELETE',
            `/schedules/${encodeURIComponent(scheduleId)}/task`,
            undefined,
            adminHeaders(),
            { retryOnReload: false },
          )
        : await apiRequest(endpoint, 'DELETE', `/agent/schedules/${encodeURIComponent(scheduleId)}`),
    )
    return
  }
  if (sub === 'bind') {
    const scheduleId = positionals[2]
    const botId = String(flags.bot || '').trim()
    const chatId = String(flags.chat || '').trim()
    const runAs = typeof flags['run-as'] === 'string' ? flags['run-as'].trim() : undefined
    if (!scheduleId || !botId || !chatId) {
      throw new Error(
        '用法：workmate schedule bind <scheduleId> --bot <botId> --chat <chatId> [--run-as <unionId|slug|auto>]',
      )
    }
    const data = await apiRequest(
      endpoint,
      'PUT',
      `/schedules/${encodeURIComponent(scheduleId)}`,
      {
        enabled: true,
        targets: [{ botId, chatId }],
        deliveryMode: String(flags.mode || 'chat'),
        notifyOn: String(flags.notify || 'non_empty'),
        ...(flags.intermediate ? { sendIntermediateMessages: true } : {}),
        ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
        ...(runAs !== undefined ? { runAsUnionId: runAs } : {}),
      },
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }
  if (sub === 'run') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule run <scheduleId>')
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/schedules/${encodeURIComponent(scheduleId)}/run`,
        undefined,
        optionalOperatorHeaders(),
      ),
    )
    return
  }
  throw new Error(
    `未知的 schedule 子命令 "${sub}"（支持 list | create | update | delete | bind | unbind | run | history | clear-ended）`,
  )
}

export async function runWorkmateHelperCli(rawArgv = process.argv.slice(2)) {
  const { positionals, flags } = parseCliArgs(rawArgv)
  const cmd = positionals[0]
  if (!cmd || cmd === 'help' || (flags.help && !SUBCOMMAND_HELP_DOMAINS.has(cmd))) {
    process.stdout.write(HELP)
    return
  }

  // Domain help works offline without requiring a running WorkMate instance.
  if (SUBCOMMAND_HELP_DOMAINS.has(cmd) && (flags.help || positionals[1] === 'help')) {
    const helpArgs = {
      endpoint: null,
      positionals: [cmd, 'help'],
      flags: { ...flags, help: true },
      inAgentSession: false,
      apiRequest,
      adminHeaders: () => undefined,
      loadOperatorHeaders: () => ({}),
      printJson,
      readPipedStdin,
    }
    if (cmd === 'bot') return handleBotCommand(helpArgs)
    if (cmd === 'group') return handleGroupCommand(helpArgs)
    if (cmd === 'auth') return handleAuthCommand(helpArgs)
    if (cmd === 'identity') return handleIdentityCommand(helpArgs)
    if (cmd === 'runtime') return handleRuntimeCommand(helpArgs)
    if (cmd === 'session') return handleSessionCommand(helpArgs)
    if (cmd === 'ops') return handleOpsCommand(helpArgs)
    if (cmd === 'template') return handleTemplateCommand(helpArgs)
    if (cmd === 'prompt') return handlePromptCommand(helpArgs)
  }

  if (cmd === 'workday') {
    const rawDate = positionals[1] ?? (typeof flags.date === 'string' ? flags.date : undefined)
    const info = inspectWorkday(rawDate)
    const nextDate = nextWorkday(rawDate)
    const nextInfo = inspectWorkday(nextDate)
    printJson({
      ok: true,
      ...info,
      description: describeWorkdayReason(info),
      nextWorkday: formatLocalDateKey(nextDate),
      nextWorkdayInfo: {
        ...nextInfo,
        description: describeWorkdayReason(nextInfo),
      },
      ...(flags.next ? { targetWorkday: info.isWorkday ? info.date : formatLocalDateKey(nextDate) } : {}),
    })
    return
  }

  if (cmd === 'worktree') {
    handleWorktreeCommand(positionals, flags)
    return
  }

  if (cmd === 'db') {
    const sub = positionals[1] ?? 'status'
    const result = runDbCliCommand(sub, flags)
    printJson(result)
    if (!result.ok) {
      process.exitCode = 1
    }
    return
  }

  if (cmd === 'doctor') {
    const dataDir = resolveDataDir(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined)
    const offline = runOfflineDoctor(dataDir)
    let live = null
    let liveError = null
    try {
      const endpoint = loadEndpointConfig()
      live = await apiRequest(endpoint, 'GET', '/diagnostics')
    } catch (err) {
      liveError = err instanceof Error ? err.message : String(err)
    }
    const overallOk = offline.ok && (live ? Boolean(live.ok) : true)
    printJson({
      ok: overallOk,
      offline,
      ...(live ? { live } : { liveUnavailableReason: liveError }),
    })
    if (!overallOk) {
      process.exitCode = 1
    }
    return
  }

  const endpoint = loadEndpointConfig()
  const explicitFlagSessionId = flags.session ? String(flags.session).trim() : ''
  const envDshSessionId = String(process.env.DSH_SESSION_ID || '').trim()
  const ambientEnvKeys =
    Array.isArray(endpoint.ambientSessionEnvKeys) && endpoint.ambientSessionEnvKeys.length > 0
      ? endpoint.ambientSessionEnvKeys.filter((k) => typeof k === 'string' && k.trim().length > 0)
      : ['ANTIGRAVITY_CONVERSATION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID']
  let envExternalSessionId = ''
  for (const key of ambientEnvKeys) {
    const candidate = String(process.env[key] || '').trim()
    if (candidate) {
      envExternalSessionId = candidate
      break
    }
  }
  const sessionId =
    explicitFlagSessionId ||
    envDshSessionId ||
    (envExternalSessionId ? `ext:${envExternalSessionId}` : undefined)
  // Forward canonical/ext session ID and ambient external conversation ID on every CLI HTTP
  // call so server-side scope checks and hijack detection apply uniformly across all subcommands.
  const reqHeaders = {
    ...(sessionId ? { 'x-workmate-session-id': sessionId } : {}),
    ...(!explicitFlagSessionId && envExternalSessionId
      ? { 'x-workmate-external-session-id': envExternalSessionId }
      : {}),
  }
  defaultRequestHeaders = Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined
  const qSession = sessionId ? `sessionId=${encodeURIComponent(sessionId)}` : ''
  const inAgentSession = Boolean(
    process.env.DSH_SESSION_ID ||
      process.env.DSH_IN_AGENT_SESSION ||
      envExternalSessionId,
  )
  const isHostTerminal = !inAgentSession && !sessionId
  const loadOperatorHeaders = () => ({ 'x-workmate-operator': loadOperatorToken(flags, endpoint) })
  const optionalOperatorHeaders = () => {
    if (!isHostTerminal) return undefined
    const token = tryLoadOperatorToken(flags, endpoint)
    return token ? { 'x-workmate-operator': token } : undefined
  }
  const hasHostOperatorToken = isHostTerminal && Boolean(tryLoadOperatorToken(flags, endpoint))
  const adminHeaders = () => (isHostTerminal ? loadOperatorHeaders() : undefined)

  if (cmd === 'bot') {
    await handleBotCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'group') {
    await handleGroupCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'auth') {
    await handleAuthCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'identity') {
    await handleIdentityCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'runtime') {
    await handleRuntimeCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'session') {
    await handleSessionCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'ops') {
    await handleOpsCommand({
      endpoint,
      positionals,
      flags,
      inAgentSession,
      apiRequest,
      adminHeaders,
      loadOperatorHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'template') {
    await handleTemplateCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'prompt') {
    await handlePromptCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'lifecycle') {
    const sub = positionals[1] || 'status'
    if (sub === 'status') {
      printJson(await apiRequest(endpoint, 'GET', '/lifecycle/status'))
      return
    }
    if (sub === 'drain' || sub === 'resume-intake') {
      if (inAgentSession && !flags['allow-in-session']) {
        throw new Error(
          '拒绝在 Agent 会话内直接变更桥接排空状态；请在宿主机运维终端执行（或在明确需要时传 --allow-in-session）。',
        )
      }
      const operatorToken = loadOperatorToken(flags, endpoint)
      const headers = { 'x-workmate-operator': operatorToken }
      if (sub === 'drain') {
        const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 120
        const timeoutMs = Number.isFinite(timeoutSec) ? Math.max(0, timeoutSec * 1000) : 120_000
        const result = await apiRequest(
          endpoint,
          'POST',
          '/lifecycle/drain',
          {
            wait: Boolean(flags.wait),
            timeoutMs,
            ...(flags.reason ? { reason: String(flags.reason) } : {}),
          },
          headers,
        )
        printJson(result)
        if (flags.wait && !result.drained) {
          process.exitCode = 2
        }
        return
      }
      printJson(await apiRequest(endpoint, 'POST', '/lifecycle/resume-intake', {}, headers))
      return
    }
    throw new Error(
      '用法：workmate lifecycle status | drain [--wait] [--timeout <秒>] [--reason <原因>] | resume-intake',
    )
  }

  if (cmd === 'plugin') {
    await handlePluginCommand(endpoint, positionals, flags)
    return
  }

  if (cmd === 'context') {
    printJson(await apiRequest(endpoint, 'GET', `/agent/context${qSession ? `?${qSession}` : ''}`))
    return
  }

  if (cmd === 'bots') {
    const ctxData = await apiRequest(endpoint, 'GET', '/agent/context')
    printJson({ ok: true, bots: ctxData.bots })
    return
  }

  if (cmd === 'chats') {
    const q = flags.bot ? `?botId=${encodeURIComponent(String(flags.bot))}` : ''
    const data = await apiRequest(endpoint, 'GET', `/groups${q}`)
    printJson({
      ok: true,
      chats: (data.groups || []).map((g) => ({
        botId: g.botId,
        botName: g.botName,
        chatId: g.chatId,
        chatName: g.chatName,
        workspaceName: g.effectiveWorkspaceName,
        workingDir: g.effectiveWorkingDir,
        listenerEnabled: Boolean(g.config?.listener?.enabled),
      })),
    })
    return
  }

  if (cmd === 'members') {
    let botId = flags.bot ? String(flags.bot).trim() : ''
    let chatId = flags.chat ? String(flags.chat).trim() : ''
    const query = String(flags.query ?? positionals.slice(1).join(' ')).trim()
    if (!botId || !chatId) {
      const ctxData = await apiRequest(
        endpoint,
        'GET',
        `/agent/context${qSession ? `?${qSession}` : ''}`,
      )
      botId = botId || ctxData.botId || ''
      chatId = chatId || ctxData.chatId || ''
    }
    if (!botId || !chatId) {
      throw new Error('请通过 --bot <botId> --chat <chatId> 指定目标群，或在已绑定飞书会话内运行')
    }
    const params = new URLSearchParams({ includeAvatars: '0' })
    if (query) params.set('q', query)
    const data = await apiRequest(
      endpoint,
      'GET',
      `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}/members?${params.toString()}`,
    )
    const members = (data.members || []).map((m) => ({
      openId: m.openId,
      name: m.name,
      memberType: m.memberType,
      ...(m.email ? { email: m.email } : {}),
      ...(m.larkAppId ? { larkAppId: m.larkAppId } : {}),
    }))
    printJson({ ok: true, botId, chatId, ...(query ? { query } : {}), members })
    return
  }

  if (cmd === 'users') {
    const sub = positionals[1]
    const query = positionals.slice(2).join(' ').trim()
    if (sub !== 'search') {
      throw new Error('用法：workmate users search <关键词> [--bot <botId>]')
    }
    let botId = flags.bot ? String(flags.bot).trim() : ''
    if (!botId) {
      const ctxData = await apiRequest(
        endpoint,
        'GET',
        `/agent/context${qSession ? `?${qSession}` : ''}`,
      )
      botId = ctxData.botId || ''
    }
    if (!botId) throw new Error('未找到可用智能体，请使用 --bot <botId> 指定')
    const data = await apiRequest(
      endpoint,
      'GET',
      `/bots/${encodeURIComponent(botId)}/users/search?q=${encodeURIComponent(query)}`,
    )
    printJson({ ok: true, botId, users: data.users })
    return
  }

  if (cmd === 'silence') {
    const reason = String(flags.reason ?? positionals.slice(1).join(' ')).trim() || undefined
    const force = Boolean(flags.force)
    printJson(
      await apiRequest(endpoint, 'POST', '/agent/silence', {
        ...(sessionId ? { sessionId } : {}),
        ...(reason ? { reason } : {}),
        ...(force ? { force: true } : {}),
      }),
    )
    return
  }

  if (cmd === 'approval') {
    const sub = positionals[1] || 'list'
    if (sub === 'list') {
      printJson(await apiRequest(endpoint, 'GET', '/approvals'))
      return
    }
    if (sub === 'request') {
      const toolName = String(flags.tool ?? positionals[2] ?? '').trim()
      if (!toolName) {
        throw new Error(
          '用法：workmate approval request --tool <工具或操作名> [--reason <说明>] [--timeout <秒>] [--session <id>]',
        )
      }
      const reason = String(flags.reason ?? positionals.slice(3).join(' ')).trim() || undefined
      let timeoutMs
      if (flags.timeout !== undefined) {
        const secs = Number(flags.timeout)
        if (!Number.isFinite(secs) || secs <= 0) {
          throw new Error('--timeout 必须是大于 0 的秒数')
        }
        timeoutMs = Math.round(secs * 1000)
      }
      const data = await apiRequest(
        endpoint,
        'POST',
        '/agent/approval/request',
        {
          ...(sessionId ? { sessionId } : {}),
          toolName,
          ...(reason ? { reason } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        undefined,
        { retryOnReload: false },
      )
      printJson(data)
      if (!data.approved) {
        process.exitCode = 2
      }
      return
    }
    throw new Error('用法：workmate approval <request|list>')
  }

  if (cmd === 'ask') {
    const sub = positionals[1]
    if (sub === 'list') {
      printJson(await apiRequest(endpoint, 'GET', '/questions'))
      return
    }
    let questions
    if (flags['questions-file']) {
      questions = JSON.parse(readFileSync(resolve(String(flags['questions-file'])), 'utf8'))
    } else if (flags['questions-json']) {
      questions = JSON.parse(String(flags['questions-json']))
    } else {
      const qText = String(flags.question ?? positionals.slice(1).join(' ')).trim()
      if (!qText) {
        throw new Error(
          '用法：workmate ask --question <问题> [--option <选项> ...] [--multi-select] [--timeout <秒>] 或 workmate ask --questions-json <JSON>',
        )
      }
      const rawOpts = Array.isArray(flags.option) ? flags.option : []
      const options = rawOpts
        .map((raw) => {
          const str = String(raw).trim()
          if (!str) return null
          const sep = str.indexOf('::')
          if (sep >= 0) {
            const label = str.slice(0, sep).trim()
            const description = str.slice(sep + 2).trim()
            return label ? { label, ...(description ? { description } : {}) } : null
          }
          return { label: str }
        })
        .filter(Boolean)
      questions = [
        {
          id: 'q1',
          question: qText,
          ...(flags.header ? { header: String(flags.header).trim() } : {}),
          ...(flags.detail ? { detail: String(flags.detail).trim() } : {}),
          ...(options.length > 0 ? { options } : {}),
          ...(flags['multi-select'] ? { multiSelect: true } : {}),
        },
      ]
    }
    let timeoutMs
    if (flags.timeout !== undefined) {
      const secs = Number(flags.timeout)
      if (!Number.isFinite(secs) || secs <= 0) {
        throw new Error('--timeout 必须是大于 0 的秒数')
      }
      timeoutMs = Math.round(secs * 1000)
    }
    const data = await apiRequest(
      endpoint,
      'POST',
      '/agent/ask-user',
      {
        ...(sessionId ? { sessionId } : {}),
        questions,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      undefined,
      { retryOnReload: false },
    )
    printJson(data)
    if (data.status !== 'answered' && data.status !== 'skipped') {
      process.exitCode = 2
    }
    return
  }

  if (cmd === 'send') {
    let text = ''
    if (flags['content-file']) {
      text = readFileSync(resolve(String(flags['content-file'])), 'utf8')
    } else if (positionals.length > 1) {
      text = positionals.slice(1).join(' ')
    } else {
      text = await readPipedStdin()
    }

    let card
    if (flags['card-file']) {
      card = JSON.parse(readFileSync(resolve(String(flags['card-file'])), 'utf8'))
    } else if (flags['card-json']) {
      card = JSON.parse(String(flags['card-json']))
    }
    if (card && typeof card === 'object' && card.card && typeof card.card === 'object') {
      card = card.card
    }

    const imageMode = flags['image-mode'] ? String(flags['image-mode']) : undefined
    const images = (flags.image || []).map((p) => {
      const abs = resolve(String(p))
      return {
        fileName: basename(abs),
        dataBase64: readFileSync(abs).toString('base64'),
        ...(imageMode ? { mode: imageMode } : {}),
      }
    })

    const files = (flags.file || []).map((p) => {
      const abs = resolve(String(p))
      return {
        fileName: basename(abs),
        dataBase64: readFileSync(abs).toString('base64'),
      }
    })

    const mentions = parseMentions(flags.mention)
    const topLevel = Boolean(flags['top-level'])
    const payload = {
      ...(sessionId && !topLevel ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      ...(flags.user ? { userOpenId: String(flags.user) } : {}),
      ...(flags['reply-to'] ? { replyToMessageId: String(flags['reply-to']) } : {}),
      ...(flags.thread ? { replyInThread: true } : topLevel ? { replyInThread: false } : {}),
      ...(flags.title ? { title: String(flags.title) } : {}),
      ...(text ? { text } : {}),
      ...(flags['text-only'] ? { textOnly: true } : {}),
      ...(card ? { card } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
    }

    if (topLevel && (!payload.chatId || !payload.botId) && sessionId) {
      const ctxData = await apiRequest(endpoint, 'GET', `/agent/context?${qSession}`)
      if (ctxData.bound === false && !payload.botId && !payload.chatId) {
        throw new Error(`无法解析当前会话上下文（${sessionId}），请显式指定 --bot 与 --chat`)
      }
      if (ctxData.botId && !payload.botId) payload.botId = ctxData.botId
      if (ctxData.chatId && !payload.chatId) payload.chatId = ctxData.chatId
    }

    printJson(await apiRequest(endpoint, 'POST', '/agent/send', payload))
    return
  }

  if (cmd === 'history') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.chat) params.set('chatId', String(flags.chat))
    if (flags.thread) params.set('threadId', String(flags.thread))
    if (flags.limit) params.set('limit', String(flags.limit))
    printJson(await apiRequest(endpoint, 'GET', `/agent/history?${params.toString()}`))
    return
  }

  if (cmd === 'message') {
    const messageId = positionals[1]
    if (!messageId) throw new Error('用法：workmate message <messageId> [--download-dir <dir>] [--raw]')
    const shouldDownload = !flags['no-download']
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (shouldDownload) params.set('download', '1')
    if (flags.raw) params.set('raw', '1')

    const data = await apiRequest(
      endpoint,
      'GET',
      `/agent/messages/${encodeURIComponent(messageId)}?${params.toString()}`,
    )
    const msg = { ...data.message }
    if (Array.isArray(msg.downloaded) && msg.downloaded.length > 0) {
      const outDir = flags['download-dir']
        ? resolve(String(flags['download-dir']))
        : ensureWorkspaceArtifactDir(process.cwd(), 'attachments', messageId)
      mkdirSync(outDir, { recursive: true })
      msg.attachments = msg.downloaded.map((item) => {
        const safeName = basename(item.fileName || item.key)
        const fullPath = join(outDir, safeName)
        writeFileSync(fullPath, Buffer.from(item.dataBase64, 'base64'))
        return { type: item.type, key: item.key, path: fullPath }
      })
      delete msg.downloaded
    }
    printJson({ ok: true, message: msg })
    return
  }

  if (cmd === 'peer') {
    await handlePeerCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'memory') {
    await handleMemoryCommand(endpoint, positionals, flags, sessionId, adminHeaders)
    return
  }

  if (cmd === 'reminder') {
    await handleReminderCommand(endpoint, positionals, flags, sessionId, optionalOperatorHeaders)
    return
  }

  if (cmd === 'schedule') {
    await handleScheduleCommand(
      endpoint,
      positionals,
      flags,
      sessionId,
      adminHeaders,
      optionalOperatorHeaders,
      hasHostOperatorToken,
    )
    return
  }

  throw new Error(`未知命令 "${cmd}"，运行 \`workmate --help\` 查看帮助`)
}
