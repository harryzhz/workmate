import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { resolveAskUserTimeoutMs } from '@workmate/channel-lark'

function parsePositiveTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined) return undefined
  const secs = Number(rawTimeout)
  if (!Number.isFinite(secs) || secs <= 0) {
    throw new Error('--timeout 必须是大于 0 的秒数')
  }
  return Math.round(secs * 1000)
}

export async function handleLifecycleCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'status'
  if (sub === 'status') {
    printJson(await apiRequest(endpoint, 'GET', '/lifecycle/status'))
    return
  }
  if (sub === 'drain' || sub === 'resume-intake') {
    const headers = adminHeaders()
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
        { retryOnReload: false },
      )
      printJson(result)
      if (flags.wait && !result.drained) {
        process.exitCode = 2
      }
      return
    }
    printJson(
      await apiRequest(endpoint, 'POST', '/lifecycle/resume-intake', {}, headers, {
        retryOnReload: false,
      }),
    )
    return
  }
  throw new Error(
    '用法：workmate lifecycle status | drain [--wait] [--timeout <秒>] [--reason <原因>] | resume-intake',
  )
}

export async function handleDirectoryCommand({
  cmd,
  endpoint,
  positionals,
  flags,
  qSession,
  apiRequest,
  printJson,
}) {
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
    if (sub !== 'search' || !query) {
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
  }
}

export async function handleApprovalCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'list'
  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/approvals'))
    return
  }
  if (sub === 'decide') {
    const approvalId = String(positionals[2] ?? flags.id ?? '').trim()
    const decision = String(positionals[3] ?? flags.decision ?? '').trim()
    if (!approvalId || !decision) {
      throw new Error('用法：workmate approval decide <approvalId> <allow_once|allow_session|reject>')
    }
    const data = await apiRequest(
      endpoint,
      'POST',
      `/approvals/${encodeURIComponent(approvalId)}/decide`,
      { decision },
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(data)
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
    const timeoutMs = parsePositiveTimeoutMs(flags.timeout)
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
  throw new Error('用法：workmate approval <request|list|decide>')
}

export async function handleAskCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  adminHeaders,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1]
  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/questions'))
    return
  }
  if (sub === 'answer') {
    const questionId = String(positionals[2] ?? flags.id ?? '').trim()
    if (!questionId) {
      throw new Error(
        '用法：workmate ask answer <questionId> (--skip | --answers-json <JSON> | --answers-file <路径>)',
      )
    }
    const skip = Boolean(flags.skip)
    let answers
    if (!skip) {
      let rawJson
      if (flags['answers-file']) {
        rawJson = readFileSync(resolve(String(flags['answers-file'])), 'utf8')
      } else if (flags['answers-json'] !== undefined) {
        rawJson = String(flags['answers-json'])
      }
      if (!rawJson) {
        throw new Error(
          '用法：workmate ask answer <questionId> (--skip | --answers-json <JSON> | --answers-file <路径>)',
        )
      }
      const parsed = JSON.parse(rawJson)
      if (!Array.isArray(parsed)) {
        throw new Error('--answers-json 必须是 JSON 数组（[{ id, selected, custom? }]）')
      }
      answers = parsed
    }
    const data = await apiRequest(
      endpoint,
      'POST',
      `/questions/${encodeURIComponent(questionId)}/answer`,
      skip ? { skip: true } : { answers },
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(data)
    return
  }
  let questions
  if (flags['questions-file']) {
    const fileArg = String(flags['questions-file']).trim()
    let rawJson
    if (fileArg === '-') {
      rawJson = typeof readPipedStdin === 'function' ? await readPipedStdin() : ''
      if (!rawJson.trim()) {
        throw new Error('--questions-file - 需要通过管道或 heredoc 从标准输入提供问题 JSON 数组')
      }
    } else {
      rawJson = readFileSync(resolve(fileArg), 'utf8')
    }
    questions = JSON.parse(rawJson)
  } else if (flags['questions-json']) {
    questions = JSON.parse(String(flags['questions-json']))
  } else {
    const qText = String(flags.question ?? positionals.slice(1).join(' ')).trim()
    if (!qText) {
      throw new Error(
        '用法：workmate ask --question <问题> [--option <选项> ...] [--multi-select] [--required] [--timeout <秒>] 或 workmate ask --questions-file - <<\'EOF\'',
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
        ...(flags.required ? { required: true } : {}),
      },
    ]
  }
  const timeoutMs = parsePositiveTimeoutMs(flags.timeout)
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
    { retryOnReload: false, timeoutMs: resolveAskUserTimeoutMs(questions, timeoutMs) + 30_000 },
  )
  printJson(data)
  if (data.status === 'pending') {
    process.exitCode = 3
    return
  }
  if (data.status !== 'answered' && data.status !== 'skipped') {
    process.exitCode = 2
  }
}

export async function handleSendCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  qSession,
  apiRequest,
  parseMentions,
  printJson,
  readPipedStdin,
}) {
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
}

export async function handleMessageCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  ensureWorkspaceArtifactDir,
  printJson,
}) {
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
}
