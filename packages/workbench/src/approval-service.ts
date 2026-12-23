import { randomUUID } from 'node:crypto'
import {
  buildApprovalCard,
  buildApprovalStatusCard,
  sanitizeApprovalReasonForCard,
  type LarkApprovalDecision,
  type LarkApprovalResolutionStatus,
  type LarkBotConfig,
  type LarkReminderOrigin,
} from '@workmate/channel-lark'
import {
  formatApprovalClock,
  hasPendingTopicInteraction,
  isOperatorAuthorizedForApproval,
  isProtectedAdminApprovalTool,
  normalizeApprovalDecision,
  resolveFeishuApprovalOrigin,
  type ApprovalBridgeOutcome,
  type ApprovalCardActionResult,
  type FeishuApprovalServiceHost,
  type PendingToolApprovalView,
  type ResolvedFeishuApprovalOrigin,
  type ResolvedToolApprovalView,
} from './approval-policy.js'

export {
  isOperatorAuthorizedForApproval,
  isProtectedAdminApprovalTool,
  type ApprovalBridgeOutcome,
  type ApprovalCardActionResult,
  type FeishuApprovalServiceHost,
  type PendingToolApprovalView,
  type ResolvedFeishuApprovalOrigin,
  type ResolvedToolApprovalView,
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000
const MAX_RECENT_RESOLVED = 50
const MAX_SESSION_GRANT_ENTRIES = 500
const MAX_RECENT_SCOPE_MARKERS = 500

interface PendingApprovalRecord {
  readonly view: PendingToolApprovalView
  readonly origin: LarkReminderOrigin
  readonly bot: LarkBotConfig
  cardMessageId?: string
  cardDeliveryError?: string
  settled: boolean
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  readonly resolve: (result: {
    readonly outcome: ApprovalBridgeOutcome
    readonly grantScope?: 'once' | 'session'
    readonly status: LarkApprovalResolutionStatus
  }) => void
}

/**
 * Interactive Human-in-the-Loop (HITL) approval closed loop for Feishu-bound sessions.
 *
 * Bridges DSH `approval/request` waterfall events (ACP `session/request_permission`,
 * Codex `item/*\/requestApproval`, and native DSH `AgentLoop` tools) plus explicit
 * CLI `workmate approval request` calls to Feishu Schema 2.0 interactive cards with
 * in-place status patching, requester/admin authorization, session-level grant caching,
 * fail-closed timeouts, and Owner Web UI fallback.
 */
export class FeishuApprovalService {
  private readonly pending = new Map<string, PendingApprovalRecord>()
  private readonly recent: ResolvedToolApprovalView[] = []
  private readonly sessionToolGrants = new Map<string, Set<string>>()
  private readonly lastDecisionScopes = new Map<string, 'once' | 'session'>()
  private unsubWaterfall?: () => void
  private disposed = false

  constructor(private readonly host: FeishuApprovalServiceHost) {}

  start(): void {
    this.disposed = false
    try {
      this.host.ctx.provide('workmateApprovalScope' as never, {
        consumeGrantScope: (sessionId: string, toolName: string, callId?: string) =>
          this.consumeGrantScope(sessionId, toolName, callId),
      } as never)
    } catch {
      // Ignore duplicate provide in shared test contexts.
    }

    const onFn = (this.host.ctx as unknown as {
      on?: (
        event: string,
        listener: (
          req: {
            readonly agent?: { readonly session?: { readonly id?: string } }
            readonly toolName: string
            readonly callId?: string
            readonly reason?: string
            readonly signal?: AbortSignal
          },
          next: () => Promise<ApprovalBridgeOutcome>,
        ) => Promise<ApprovalBridgeOutcome>,
        prepend?: boolean,
      ) => () => void
    }).on

    if (typeof onFn === 'function') {
      // Register with `prepend = true` so Feishu-bound sessions always enter the Feishu
      // card loop before remote Web UI answerers, while non-Feishu sessions delegate via `next()`.
      this.unsubWaterfall = onFn.call(
        this.host.ctx,
        'approval/request',
        async (req, next) => {
          if (this.disposed) return 'cancelled'
          const sessionId = String(req.agent?.session?.id ?? '').trim()
          if (!sessionId || !this.resolveFeishuOrigin(sessionId)) {
            return await next()
          }
          const res = await this.requestForSession({
            sessionId,
            toolName: req.toolName,
            ...(req.callId ? { callId: String(req.callId) } : {}),
            ...(req.reason ? { reason: req.reason } : {}),
            ...(req.signal ? { signal: req.signal } : {}),
          })
          return res.outcome
        },
        true,
      )
    }
  }

  dispose(): void {
    this.disposed = true
    try {
      this.unsubWaterfall?.()
    } catch {
      // Ignore unsubscribe errors during plugin teardown.
    }
    this.unsubWaterfall = undefined
    for (const id of [...this.pending.keys()]) {
      this.settlePending(id, {
        outcome: 'cancelled',
        status: 'cancelled',
        operatorLabel: '系统关闭',
      })
    }
    this.sessionToolGrants.clear()
    this.lastDecisionScopes.clear()
  }

  clearSessionGrants(sessionId: string): void {
    this.sessionToolGrants.delete(sessionId.trim())
  }

  consumeGrantScope(
    sessionId: string,
    toolName: string,
    callId?: string,
  ): 'once' | 'session' | undefined {
    const cleanSid = sessionId.trim()
    const exactKey = `${cleanSid}\u0000${toolName}\u0000${callId ?? ''}`
    if (this.lastDecisionScopes.has(exactKey)) {
      const val = this.lastDecisionScopes.get(exactKey)
      this.lastDecisionScopes.delete(exactKey)
      return val
    }
    const fallbackKey = `${cleanSid}\u0000${toolName}\u0000`
    if (this.lastDecisionScopes.has(fallbackKey)) {
      const val = this.lastDecisionScopes.get(fallbackKey)
      this.lastDecisionScopes.delete(fallbackKey)
      return val
    }
    if (this.hasSessionToolGrant(cleanSid, toolName)) {
      return 'session'
    }
    return undefined
  }

  hasPendingForTopic(chatId: string, rootMessageId: string): boolean {
    return hasPendingTopicInteraction(this.pending.values(), chatId, rootMessageId)
  }

  listPending(): PendingToolApprovalView[] {
    return [...this.pending.values()].map((r) => ({
      ...r.view,
      ...(r.cardMessageId ? { cardMessageId: r.cardMessageId } : {}),
      ...(r.cardDeliveryError ? { cardDeliveryError: r.cardDeliveryError } : {}),
    }))
  }

  listRecent(limit = 20): ResolvedToolApprovalView[] {
    return this.recent.slice(0, Math.max(1, Math.min(MAX_RECENT_RESOLVED, limit)))
  }

  hasSessionToolGrant(sessionId: string, toolName: string): boolean {
    const set = this.sessionToolGrants.get(sessionId.trim())
    if (!set) return false
    return set.has('*') || set.has(toolName.trim())
  }

  resolveFeishuOrigin(sessionId: string): ResolvedFeishuApprovalOrigin | null {
    return resolveFeishuApprovalOrigin(this.host, sessionId)
  }

  async requestForSession(input: {
    readonly sessionId: string
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<{
    readonly approvalId?: string
    readonly outcome: ApprovalBridgeOutcome
    readonly grantScope?: 'once' | 'session'
    readonly status: LarkApprovalResolutionStatus
    readonly autoApproved?: boolean
  }> {
    if (this.disposed || input.signal?.aborted) {
      return { outcome: 'cancelled', status: 'cancelled' }
    }
    const cleanSid = input.sessionId.trim()
    const cleanTool = input.toolName.trim() || 'tool'
    const resolved = this.resolveFeishuOrigin(cleanSid)
    if (!resolved) {
      return { outcome: 'unavailable', status: 'rejected' }
    }

    const allowSessionGrant = !isProtectedAdminApprovalTool(cleanTool)

    if (allowSessionGrant && this.hasSessionToolGrant(cleanSid, cleanTool)) {
      this.recordScopeMarker(cleanSid, cleanTool, input.callId, 'session')
      return {
        outcome: 'allowed-once',
        grantScope: 'session',
        status: 'allowed_session',
        autoApproved: true,
      }
    }

    const nowMs = Date.now()
    const timeoutMs = Math.max(
      5_000,
      Math.min(
        30 * 60_000,
        Math.round(input.timeoutMs ?? this.host.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS),
      ),
    )
    const approvalId = `appr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const safeReason = sanitizeApprovalReasonForCard(
      input.reason?.trim() || `请求执行高危或受控操作 \`${cleanTool}\``,
    )
    const sessionUrl = this.host.sessionWebUrl(cleanSid)

    const view: PendingToolApprovalView = {
      id: approvalId,
      sessionId: cleanSid,
      botId: resolved.bot.id,
      botName: resolved.bot.name,
      chatId: resolved.origin.chatId ?? '',
      ...(resolved.origin.chatName ? { chatName: resolved.origin.chatName } : {}),
      chatType: resolved.origin.chatType,
      toolName: cleanTool,
      allowSessionGrant,
      ...(input.callId ? { callId: input.callId } : {}),
      reason: safeReason,
      ...(resolved.requesterOpenId ? { requesterOpenId: resolved.requesterOpenId } : {}),
      ...(resolved.requesterName ? { requesterName: resolved.requesterName } : {}),
      ...(sessionUrl ? { sessionUrl } : {}),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + timeoutMs,
    }

    return await new Promise((resolvePromise) => {
      const record: PendingApprovalRecord = {
        view,
        origin: resolved.origin,
        bot: resolved.bot,
        settled: false,
        resolve: ({ outcome, grantScope, status }) => {
          resolvePromise({
            approvalId,
            outcome,
            ...(grantScope ? { grantScope } : {}),
            status,
          })
        },
      }
      this.pending.set(approvalId, record)
      this.host.onHumanWaitChanged?.({
        sessionId: cleanSid,
        interactionId: approvalId,
        waiting: true,
        kind: 'approval',
      })

      record.timer = setTimeout(() => {
        this.settlePending(approvalId, {
          outcome: 'rejected',
          status: 'timed_out',
          operatorLabel: '超时自动拒绝',
        })
      }, timeoutMs)
      record.timer.unref?.()

      if (input.signal) {
        const onAbort = () => {
          this.settlePending(approvalId, {
            outcome: 'cancelled',
            status: 'cancelled',
            operatorLabel: '轮次中断',
          })
        }
        input.signal.addEventListener('abort', onAbort, { once: true })
        record.cleanupAbort = () => input.signal?.removeEventListener('abort', onAbort)
      }

      const card = buildApprovalCard({
        approvalId,
        toolName: cleanTool,
        allowSessionGrant,
        reason: safeReason,
        ...(resolved.requesterName ? { requesterName: resolved.requesterName } : {}),
        timeoutMinutes: Math.max(1, Math.round(timeoutMs / 60_000)),
        ...(sessionUrl ? { sessionUrl } : {}),
      })

      void this.host
        .sendOriginCard(resolved.origin, card)
        .then((sent) => {
          if (sent.messageId) {
            record.cardMessageId = sent.messageId
            if (record.settled) {
              const latest = this.recent.find((r) => r.id === approvalId)
              if (latest) {
                void this.patchStatusCard(
                  record,
                  latest.status,
                  latest.decidedBy,
                  latest.resolvedAtMs,
                )
              }
            }
          }
          this.recordAudit(
            resolved.bot.id,
            resolved.origin.chatId,
            cleanSid,
            `高危操作待审批 [${cleanTool}]：${safeReason.slice(0, 120)}`,
          )
          if (!record.settled && !this.disposed && resolved.origin.chatId) {
            this.host.onInteractionPending?.({
              sessionId: cleanSid,
              botId: resolved.bot.id,
              chatId: resolved.origin.chatId,
              chatType: resolved.origin.chatType,
              ...(resolved.origin.replyToMessageId
                ? { replyToMessageId: resolved.origin.replyToMessageId }
                : {}),
              kind: 'approval',
            })
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          record.cardDeliveryError = msg
          this.recordAudit(
            resolved.bot.id,
            resolved.origin.chatId,
            cleanSid,
            `发送高危操作审批卡片失败 [${cleanTool}]：${msg}`,
            true,
          )
        })
    })
  }

  async handleCardAction(
    actionValue: Record<string, unknown>,
    meta?: {
      readonly operatorOpenId?: string
      readonly botId?: string
      readonly messageId?: string
    },
  ): Promise<ApprovalCardActionResult | undefined> {
    if (actionValue.kind !== 'dsh_approval') return undefined
    const approvalId =
      typeof actionValue.approvalId === 'string' ? actionValue.approvalId.trim() : ''
    const decision = normalizeApprovalDecision(actionValue.decision)
    if (!approvalId || !decision) {
      return { toast: '无效的审批动作参数', toastType: 'warning' }
    }

    const record = this.pending.get(approvalId)
    if (!record || record.settled) {
      const done = this.recent.find((r) => r.id === approvalId)
      if (done) {
        const label =
          done.status === 'rejected' || done.status === 'timed_out'
            ? '已拒绝'
            : done.status === 'cancelled'
              ? '已取消'
              : '已放行'
        return { toast: `该审批已处理（${label}）`, toastType: 'info' }
      }
      return { toast: '该审批已过期或已处理', toastType: 'info' }
    }

    if (meta?.botId && meta.botId !== record.bot.id) {
      return { toast: '数字伙伴身份不匹配，拒绝操作', toastType: 'warning' }
    }

    const authorized = isOperatorAuthorizedForApproval({
      operatorOpenId: meta?.operatorOpenId,
      bot: record.bot,
      chatType: record.view.chatType,
      ...(record.view.requesterOpenId ? { requesterOpenId: record.view.requesterOpenId } : {}),
      ...(record.origin.userOpenId ? { p2pUserOpenId: record.origin.userOpenId } : {}),
    })
    if (!authorized) {
      return { toast: '仅当前发起人或数字伙伴管理员可审批该高危操作', toastType: 'warning' }
    }

    if (!record.cardMessageId && meta?.messageId?.trim()) {
      record.cardMessageId = meta.messageId.trim()
    }

    const operatorLabel = await this.resolveOperatorLabel(record, meta?.operatorOpenId)
    return this.applyHumanDecision(approvalId, decision, operatorLabel)
  }

  decideFromOwnerWeb(
    approvalId: string,
    rawDecision: unknown,
    operatorLabel = '控制台 Owner',
  ): {
    readonly ok: boolean
    readonly error?: string
    readonly item?: ResolvedToolApprovalView
  } {
    const decision = normalizeApprovalDecision(rawDecision)
    if (!decision) {
      return { ok: false, error: '无效的审批决策，仅支持 allow_once / allow_session / reject' }
    }
    const cleanId = approvalId.trim()
    const record = this.pending.get(cleanId)
    if (!record || record.settled) {
      return { ok: false, error: '审批请求不存在或已结束' }
    }
    if (decision === 'allow_session' && !record.view.allowSessionGrant) {
      return {
        ok: false,
        error: '该高危操作不支持「本会话允许」，请使用「允许本次」或「拒绝」',
      }
    }
    this.applyHumanDecision(cleanId, decision, operatorLabel)
    const resolved = this.recent.find((r) => r.id === cleanId)
    return { ok: true, ...(resolved ? { item: resolved } : {}) }
  }

  private async resolveOperatorLabel(
    record: PendingApprovalRecord,
    operatorOpenId: string | undefined,
  ): Promise<string> {
    const op = operatorOpenId?.trim() || ''
    if (!op) return '授权成员'
    if (record.view.chatId && this.host.resolveMemberName) {
      try {
        const resolvedName = await this.host.resolveMemberName(
          record.bot.id,
          record.view.chatId,
          op,
        )
        if (resolvedName) return resolvedName
      } catch {
        // Fallback to cached requesterName when directory lookup fails.
      }
    }
    if (record.view.requesterOpenId === op && record.view.requesterName) {
      return record.view.requesterName
    }
    return op
  }

  private applyHumanDecision(
    approvalId: string,
    decision: LarkApprovalDecision,
    operatorLabel: string,
  ): ApprovalCardActionResult {
    const record = this.pending.get(approvalId)
    if (!record || record.settled) {
      return { toast: '该审批已处理', toastType: 'info' }
    }

    if (decision === 'allow_session') {
      if (!record.view.allowSessionGrant) {
        return {
          toast: '该高危操作不支持「本会话允许」，请点击「允许本次」或「拒绝」',
          toastType: 'warning',
        }
      }
      this.grantSessionTool(record.view.sessionId, record.view.toolName)
      this.recordScopeMarker(
        record.view.sessionId,
        record.view.toolName,
        record.view.callId,
        'session',
      )
      this.settlePending(approvalId, {
        outcome: 'allowed-once',
        grantScope: 'session',
        status: 'allowed_session',
        operatorLabel,
      })
      return { toast: `已批准本会话放行 ${record.view.toolName}`, toastType: 'success' }
    }

    if (decision === 'allow_once') {
      this.recordScopeMarker(
        record.view.sessionId,
        record.view.toolName,
        record.view.callId,
        'once',
      )
      this.settlePending(approvalId, {
        outcome: 'allowed-once',
        grantScope: 'once',
        status: 'allowed_once',
        operatorLabel,
      })
      return { toast: `已允许本次执行 ${record.view.toolName}`, toastType: 'success' }
    }

    this.settlePending(approvalId, {
      outcome: 'rejected',
      status: 'rejected',
      operatorLabel,
    })
    return { toast: `已拒绝执行 ${record.view.toolName}`, toastType: 'info' }
  }

  private grantSessionTool(sessionId: string, toolName: string): void {
    const cleanSid = sessionId.trim()
    const cleanTool = toolName.trim()
    if (!cleanSid || !cleanTool || isProtectedAdminApprovalTool(cleanTool)) return
    let set = this.sessionToolGrants.get(cleanSid)
    if (!set) {
      if (this.sessionToolGrants.size >= MAX_SESSION_GRANT_ENTRIES) {
        const oldest = this.sessionToolGrants.keys().next().value
        if (oldest !== undefined) this.sessionToolGrants.delete(oldest)
      }
      set = new Set<string>()
      this.sessionToolGrants.set(cleanSid, set)
    }
    set.add(cleanTool)
  }

  private recordScopeMarker(
    sessionId: string,
    toolName: string,
    callId: string | undefined,
    scope: 'once' | 'session',
  ): void {
    if (this.lastDecisionScopes.size >= MAX_RECENT_SCOPE_MARKERS) {
      const oldest = this.lastDecisionScopes.keys().next().value
      if (oldest !== undefined) this.lastDecisionScopes.delete(oldest)
    }
    this.lastDecisionScopes.set(`${sessionId}\u0000${toolName}\u0000${callId ?? ''}`, scope)
  }

  private settlePending(
    approvalId: string,
    settlement: {
      readonly outcome: ApprovalBridgeOutcome
      readonly grantScope?: 'once' | 'session'
      readonly status: LarkApprovalResolutionStatus
      readonly operatorLabel?: string
    },
  ): void {
    const record = this.pending.get(approvalId)
    if (!record || record.settled) return
    record.settled = true
    this.pending.delete(approvalId)
    this.host.onHumanWaitChanged?.({
      sessionId: record.view.sessionId,
      interactionId: approvalId,
      waiting: false,
      kind: 'approval',
    })
    if (record.timer) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
    record.cleanupAbort?.()
    record.cleanupAbort = undefined

    const resolvedAtMs = Date.now()
    const resolvedView: ResolvedToolApprovalView = {
      ...record.view,
      ...(record.cardMessageId ? { cardMessageId: record.cardMessageId } : {}),
      ...(record.cardDeliveryError ? { cardDeliveryError: record.cardDeliveryError } : {}),
      status: settlement.status,
      resolvedAtMs,
      ...(settlement.operatorLabel ? { decidedBy: settlement.operatorLabel } : {}),
    }
    this.recent.unshift(resolvedView)
    if (this.recent.length > MAX_RECENT_RESOLVED) {
      this.recent.length = MAX_RECENT_RESOLVED
    }

    if (record.cardMessageId) {
      void this.patchStatusCard(record, settlement.status, settlement.operatorLabel, resolvedAtMs)
    }

    this.recordAudit(
      record.bot.id,
      record.view.chatId,
      record.view.sessionId,
      `高危操作审批结果 [${record.view.toolName}] -> ${settlement.status}${
        settlement.operatorLabel ? ` (${settlement.operatorLabel})` : ''
      }`,
    )

    if (!this.disposed && record.view.chatId) {
      this.host.onInteractionSettled?.({
        sessionId: record.view.sessionId,
        botId: record.bot.id,
        chatId: record.view.chatId,
        chatType: record.view.chatType,
        ...(record.origin.replyToMessageId
          ? { replyToMessageId: record.origin.replyToMessageId }
          : {}),
        kind: 'approval',
      })
    }

    record.resolve({
      outcome: settlement.outcome,
      ...(settlement.grantScope ? { grantScope: settlement.grantScope } : {}),
      status: settlement.status,
    })
  }

  private async patchStatusCard(
    record: PendingApprovalRecord,
    status: LarkApprovalResolutionStatus,
    operatorLabel: string | undefined,
    resolvedAtMs: number,
  ): Promise<void> {
    if (!record.cardMessageId) return
    const card = buildApprovalStatusCard({
      toolName: record.view.toolName,
      reason: record.view.reason,
      status,
      ...(operatorLabel ? { operatorLabel } : {}),
      resolvedAtText: formatApprovalClock(resolvedAtMs),
      ...(record.view.sessionUrl ? { sessionUrl: record.view.sessionUrl } : {}),
    })
    try {
      await this.host.patchOriginCard(record.bot.id, record.cardMessageId, card)
    } catch {
      // Ignore message patch race (e.g. card deleted or bot stopped).
    }
  }

  private recordAudit(
    botId: string,
    chatId: string | undefined,
    sessionId: string,
    summary: string,
    isError = false,
  ): void {
    try {
      this.host.store.recordEvent({
        botId,
        ...(chatId ? { chatId } : {}),
        sessionId,
        kind: isError ? 'error' : 'lifecycle',
        summary,
      })
    } catch {
      // Ignore non-critical audit persistence errors so approval settlement never blocks.
    }
  }
}
