import { spawn } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'

async function pollPluginUpdateOperation(
  apiRequest,
  endpoint,
  operationId,
  headers,
  maxWaitMs,
  sleepMs,
) {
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

function spawnDetachedPluginUpdate(target, flags, resolveDataDir, printJson) {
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
}

async function notifyPluginUpdateResult(apiRequest, endpoint, flags, op, ok) {
  const notifyBot = flags['notify-bot'] ? String(flags['notify-bot']).trim() : ''
  const notifyChat = flags['notify-chat'] ? String(flags['notify-chat']).trim() : ''
  if (!notifyBot || !notifyChat) return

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

export async function handlePluginCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  loadOperatorToken,
  resolveDataDir,
  sleepMs,
  printJson,
}) {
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
      spawnDetachedPluginUpdate(target, flags, resolveDataDir, printJson)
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
      apiRequest,
      endpoint,
      accepted.operation.operationId,
      headers,
      drainTimeoutMs + 180_000,
      sleepMs,
    )
    const ok = op.status === 'succeeded'
    await notifyPluginUpdateResult(apiRequest, endpoint, flags, op, ok)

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
