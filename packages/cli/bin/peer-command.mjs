import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

export const DEFAULT_PEER_ASK_TIMEOUT_SEC = 120
export const MIN_PEER_ASK_TIMEOUT_SEC = 5
export const MAX_PEER_ASK_TIMEOUT_SEC = 600
export const PEER_ASK_HTTP_TIMEOUT_BUFFER_MS = 30_000

const PEER_ASK_USAGE_NOTE =
  '说明：peer ask 仅适用于 1–2 分钟内可返回的单点口径确认/轻量只读查核（同步等待，默认 120s，上限 600s；自动按模型能力降档并启用 6 步工具上限）；多步复核、长耗时排查或需对方修改代码/独立验收的任务必须直接使用 workmate peer handoff 异步交棒，勿先 peer ask 超时再交棒。'

export const PEER_ASK_DEEP_DEPRECATED_MESSAGE =
  'peer ask 已废弃 --deep 重度模式（同步快问仅限单点轻量只读查核，上限 6 步）；多步复核、长耗时排查或独立验收请改用 workmate peer handoff 异步交棒'

function toArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function splitOptionalLabel(rawValue) {
  const value = String(rawValue).trim()
  if (!value) return undefined
  const sep = value.indexOf('::')
  if (sep > 0 && !value.slice(0, sep).includes('://')) {
    const label = value.slice(0, sep).trim()
    const body = value.slice(sep + 2).trim()
    return body ? { label, value: body } : undefined
  }
  return { value }
}

function collectArtifacts(flags, options = {}) {
  const artifacts = []
  const pushList = (kind, raw) => {
    for (const item of toArray(raw)) {
      const parsed = splitOptionalLabel(item)
      if (!parsed) continue
      artifacts.push({
        kind,
        ...(parsed.label ? { label: parsed.label } : {}),
        value: parsed.value,
      })
    }
  }
  pushList('doc', flags.doc)
  pushList('pr', flags.pr)
  pushList('branch', flags.branch)
  pushList('issue', flags.issue)
  pushList('url', flags.ref)
  if (options.includeContextFiles) {
    for (const item of toArray(flags['context-file'])) {
      const parsed = splitOptionalLabel(item)
      if (!parsed) continue
      const abs = resolve(parsed.value)
      if (!existsSync(abs)) {
        throw new Error(`本地上下文路径不存在：${abs}`)
      }
      artifacts.push({
        kind: 'context_file',
        ...(parsed.label ? { label: parsed.label } : {}),
        value: abs,
      })
    }
  }
  return artifacts
}

export async function handlePeerCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1]

  if (!sub || sub === 'help') {
    throw new Error(
      [
        '用法：',
        '  workmate peer list [--bot <botId>] [--chat <chatId>] [--session <id>]',
        '  workmate peer status [--bot <botId>] [--chat <chatId>] [--session <id>]',
        '  workmate peer handoff --to <伙伴名|botId|openId> --summary "<结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--issue <工单>] [--ref <URL>] [--context-file <[标签::]路径>] [--file <路径>] [--immediate]',
        '  workmate peer ask --to <同机伙伴名|botId|openId> --question "<问题>" [--context "<补充上下文>"] [--doc <URL>] [--pr <URL>] [--branch <分支>] [--timeout <秒，默认120，上限600>]',
        '  workmate peer stop (--to <同机伙伴名|botId|openId> | --ask-id <askId>) [--scope ask|turn|all] [--bot <botId>] [--chat <chatId>] [--session <id>]',
        '',
        PEER_ASK_USAGE_NOTE,
      ].join('\n'),
    )
  }

  if (sub === 'list') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.chat) params.set('chatId', String(flags.chat))
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/agent/peer/list${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'status' || sub === 'active') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.chat) params.set('chatId', String(flags.chat))
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/agent/peer/active${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'handoff') {
    const to = String(flags.to ?? positionals[2] ?? '').trim()
    if (!to) {
      throw new Error(
        '用法：workmate peer handoff --to <伙伴名|botId|openId> --summary "<核心结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--context-file <[标签::]路径>] [--file <路径>]',
      )
    }
    let summary = ''
    if (flags['summary-file']) {
      summary = readFileSync(resolve(String(flags['summary-file'])), 'utf8').trim()
    } else if (flags.summary !== undefined) {
      summary = String(flags.summary).trim()
    } else if (positionals.length > 3) {
      summary = positionals.slice(3).join(' ').trim()
    } else {
      summary = (await readPipedStdin()).trim()
    }
    if (!summary) {
      throw new Error('交棒摘要不能为空，请通过 --summary "<结论>" 或 --summary-file <路径> 提供')
    }

    const artifacts = collectArtifacts(flags, { includeContextFiles: true })
    const files = toArray(flags.file).map((p) => {
      const abs = resolve(String(p))
      return {
        fileName: basename(abs),
        dataBase64: readFileSync(abs).toString('base64'),
      }
    })

    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      to,
      summary,
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(flags.immediate ? { immediate: true } : {}),
    }

    const data = await apiRequest(
      endpoint,
      'POST',
      '/agent/peer/handoff',
      payload,
      undefined,
      { retryOnReload: false },
    )
    printJson(data)
    return
  }

  if (sub === 'ask') {
    if (flags.deep) {
      throw new Error(PEER_ASK_DEEP_DEPRECATED_MESSAGE)
    }
    const to = String(flags.to ?? positionals[2] ?? '').trim()
    if (!to) {
      throw new Error(
        [
          '用法：workmate peer ask --to <同机伙伴名|botId|openId> --question "<问题>" [--context "<上下文>"] [--doc <URL>] [--pr <URL>] [--timeout <秒，默认120，上限600>]',
          PEER_ASK_USAGE_NOTE,
        ].join('\n'),
      )
    }
    let question = ''
    if (flags['question-file']) {
      question = readFileSync(resolve(String(flags['question-file'])), 'utf8').trim()
    } else if (flags.question !== undefined) {
      question = String(flags.question).trim()
    } else if (positionals.length > 3) {
      question = positionals.slice(3).join(' ').trim()
    } else {
      question = (await readPipedStdin()).trim()
    }
    if (!question) {
      throw new Error('咨询问题不能为空，请通过 --question "<问题>" 或 --question-file <路径> 提供')
    }

    let context = ''
    const askContextFiles = toArray(flags['context-file'])
    if (askContextFiles.length > 0) {
      context = askContextFiles
        .map((p) => readFileSync(resolve(String(p)), 'utf8').trim())
        .filter(Boolean)
        .join('\n\n')
    } else if (flags.context !== undefined) {
      context = String(flags.context).trim()
    }

    let timeoutMs
    if (flags.timeout !== undefined) {
      const secs = Number(flags.timeout)
      if (!Number.isFinite(secs) || secs <= 0) {
        throw new Error('--timeout 必须是大于 0 的秒数')
      }
      timeoutMs = Math.round(secs * 1000)
    }

    const artifacts = collectArtifacts(flags)
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      to,
      question,
      ...(context ? { context } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }

    const effectiveAskTimeoutMs = Math.min(
      MAX_PEER_ASK_TIMEOUT_SEC * 1000,
      Math.max(MIN_PEER_ASK_TIMEOUT_SEC * 1000, timeoutMs ?? DEFAULT_PEER_ASK_TIMEOUT_SEC * 1000),
    )
    const requestTimeoutMs = effectiveAskTimeoutMs + PEER_ASK_HTTP_TIMEOUT_BUFFER_MS

    const data = await apiRequest(
      endpoint,
      'POST',
      '/agent/peer/ask',
      payload,
      undefined,
      { retryOnReload: false, timeoutMs: requestTimeoutMs },
    )
    printJson(data)
    return
  }

  if (sub === 'stop' || sub === 'cancel') {
    const to = String(flags.to ?? positionals[2] ?? '').trim()
    const askId = String(flags['ask-id'] ?? flags.askId ?? '').trim()
    if (!to && !askId) {
      throw new Error(
        '用法：workmate peer stop (--to <同机伙伴名|botId|openId> | --ask-id <askId>) [--scope ask|turn|all]',
      )
    }
    const scope = flags.scope !== undefined ? String(flags.scope).trim() : undefined
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      ...(to ? { to } : {}),
      ...(askId ? { askId } : {}),
      ...(scope ? { scope } : {}),
      ...(flags.thread ? { threadId: String(flags.thread) } : {}),
      ...(flags.root ? { rootId: String(flags.root) } : {}),
    }
    const data = await apiRequest(
      endpoint,
      'POST',
      '/agent/peer/stop',
      payload,
      undefined,
      { retryOnReload: false },
    )
    printJson(data)
    return
  }

  throw new Error(`未知 peer 子命令 "${sub}"，支持：list | status | handoff | ask | stop`)
}
