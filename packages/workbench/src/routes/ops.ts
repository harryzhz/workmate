import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

const healthHandler: LarkRouteDefinition['handler'] = ({ manager, auth }) => {
  const lifecycle = manager.getLifecycleStatus?.()
  return ok({
    ok: true,
    principal: auth.principalKind,
    botCount: manager.store.listBots().length,
    groupCount: manager.store.listGroups().length,
    activeBindings: manager.store.listBindings().length,
    ...(lifecycle ? { phase: lifecycle.phase, draining: lifecycle.draining } : {}),
  })
}

const cockpitHandler: LarkRouteDefinition['handler'] = ({ manager, url }) => {
  const statuses = manager.listBotStatuses()
  const cockpit = manager.store.buildCockpit(statuses, (sid) => manager.sessionWebUrl(sid))
  const alerts = manager.getDiagnostics?.().alerts ?? []
  // The workbench handles confirmations in Tasks. Preserve the existing CLI response.
  if (url.searchParams.get('includePending') === '0') return ok({ ok: true, ...cockpit, alerts })
  const pendingApprovals = manager.approvals?.listPending?.() ?? []
  const pendingQuestions = manager.questions?.listPending?.() ?? []
  return ok({ ok: true, ...cockpit, alerts, pendingApprovals, pendingQuestions })
}

export const opsRoutes: readonly LarkRouteDefinition[] = [
  // ── Health & Overview ──────────────────────────────────────────────────
  { method: 'GET', pattern: '/', policy: 'ops_read', handler: healthHandler },
  { method: 'GET', pattern: '/health', policy: 'ops_read', handler: healthHandler },
  { method: 'GET', pattern: '/cockpit', policy: 'ops_read', handler: cockpitHandler },
  { method: 'GET', pattern: '/overview', policy: 'ops_read', handler: cockpitHandler },

  // ── Graceful Lifecycle / Drain Control Plane ───────────────────────────
  {
    method: 'GET',
    pattern: '/lifecycle/status',
    policy: 'ops_read',
    handler: ({ manager }) => ok({ ok: true, ...manager.getLifecycleStatus() }),
  },
  {
    method: 'POST',
    pattern: '/lifecycle/drain',
    policy: 'console_admin_destructive_or_operator',
    destructiveApproval: ({ request }) => {
      const body = bodyRecord(request.body)
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? `（原因：${body.reason.trim()}）`
          : ''
      return {
        toolName: 'console-admin:lifecycle-drain',
        reason: `暂停 WorkMate 飞书入站并排空在途任务${reason}`,
      }
    },
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined
      const wait = body.wait === true
      const timeoutMs =
        typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
          ? body.timeoutMs
          : undefined
      let status = await manager.beginDrain({ ...(reason ? { reason } : {}) })
      if (wait && !status.drained) {
        status = await manager.waitForDrain(timeoutMs, request.signal)
      }
      return ok({ ok: true, ...status })
    },
  },
  {
    method: 'POST',
    pattern: '/lifecycle/resume-intake',
    policy: 'console_admin_or_operator',
    handler: async ({ manager }) => {
      const status = await manager.cancelDrain()
      return ok({ ok: true, ...status })
    },
  },

  // ── Diagnostics & Observability ────────────────────────────────────────
  {
    method: 'GET',
    pattern: '/diagnostics',
    policy: 'ops_read',
    handler: ({ manager }) => ok(manager.getDiagnostics()),
  },
  {
    method: 'POST',
    pattern: '/diagnostics/split-brain/:botId/clear',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const cleared = manager.clearSplitBrainAlert(params.botId!)
      return ok({ ok: true, cleared })
    },
  },
  {
    method: 'GET',
    pattern: '/observability',
    policy: 'ops_read',
    handler: async ({ manager, url }) => {
      const rawWindow = url.searchParams.get('window')?.trim()
      const window =
        rawWindow === '24h' || rawWindow === '7d' || rawWindow === '30d' || rawWindow === '90d'
          ? rawWindow
          : '24h'
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const chatId = url.searchParams.get('chatId')?.trim() || undefined
      const senderId = url.searchParams.get('senderId')?.trim() || undefined
      const refreshStorage =
        url.searchParams.get('refreshStorage') === '1' ||
        url.searchParams.get('refreshStorage') === 'true'
      const payload = await manager.getObservability({
        window,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(senderId ? { senderId } : {}),
        refreshStorage,
      })
      return ok({ ok: true, ...payload })
    },
  },
  {
    method: 'GET',
    pattern: '/observability/activity-matrix',
    policy: 'ops_read',
    handler: ({ manager, url }) => {
      const month = url.searchParams.get('month')?.trim() || undefined
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const payload = manager.getObservabilityActivityMatrix({
        ...(month ? { month } : {}),
        ...(botId ? { botId } : {}),
      })
      return ok({ ok: true, ...payload })
    },
  },
  {
    method: 'GET',
    pattern: '/observability/runtime-quotas',
    policy: 'ops_read',
    handler: async ({ manager, url, request }) => {
      const refresh =
        url.searchParams.get('refresh') === '1' ||
        url.searchParams.get('refresh') === 'true'
      const progress = url.searchParams.get('progress')
      if (progress !== null && (!progress || progress.length > 80)) {
        return ok({ ok: false, error: '无效的额度刷新游标' }, 400)
      }
      const payload = await manager.getRuntimeSubscriptionQuotas({
        refresh,
        ...(progress ? { progress } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })
      return ok({ ok: true, ...payload })
    },
  },
  {
    method: 'GET',
    pattern: '/observability/peer-collab',
    policy: 'ops_read',
    handler: ({ manager, url }) => {
      const rawWindow = url.searchParams.get('window')?.trim()
      const window =
        rawWindow === '24h' || rawWindow === '7d' || rawWindow === '30d' || rawWindow === '90d'
          ? rawWindow
          : '24h'
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const chatId = url.searchParams.get('chatId')?.trim() || undefined
      const rawLimit = Number(url.searchParams.get('limit'))
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : undefined
      const payload = manager.getPeerCollabObservability({
        window,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      return ok({ ok: true, ...payload })
    },
  },
  {
    method: 'POST',
    pattern: '/observability/checkpoint',
    policy: 'console_admin_or_operator',
    handler: ({ manager }) => {
      const result = manager.store.checkpointWal({ mode: 'TRUNCATE' })
      const stats = manager.store.getStorageStats()
      return ok({ ok: true, checkpoint: result, storage: stats })
    },
  },

  // ── Plugin Release Check & Restart-Free Hot-Update Control Plane ───────
  {
    method: 'GET',
    pattern: '/plugins/updates',
    policy: 'ops_read',
    handler: async ({ manager, url }) => {
      const check = url.searchParams.get('check') === '1' || url.searchParams.get('check') === 'true'
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
      const overview = await manager.pluginUpdater.getOverview({ check, force })
      return ok(overview)
    },
  },
  {
    method: 'GET',
    pattern: '/plugins/update-status',
    policy: 'ops_read',
    handler: ({ manager, url }) => {
      const operationId = url.searchParams.get('operationId')?.trim() || undefined
      const operation = manager.pluginUpdater.getOperation(operationId)
      return ok({ ok: true, ...(operation ? { operation } : {}) })
    },
  },
  {
    method: 'POST',
    pattern: '/plugins/check',
    policy: 'ops_read',
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const force = body.force !== false
      const overview = await manager.pluginUpdater.getOverview({ check: true, force })
      return ok(overview)
    },
  },
  {
    method: 'POST',
    pattern: '/plugins/update/force',
    policy: 'console_admin_destructive_or_operator',
    destructiveApproval: ({ request }) => {
      const body = bodyRecord(request.body)
      const opId =
        typeof body.operationId === 'string' && body.operationId.trim()
          ? `（${body.operationId.trim()}）`
          : ''
      return {
        toolName: 'console-admin:plugin-update-force',
        reason: `跳过排空等待并强制继续插件热更新${opId}`,
      }
    },
    handler: ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const operationId =
        typeof body.operationId === 'string' && body.operationId.trim()
          ? body.operationId.trim()
          : undefined
      const result = manager.pluginUpdater.forceActiveDrain(operationId)
      return ok({ ok: true, ...result })
    },
  },
  {
    method: 'POST',
    pattern: '/plugins/update',
    policy: 'console_admin_destructive_or_operator',
    destructiveApproval: ({ request }) => {
      const body = bodyRecord(request.body)
      const target =
        typeof body.target === 'string' && body.target.trim() ? body.target.trim() : 'all'
      const version =
        typeof body.version === 'string' && body.version.trim() ? `@${body.version.trim()}` : ''
      return {
        toolName: 'console-admin:plugin-update',
        reason: `执行 WorkMate 插件热更新（target=${target}${version}）`,
      }
    },
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const rawTarget = typeof body.target === 'string' ? body.target.trim().toLowerCase() : 'all'
      const target =
        rawTarget === 'workmate' || rawTarget === '@harryzhz/workmate' || rawTarget === 'bridge'
          ? 'workmate'
          : rawTarget === 'all' || rawTarget === ''
            ? 'all'
            : undefined
      if (!target) {
        return ok({ ok: false, error: `不支持的插件目标：${rawTarget}` }, 400)
      }
      const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : undefined
      const drainTimeoutMs =
        typeof body.drainTimeoutMs === 'number' && Number.isFinite(body.drainTimeoutMs)
          ? body.drainTimeoutMs
          : undefined
      const operation = await manager.pluginUpdater.startUpdate({
        target,
        ...(version ? { version } : {}),
        ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
        force: body.force === true,
        allowMigrateLocal: body.allowMigrateLocal === true,
        allowRestartRequired: body.allowRestartRequired === true,
      })
      return ok({ ok: true, operation }, 202)
    },
  },

  // ── Desktop Renderer Channel, Viewer Secret & Console Login Tickets ────
  {
    method: 'GET',
    pattern: '/desktop/open-wait',
    policy: 'owner',
    deniedError: 'owner_session_required',
    handler: async ({ manager, url, request }) => {
      const timeoutMs = url.searchParams.get('timeoutMs')
        ? Number(url.searchParams.get('timeoutMs'))
        : undefined
      const command = await manager.sessionHandoff.waitForCommand(timeoutMs, request.signal)
      return ok({ ok: true, command })
    },
  },
  {
    method: 'POST',
    pattern: '/desktop/open-ack',
    policy: 'owner',
    deniedError: 'owner_session_required',
    handler: ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
      const opened = body.opened !== false
      const matched = requestId ? manager.sessionHandoff.ackCommand(requestId, opened) : false
      return ok({ ok: true, matched })
    },
  },
  {
    method: 'POST',
    pattern: '/viewer/rotate-secret',
    policy: 'console_admin_destructive',
    destructiveApproval: () => ({
      toolName: 'console-admin:rotate-viewer-secret',
      reason: '轮换只读会话链接签名密钥（所有历史只读链接将立即失效）',
    }),
    handler: ({ manager }) => {
      manager.store.rotateViewerTicketSecret()
      manager.sessionViewer?.invalidateAccess(true)
      return ok({ ok: true })
    },
  },
  {
    method: 'POST',
    pattern: '/console-login/issue',
    policy: 'owner_or_operator',
    handler: ({ manager, request, auth }) => {
      if (!auth.isOwnerWebSession && !auth.isHostOperator) {
        return ok({ ok: false, error: 'host_operator_required' }, 403)
      }
      const body = bodyRecord(request.body)
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : 'owner'
      const bot = manager.store.getBot(botId)
      const botName =
        bot?.name ??
        (typeof body.botName === 'string' && body.botName.trim() ? body.botName.trim() : 'WorkMate 控制台')
      const issued = manager.issueConsoleLoginLink({
        botId: bot?.id ?? botId,
        botName,
        adminOpenId: 'owner_session',
      })
      if (!issued) {
        return ok({ ok: false, error: 'console_login_unavailable' }, 503)
      }
      return ok({ ok: true, ...issued })
    },
  },
]
