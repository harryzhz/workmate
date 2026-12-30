#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveDataDir, runDbCliCommand, runOfflineDoctor } from '@workmate/workbench/db-cli'
import {
  describeWorkdayReason,
  formatLocalDateKey,
  inspectWorkday,
  nextWorkday,
} from '@workmate/channel-lark'
import { checkAppsInput } from './commands/apps-command.mjs'
import { handlePeerCommand } from './peer-command.mjs'
import { handleAuthCommand } from './commands/auth-command.mjs'
import { handleBotCommand } from './commands/bot-command.mjs'
import { resolveOfflineHelpText, validateCommandFlags } from './commands/cli-spec.mjs'
import { formatHistoryCompact } from './commands/compact-output.mjs'
import { handleFsCommand } from './commands/fs-command.mjs'
import { handleGroupCommand } from './commands/group-command.mjs'
import { handleIdentityCommand } from './commands/identity-command.mjs'
import { handleMemoryCommand } from './commands/memory-command.mjs'
import {
  handleApprovalCommand,
  handleAskCommand,
  handleDirectoryCommand,
  handleLifecycleCommand,
  handleMessageCommand,
  handleSendCommand,
} from './commands/messaging-command.mjs'
import {
  handleOpsCommand,
  handlePromptCommand,
  handleTemplateCommand,
} from './commands/ops-command.mjs'
import { handlePluginCommand } from './commands/plugin-command.mjs'
import { handleReminderCommand } from './commands/reminder-command.mjs'
import { handleRuntimeCommand } from './commands/runtime-command.mjs'
import { handleScheduleCommand } from './commands/schedule-command.mjs'
import { handleSessionCommand } from './commands/session-command.mjs'
import { handleTeamCommand } from './commands/team-command.mjs'

const HELP = `workmate — WorkMate 数字伙伴与全量控制台 CLI（零密钥暴露，自动感知当前会话上下文）

用法:
  workmate context [--session <id>]
  workmate bot <list|get|auto-create|import|create|update|set-avatar|enable|disable|toggle|reconnect|sync-profile|sync-chats|dream|delete|help>
  workmate group <list|get|sync|update|reset|collab|help>
  workmate team <list|get|create|update|delete|bind|unbind|adopt-group|preview|help>
  workmate auth <status|open-platform|user|job|help>
  workmate identity <status|enable|disable|config|me|tool|member|auth|audit|help>
  workmate runtime <list|models|concurrency|profile|help>
  workmate session <list|preview|collab|unbind|sweep|dream|triage|help>
  workmate template <list|reset|help>
  workmate prompt generate --kind <role|listener> --desc "<描述>" [选项]
  workmate fs <ls|mkdir|help> [选项]
  workmate ops <cockpit|events|observability|peer-collab|checkpoint|diagnostics|clear-split-brain|viewer|console-login|help>
  workmate bots
  workmate chats [--bot <botId>]
  workmate members [--bot <botId>] [--chat <chatId>] [--query <关键词>]
  workmate users search <query> [--bot <botId>]
  workmate send [text] [选项]
  workmate silence [--reason <原因>] [--force] [--session <id>]
  workmate approval request --tool <名称> [--reason <说明>] [--timeout <秒>] [--session <id>]
  workmate approval list
  workmate approval decide <approvalId> <allow_once|allow_session|reject>
  workmate ask --question <问题> [--header <标题>] [--detail <说明>] [--option <选项>] [--multi-select] [--required] [--timeout <秒>] [--session <id>]
  workmate ask --questions-json <JSON> | --questions-file <路径|-> [--timeout <秒>] [--session <id>]
  日常提问省略 --timeout。超时返回 pending（退出码 3），停止依赖答案的操作，不重问、不轮询。已送达的原卡仍可答，无需另发等待提醒。
  workmate ask list
  workmate ask answer <questionId> (--skip | --answers-json <JSON> | --answers-file <路径>)
  workmate peer list [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate peer status [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate peer handoff --to <伙伴名|botId|openId> --summary "<核心结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--issue <工单>] [--ref <URL>] [--context-file <[标签::]路径>] [--file <路径>] [--immediate]
  workmate peer ask --to <同机伙伴名|botId|openId> --question "<问题>" [--context "<补充上下文>"] [--doc <URL>] [--pr <URL>] [--branch <分支>] [--timeout <秒，默认120，上限600>]
    （peer ask 仅用于 1–2 分钟内单点口径确认/轻量只读查核，自动按模型能力降档并启用 6 步工具上限；多步复核、长耗时排查或需对方改代码/独立验收必须直接使用 workmate peer handoff 异步交棒）
  workmate peer stop (--to <同机伙伴名|botId|openId> | --ask-id <askId>) [--scope ask|turn|all] [--bot <botId>] [--chat <chatId>] [--session <id>]
  workmate history [--bot <botId>] [--chat <chatId>] [--thread <rootOrThreadId|none>] [--limit <n>]
  workmate message <messageId> [--bot <botId>] [--download-dir <dir>] [--no-download] [--raw]
  workmate memory <list|search|get|facets|upsert|update|supersede|verify|forget|delete> [选项]
  workmate workday [YYYY-MM-DD] [--next]
  workmate apps check < app.html
  workmate reminder <list|create|update|approve|cancel|run|delete> [选项]
  workmate worktree create <slug> [--prefix agent/] [--base HEAD] [--cwd <仓库目录>]
  workmate worktree list [--cwd <仓库目录>]
  workmate schedule <list|create|update|delete|bind|unbind|run|history|clear-ended> [选项]
  workmate db <status|migrate|verify|backup|export|rollback|compact> [--data-dir <目录>]
  workmate lifecycle <status|drain|resume-intake> [选项]
  workmate plugin <status|check|update|force-drain> [选项]
  workmate doctor [--data-dir <目录>] [--json]

提示：运行 \`workmate <命令> --help\` 或 \`workmate <命令> <子命令> --help\` 查看对应命令与子命令的完整选项说明。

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
  'team',
  'auth',
  'identity',
  'runtime',
  'session',
  'template',
  'prompt',
  'fs',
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
  'member',
  'env',
  'strip-env',
  'service-env',
])
const BOOL_FLAGS = new Set([
  'help',
  'h',
  'compact',
  'include-internal',
  'callbacks-only',
  'cancel',
  'disabled',
  'all',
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
  'skip',
  'multi-select',
  'required',
  'immediate',
  'deep',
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
  'footer-topic-title',
  'no-footer-topic-title',
  'topic-status-reaction',
  'no-topic-status-reaction',
  'topic-board',
  'no-topic-board',
  'topic-chat-tab',
  'no-topic-chat-tab',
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
  'auto-local-peers',
  'no-auto-local-peers',
  'sync-local-peers',
  'no-sync-local-peers',
  'force-replace',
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
      if (
        key === 'thread' &&
        (positionals[0] === 'history' || positionals[0] === 'peer') &&
        next !== undefined &&
        !next.startsWith('-')
      ) {
        flags[key] = next
        i += 1
        continue
      }
      if (
        (key === 'topic-board' || key === 'topic-chat-tab') &&
        positionals[0] === 'group' &&
        (next === 'inherit' || next === 'on' || next === 'off')
      ) {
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
    ...(Array.isArray(parsed.ambientSessionEnvKeys)
      ? { ambientSessionEnvKeys: parsed.ambientSessionEnvKeys }
      : {}),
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

export function extractApiErrorDetail(data) {
  if (!data || typeof data !== 'object') return ''
  if (typeof data.error === 'string' && data.error.trim()) return data.error.trim()
  if (
    data.error &&
    typeof data.error === 'object' &&
    typeof data.error.message === 'string' &&
    data.error.message.trim()
  ) {
    return data.error.message.trim()
  }
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim()
  if (typeof data.reason === 'string' && data.reason.trim()) return data.reason.trim()
  if (Array.isArray(data.items) && data.items.length > 0) {
    const failed = data.items
      .filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item.ok === false || item.authorized === false || item.kind === 'failed'),
      )
      .map((item) => {
        const label =
          typeof item.toolName === 'string' && item.toolName.trim() ? item.toolName.trim() : ''
        const msg =
          (typeof item.error === 'string' && item.error.trim()) ||
          (typeof item.message === 'string' && item.message.trim()) ||
          (typeof item.status === 'string' && item.status.trim()) ||
          (typeof item.kind === 'string' && item.kind.trim()) ||
          ''
        if (label && msg) return `${label}: ${msg}`
        return msg || label
      })
      .filter(Boolean)
    if (failed.length > 0) return failed.join('；')
  }
  return ''
}

function isStructuredFailurePayload(resOk, status, isJson, data) {
  if (!isJson || !data || typeof data !== 'object') return false
  if (data.ok !== false || data.error) return false
  if (!resOk && status !== 400) return false
  return typeof data.message === 'string' || Array.isArray(data.items)
}

export async function apiRequest(endpoint, method, path, body, extraHeaders, options = {}) {
  const allowRetry = options.retryOnReload !== false
  const allowStructuredFailure = options.allowStructuredFailure === true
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
      if (allowStructuredFailure && isStructuredFailurePayload(res.ok, res.status, isJson, data)) {
        return data
      }
      const detail = extractApiErrorDetail(data)
      if (res.status === 401) {
        const suffix = detail ? ` (${detail})` : ''
        throw new Error(
          `本机桥接接口认证失败（HTTP 401${suffix}，并非飞书用户未授权）：请检查 cli-endpoint.json 是否指向当前运行的 WorkMate 实例、是否存在多实例冲突，或升级 @harryzhz/workmate 至最新版本。`,
        )
      }
      throw new Error(detail || `HTTP ${res.status}`)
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
  const explicitToken =
    typeof flags['operator-token'] === 'string' ? flags['operator-token'].trim() : ''
  if (explicitToken.length >= 32) {
    return explicitToken
  }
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

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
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

const DOMAIN_COMMAND_HANDLERS = {
  bot: handleBotCommand,
  group: handleGroupCommand,
  team: handleTeamCommand,
  auth: handleAuthCommand,
  identity: handleIdentityCommand,
  runtime: handleRuntimeCommand,
  session: handleSessionCommand,
  fs: handleFsCommand,
  ops: handleOpsCommand,
  template: handleTemplateCommand,
  prompt: handlePromptCommand,
}

const DIRECTORY_COMMANDS = new Set(['context', 'bots', 'chats', 'members', 'users'])

async function dispatchOfflineCommand(cmd, positionals, flags) {
  if (SUBCOMMAND_HELP_DOMAINS.has(cmd) && (flags.help || positionals[1] === 'help')) {
    const handler = DOMAIN_COMMAND_HANDLERS[cmd]
    if (handler) {
      await handler({
        endpoint: null,
        positionals: [cmd, 'help'],
        flags: { ...flags, help: true },
        inAgentSession: false,
        apiRequest,
        adminHeaders: () => undefined,
        loadOperatorHeaders: () => ({}),
        printJson,
        readPipedStdin,
      })
      return true
    }
  }

  if (cmd === 'apps') {
    if (positionals.length !== 2 || positionals[1] !== 'check' || process.stdin.isTTY) {
      throw new Error('请从标准输入提供 Apps 的 HTML 片段，详见 workmate apps check --help')
    }
    const result = await checkAppsInput(process.stdin)
    printJson(result)
    if (!result.ok) process.exitCode = 1
    return true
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
      nextWorkdayInfo: { ...nextInfo, description: describeWorkdayReason(nextInfo) },
      ...(flags.next ? { targetWorkday: info.isWorkday ? info.date : formatLocalDateKey(nextDate) } : {}),
    })
    return true
  }

  if (cmd === 'worktree') {
    handleWorktreeCommand(positionals, flags)
    return true
  }

  if (cmd === 'db') {
    const sub = positionals[1] ?? 'status'
    const result = runDbCliCommand(sub, flags)
    printJson(result)
    if (!result.ok) process.exitCode = 1
    return true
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
    printJson({ ok: overallOk, offline, ...(live ? { live } : { liveUnavailableReason: liveError }) })
    if (!overallOk) process.exitCode = 1
    return true
  }

  return false
}

function resolveCliSessionContext(endpoint, flags) {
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
  const envSessionProof = String(process.env.WORKMATE_SESSION_PROOF || '').trim()
  const reqHeaders = {
    ...(sessionId ? { 'x-workmate-session-id': sessionId } : {}),
    ...(!explicitFlagSessionId && envSessionProof
      ? { 'x-workmate-session-proof': envSessionProof }
      : {}),
    ...(!explicitFlagSessionId && envExternalSessionId
      ? { 'x-workmate-external-session-id': envExternalSessionId }
      : {}),
  }
  const inAgentSession = Boolean(
    process.env.DSH_SESSION_ID || process.env.DSH_IN_AGENT_SESSION || envExternalSessionId,
  )
  return {
    sessionId,
    qSession: sessionId ? `sessionId=${encodeURIComponent(sessionId)}` : '',
    reqHeaders: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
    inAgentSession,
    isHostTerminal: !inAgentSession && !sessionId,
  }
}

export async function runWorkmateHelperCli(rawArgv = process.argv.slice(2)) {
  const { positionals, flags } = parseCliArgs(rawArgv)
  const cmd = positionals[0]
  if (!cmd || cmd === 'help') {
    process.stdout.write(HELP)
    return
  }

  const offlineHelp = resolveOfflineHelpText(cmd, positionals, flags)
  if (offlineHelp) {
    process.stdout.write(offlineHelp)
    return
  }

  if (flags.help && !SUBCOMMAND_HELP_DOMAINS.has(cmd)) {
    process.stdout.write(HELP)
    return
  }

  validateCommandFlags(cmd, positionals, flags)

  if (await dispatchOfflineCommand(cmd, positionals, flags)) {
    return
  }

  const endpoint = loadEndpointConfig()
  const { sessionId, qSession, reqHeaders, inAgentSession, isHostTerminal } =
    resolveCliSessionContext(endpoint, flags)
  // Forward canonical/ext session ID and ambient external conversation ID on every CLI HTTP
  // call so server-side scope checks and hijack detection apply uniformly across all subcommands.
  defaultRequestHeaders = reqHeaders

  const loadOperatorHeaders = () => {
    if (!isHostTerminal) {
      throw new Error('仅宿主机终端可使用本机运维凭证（operator-token）')
    }
    return { 'x-workmate-operator': loadOperatorToken(flags, endpoint) }
  }
  const optionalOperatorHeaders = () => {
    if (!isHostTerminal) return undefined
    const token = tryLoadOperatorToken(flags, endpoint)
    return token ? { 'x-workmate-operator': token } : undefined
  }
  const hasHostOperatorToken = isHostTerminal && Boolean(tryLoadOperatorToken(flags, endpoint))
  const adminHeaders = () => (isHostTerminal ? loadOperatorHeaders() : undefined)

  const domainHandler = DOMAIN_COMMAND_HANDLERS[cmd]
  if (domainHandler) {
    await domainHandler({
      endpoint,
      positionals,
      flags,
      inAgentSession,
      apiRequest,
      adminHeaders,
      loadOperatorHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'lifecycle') {
    await handleLifecycleCommand({
      endpoint,
      positionals,
      flags,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'plugin') {
    await handlePluginCommand({
      endpoint,
      positionals,
      flags,
      inAgentSession,
      apiRequest,
      adminHeaders,
      resolveDataDir,
      sleepMs,
      printJson,
    })
    return
  }

  if (DIRECTORY_COMMANDS.has(cmd)) {
    await handleDirectoryCommand({ cmd, endpoint, positionals, flags, qSession, apiRequest, printJson })
    return
  }

  if (cmd === 'silence') {
    const reason = String(flags.reason ?? positionals.slice(1).join(' ')).trim() || undefined
    const force = Boolean(flags.force)
    const result = await apiRequest(endpoint, 'POST', '/agent/silence', {
      ...(sessionId ? { sessionId } : {}),
      ...(reason ? { reason } : {}),
      ...(force ? { force: true } : {}),
    })
    printJson(result)
    if (result?.silenced === false) {
      process.exitCode = 1
      const errNote =
        result.code === 'pending_reply_not_delivered'
          ? '本轮存在尚未发往飞书的待送达正文，已拒绝静默；若确认丢弃并静默请显式加 --force'
          : result.message || result.hint || result.reason || '当前轮次未能静默跳过'
      process.stderr.write(`${errNote}\n`)
    }
    return
  }

  if (cmd === 'approval') {
    await handleApprovalCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }

  if (cmd === 'ask') {
    await handleAskCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      adminHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'send') {
    await handleSendCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      qSession,
      apiRequest,
      parseMentions,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'history') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.chat) params.set('chatId', String(flags.chat))
    if (flags.thread) params.set('threadId', String(flags.thread))
    if (flags.limit) params.set('limit', String(flags.limit))
    const data = await apiRequest(endpoint, 'GET', `/agent/history?${params.toString()}`)
    if (flags.compact) {
      process.stdout.write(formatHistoryCompact(data))
      return
    }
    printJson(data)
    return
  }

  if (cmd === 'message') {
    await handleMessageCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      ensureWorkspaceArtifactDir,
      printJson,
    })
    return
  }

  if (cmd === 'peer') {
    await handlePeerCommand({ endpoint, positionals, flags, sessionId, apiRequest, printJson, readPipedStdin })
    return
  }

  if (cmd === 'memory') {
    await handleMemoryCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      adminHeaders,
      optionalOperatorHeaders,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'reminder') {
    await handleReminderCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      adminHeaders,
      optionalOperatorHeaders,
      parseMentions,
      printJson,
      readPipedStdin,
    })
    return
  }

  if (cmd === 'schedule') {
    await handleScheduleCommand({
      endpoint,
      positionals,
      flags,
      sessionId,
      apiRequest,
      adminHeaders,
      optionalOperatorHeaders,
      hasHostOperatorToken,
      printJson,
    })
    return
  }

  throw new Error(`未知命令 "${cmd}"，运行 \`workmate --help\` 查看帮助`)
}
