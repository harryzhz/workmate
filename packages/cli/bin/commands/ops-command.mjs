import { deepMergePatch, parseIntOption, readJsonPatchFromFlags } from './cli-utils.mjs'
import { formatObservabilityCompact } from './compact-output.mjs'

const OPS_HELP = `用法：workmate ops <子命令> [选项]

子命令：
  cockpit                                                查看控制台运行总览、告警与待审批项
  events [--limit <n>] [--trace <traceId>]               查询桥接运行审计日志
  observability [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--sender <id>] [--refresh-storage] [--compact]
  peer-collab [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--limit <n>]
  checkpoint                                             触发 SQLite WAL TRUNCATE checkpoint
  diagnostics                                            查询桥接健康诊断与告警
  clear-split-brain <botId>                              清除指定伙伴的多实例拆脑告警
  viewer rotate-secret                                   轮换只读会话链接签名密钥（会话内需审批确认）
  console-login [--bot <botId>] [--name <标签>]          签发控制台一次性登录链接（仅本机终端）
`

const TEMPLATE_HELP = `用法：workmate template <list|reset>

子命令：
  list     查看当前主动监听场景模板列表
  reset    将主动监听场景模板恢复为内置默认
`

const PROMPT_HELP = `用法：workmate prompt generate --kind <role|listener> --desc "<需求描述>" [选项]

选项：
  --bot <botId>            关联数字伙伴 ID
  --chat <chatId>          关联群聊 ID
  --runtime <preset>       指定生成使用的外部运行时
  --profile <profileId>    指定启动配置 ID
  --provider <id>          指定原生模型 provider
  --model <id>             指定模型 ID
  --effort <level>         指定思考强度
  --patch-json <JSON>      补充 context 等高级参数
`

export async function handleOpsCommand({
  endpoint,
  positionals,
  flags,
  inAgentSession,
  apiRequest,
  adminHeaders,
  loadOperatorHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'cockpit'

  if (sub === 'help' || flags.help) {
    process.stdout.write(OPS_HELP)
    return
  }

  if (sub === 'cockpit' || sub === 'overview') {
    printJson(await apiRequest(endpoint, 'GET', '/cockpit'))
    return
  }

  if (sub === 'events') {
    const params = new URLSearchParams()
    if (flags.trace) {
      params.set('traceId', String(flags.trace).trim())
    } else if (flags.limit !== undefined) {
      const limit = parseIntOption(flags.limit, 'limit', { min: 1, max: 1000 })
      if (limit !== undefined) params.set('limit', String(limit))
    }
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/events${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'observability') {
    const params = new URLSearchParams()
    if (flags.window) params.set('window', String(flags.window).trim())
    if (flags.bot) params.set('botId', String(flags.bot).trim())
    if (flags.chat) params.set('chatId', String(flags.chat).trim())
    if (flags.sender) params.set('senderId', String(flags.sender).trim())
    if (flags['refresh-storage']) params.set('refreshStorage', '1')
    const qs = params.toString()
    const data = await apiRequest(endpoint, 'GET', `/observability${qs ? `?${qs}` : ''}`)
    if (flags.compact) {
      process.stdout.write(formatObservabilityCompact(data))
      return
    }
    printJson(data)
    return
  }

  if (sub === 'peer-collab') {
    const params = new URLSearchParams()
    if (flags.window) params.set('window', String(flags.window).trim())
    if (flags.bot) params.set('botId', String(flags.bot).trim())
    if (flags.chat) params.set('chatId', String(flags.chat).trim())
    if (flags.limit !== undefined) {
      const limit = parseIntOption(flags.limit, 'limit', { min: 1, max: 100 })
      if (limit !== undefined) params.set('limit', String(limit))
    }
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/observability/peer-collab${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'checkpoint') {
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/observability/checkpoint',
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'diagnostics') {
    printJson(await apiRequest(endpoint, 'GET', '/diagnostics'))
    return
  }

  if (sub === 'clear-split-brain') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error('用法：workmate ops clear-split-brain <botId>')
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/diagnostics/split-brain/${encodeURIComponent(botId)}/clear`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'viewer') {
    const action = positionals[2]
    if (action !== 'rotate-secret') {
      throw new Error('用法：workmate ops viewer rotate-secret')
    }
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/viewer/rotate-secret',
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'console-login') {
    if (inAgentSession) {
      throw new Error('为防止一次性 Owner 登录链接泄露至对话上下文，console-login 仅允许在宿主机终端执行（飞书内请由管理员直接发 /console）')
    }
    const body = {
      ...(flags.bot ? { botId: String(flags.bot).trim() } : {}),
      ...(flags.name ? { botName: String(flags.name).trim() } : {}),
    }
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/console-login/issue',
        body,
        loadOperatorHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(`未知 ops 子命令 "${sub}"，运行 \`workmate ops help\` 查看帮助`)
}

export async function handleTemplateCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'list'
  if (sub === 'help' || flags.help) {
    process.stdout.write(TEMPLATE_HELP)
    return
  }
  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/listener-templates'))
    return
  }
  if (sub === 'reset') {
    printJson(
      await apiRequest(endpoint, 'POST', '/listener-templates', undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }
  throw new Error(`未知 template 子命令 "${sub}"（支持 list | reset）`)
}

export async function handlePromptCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1] || 'generate'
  if (sub === 'help' || flags.help) {
    process.stdout.write(PROMPT_HELP)
    return
  }
  if (sub !== 'generate') {
    throw new Error(`未知 prompt 子命令 "${sub}"（支持 generate）`)
  }
  const kind = String(flags.kind || '').trim()
  const description = String(flags.desc ?? positionals.slice(2).join(' ')).trim()
  if ((kind !== 'role' && kind !== 'listener') || !description) {
    throw new Error('用法：workmate prompt generate --kind <role|listener> --desc "<需求描述>"')
  }
  let target
  if (flags.runtime) {
    target = {
      kind: 'runtime',
      agentPreset: String(flags.runtime).trim(),
      ...(flags.profile ? { runtimeProfileId: String(flags.profile).trim() } : {}),
      ...(flags.model ? { model: String(flags.model).trim() } : {}),
      ...(flags.effort ? { reasoningEffort: String(flags.effort).trim() } : {}),
    }
  } else if (flags.provider || flags.model) {
    target = {
      kind: 'model',
      ...(flags.provider ? { provider: String(flags.provider).trim() } : {}),
      ...(flags.model ? { model: String(flags.model).trim() } : {}),
    }
  } else {
    target = { kind: 'auto' }
  }
  const jsonPatch = (await readJsonPatchFromFlags(flags, readPipedStdin)) ?? {}
  const body = deepMergePatch(jsonPatch, {
    kind,
    description,
    target,
    ...(flags.bot ? { botId: String(flags.bot).trim() } : {}),
    ...(flags.chat ? { chatId: String(flags.chat).trim() } : {}),
  })
  printJson(
    await apiRequest(endpoint, 'POST', '/generate-prompt', body, adminHeaders(), {
      retryOnReload: false,
    }),
  )
}
