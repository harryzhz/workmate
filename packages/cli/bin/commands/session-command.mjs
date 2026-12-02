import { parseIntOption } from './cli-utils.mjs'

const SESSION_HELP = `用法：workmate session <子命令> [选项]

子命令：
  list [--bot <botId>]                      列出活跃会话绑定、Dreaming 会话与分流会话
  preview <sessionId> [--max-events <n>]    预览会话消息与执行轨迹
  unbind <routeKey>                         结束并归档指定活跃会话路由
  sweep                                     立即执行一次空闲会话自动归档扫描
  dream list [--bot <botId>]                列出 Dreaming 整理会话
  dream delete <sessionId>                  删除单条非运行中 Dreaming 记录
  triage list [--bot <botId>]               列出智能分流会话记录
  triage delete <sessionId>                 删除单条智能分流记录
  triage clear [--bot <botId>]              清空智能分流记录
`

export async function handleSessionCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'list'

  if (sub === 'help' || flags.help) {
    process.stdout.write(SESSION_HELP)
    return
  }

  if (sub === 'list') {
    const data = await apiRequest(endpoint, 'GET', '/bindings')
    const botId = flags.bot ? String(flags.bot).trim() : ''
    if (!botId) {
      printJson(data)
      return
    }
    printJson({
      ...data,
      bindings: (data.bindings || []).filter((b) => b.botId === botId),
      dreamSessions: (data.dreamSessions || []).filter((s) => s.botId === botId),
      triageSessions: (data.triageSessions || []).filter((s) => s.botId === botId),
    })
    return
  }

  if (sub === 'preview') {
    const sessionId = String(positionals[2] || '').trim()
    if (!sessionId) throw new Error('用法：workmate session preview <sessionId> [--max-events <n>]')
    const maxEvents = parseIntOption(flags['max-events'], 'max-events', { min: 1, max: 10000 })
    const qs = maxEvents !== undefined ? `?maxEvents=${maxEvents}` : ''
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/sessions/${encodeURIComponent(sessionId)}/preview${qs}`,
        undefined,
        adminHeaders(),
      ),
    )
    return
  }

  if (sub === 'unbind') {
    const routeKey = String(positionals[2] || '').trim()
    if (!routeKey) throw new Error('用法：workmate session unbind <routeKey>')
    const encodedPath = routeKey
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    printJson(
      await apiRequest(endpoint, 'DELETE', `/bindings/${encodedPath}`, undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'sweep') {
    printJson(
      await apiRequest(endpoint, 'POST', '/sessions/sweep', undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'dream') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      const qs = flags.bot ? `?botId=${encodeURIComponent(String(flags.bot).trim())}` : ''
      printJson(await apiRequest(endpoint, 'GET', `/dream-sessions${qs}`))
      return
    }
    if (action === 'delete') {
      const sid = String(positionals[3] || '').trim()
      if (!sid) throw new Error('用法：workmate session dream delete <sessionId>')
      printJson(
        await apiRequest(
          endpoint,
          'DELETE',
          `/dream-sessions/${encodeURIComponent(sid)}`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    throw new Error(`未知 session dream 子命令 "${action}"（支持 list | delete）`)
  }

  if (sub === 'triage') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      const data = await apiRequest(endpoint, 'GET', '/bindings')
      const botId = flags.bot ? String(flags.bot).trim() : ''
      const list = botId
        ? (data.triageSessions || []).filter((s) => s.botId === botId)
        : data.triageSessions || []
      printJson({ ok: true, triageSessions: list })
      return
    }
    if (action === 'delete') {
      const sid = String(positionals[3] || '').trim()
      if (!sid) throw new Error('用法：workmate session triage delete <sessionId>')
      printJson(
        await apiRequest(
          endpoint,
          'DELETE',
          `/triage-sessions/${encodeURIComponent(sid)}`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'clear') {
      const qs = flags.bot ? `?botId=${encodeURIComponent(String(flags.bot).trim())}` : ''
      printJson(
        await apiRequest(endpoint, 'DELETE', `/triage-sessions${qs}`, undefined, adminHeaders(), {
          retryOnReload: false,
        }),
      )
      return
    }
    throw new Error(`未知 session triage 子命令 "${action}"（支持 list | delete | clear）`)
  }

  throw new Error(`未知 session 子命令 "${sub}"，运行 \`workmate session help\` 查看帮助`)
}
