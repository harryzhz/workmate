import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FeishuApprovalService,
  LarkBridgeStore,
  dispatchLarkApiRequest,
  isOperatorAuthorizedForApproval,
  type ApprovalBridgeOutcome,
  type LarkBridgeManager,
} from '../src/index.js'

function createFakeContext() {
  const provided = new Map<string, unknown>()
  const listeners: Array<{
    event: string
    fn: (req: unknown, next: () => Promise<ApprovalBridgeOutcome>) => Promise<ApprovalBridgeOutcome>
  }> = []

  const ctx = {
    provide: (name: string, val: unknown) => {
      provided.set(name, val)
    },
    get: (name: string) => provided.get(name),
    on: (
      event: string,
      fn: (req: unknown, next: () => Promise<ApprovalBridgeOutcome>) => Promise<ApprovalBridgeOutcome>,
      prepend?: boolean,
    ) => {
      const entry = { event, fn }
      if (prepend) listeners.unshift(entry)
      else listeners.push(entry)
      return () => {
        const idx = listeners.indexOf(entry)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
    dispatchWaterfall: async (
      event: string,
      req: unknown,
      fallback: () => Promise<ApprovalBridgeOutcome> = async () => 'unavailable',
    ): Promise<ApprovalBridgeOutcome> => {
      const chain = listeners.filter((l) => l.event === event).map((l) => l.fn)
      let i = 0
      const next = async (): Promise<ApprovalBridgeOutcome> => {
        const fn = chain[i++]
        if (!fn) return await fallback()
        return await fn(req, next)
      }
      return await next()
    },
  }

  return { ctx: ctx as unknown as Context, provided, dispatchWaterfall: ctx.dispatchWaterfall }
}

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function createTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'wm-approval-test-'))
  tempDirs.push(dir)
  const store = new LarkBridgeStore(dir)
  openStores.push(store)
  store.upsertBot({
    id: 'bot_alpha',
    name: 'Alpha',
    larkAppId: 'cli_test_alpha',
    larkAppSecret: 'sec_test_alpha',
    defaultWorkingDir: dir,
    adminUsers: ['ou_admin'],
  })
  return store
}

afterEach(() => {
  vi.useRealTimers()
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('FeishuApprovalService interactive HITL closed loop', () => {
  it('preempts earlier waterfall listeners for Feishu sessions while delegating Web sessions via next()', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const webUiAnswerer = vi.fn(async () => 'allowed-once' as ApprovalBridgeOutcome)
    ;(fake.ctx as unknown as { on: (e: string, fn: typeof webUiAnswerer) => void }).on(
      'approval/request',
      webUiAnswerer,
    )

    const sentCards: Array<{ origin: unknown; card: Record<string, unknown> }> = []
    const patchedCards: Array<{ botId: string; messageId: string; card: Record<string, unknown> }> = []

    const service = new FeishuApprovalService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
      getExecutingTurnContext: (sid) =>
        sid === 'sess_feishu'
          ? {
              botId: 'bot_alpha',
              larkAppId: 'cli_test_alpha',
              chatId: 'oc_team',
              chatType: 'group',
              chatName: '研发测试群',
              senderOpenId: 'ou_requester',
              senderName: 'Alex Chen',
              routeKey: 'bot_alpha:oc_team:om_root_1',
              messageId: 'om_msg_1',
              replyMode: 'new-topic',
              replyToMessageId: 'om_root_1',
              replyInThread: true,
            }
          : undefined,
      sendOriginCard: async (origin, card) => {
        sentCards.push({ origin, card })
        return { messageId: 'om_card_1' }
      },
      patchOriginCard: async (botId, messageId, card) => {
        patchedCards.push({ botId, messageId, card })
      },
      resolveMemberName: async (_b, _c, openId) => (openId === 'ou_admin' ? 'Sam Admin' : undefined),
    })
    service.start()

    // Non-Feishu Web/Desktop session passes straight through to next()
    const webOutcome = await fake.dispatchWaterfall('approval/request', {
      agent: { session: { id: 'sess_web_only' } },
      toolName: 'bash',
      reason: 'web turn',
    })
    expect(webOutcome).toBe('allowed-once')
    expect(webUiAnswerer).toHaveBeenCalledTimes(1)
    expect(sentCards).toHaveLength(0)

    // Feishu-bound session is intercepted FIRST (prepend=true) before webUiAnswerer
    const feishuPromise = fake.dispatchWaterfall('approval/request', {
      agent: { session: { id: 'sess_feishu' } },
      toolName: 'bash',
      callId: 'call_1',
      reason: '运行高危清理脚本',
    })

    // Wait a microtask for pending registration & card send
    await Promise.resolve()
    await Promise.resolve()

    expect(webUiAnswerer).toHaveBeenCalledTimes(1)
    expect(sentCards).toHaveLength(1)
    const pending = service.listPending()
    expect(pending).toHaveLength(1)
    const approvalId = pending[0]!.id

    // Unauthorized peer click is rejected without settling approval
    const unauth = await service.handleCardAction(
      { kind: 'dsh_approval', approvalId, decision: 'allow_once' },
      { operatorOpenId: 'ou_stranger', botId: 'bot_alpha' },
    )
    expect(unauth?.toastType).toBe('warning')
    expect(service.listPending()).toHaveLength(1)

    // Bot mismatch is rejected
    const wrongBot = await service.handleCardAction(
      { kind: 'dsh_approval', approvalId, decision: 'allow_once' },
      { operatorOpenId: 'ou_requester', botId: 'bot_other' },
    )
    expect(wrongBot?.toastType).toBe('warning')
    expect(service.listPending()).toHaveLength(1)

    // Authorized admin approves once
    const okClick = await service.handleCardAction(
      { kind: 'dsh_approval', approvalId, decision: 'allow_once' },
      { operatorOpenId: 'ou_admin', botId: 'bot_alpha', messageId: 'om_card_1' },
    )
    expect(okClick?.toastType).toBe('success')
    expect(await feishuPromise).toBe('allowed-once')

    // Bridge exposes grant scope for ACP/Codex runtime consumption
    const scopeSvc = fake.provided.get('workmateApprovalScope') as {
      consumeGrantScope: (sid: string, tool: string, callId?: string) => string | undefined
    }
    expect(scopeSvc.consumeGrantScope('sess_feishu', 'bash', 'call_1')).toBe('once')
    expect(patchedCards).toHaveLength(1)
    expect((patchedCards[0]!.card.header as { template: string }).template).toBe('green')

    service.dispose()
  })

  it('caches allow_session grants, auto-approves subsequent calls, and clears on session disposal', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    let sendCount = 0

    store.upsertBinding({
      routeKey: 'bot_alpha:oc_p2p:p2p',
      botId: 'bot_alpha',
      botName: 'Alpha',
      larkAppId: 'cli_test_alpha',
      chatType: 'p2p',
      chatId: 'oc_p2p',
      userOpenId: 'ou_p2p_peer',
      userName: 'Lin Xiao',
      workspaceName: 'ws',
      sessionId: 'sess_p2p',
      agentPreset: 'standard',
      workingDir: '/Users/demo/ws',
      trigger: 'p2p',
      createdAtMs: Date.now(),
      lastActiveAtMs: Date.now(),
    })

    const service = new FeishuApprovalService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: () => undefined,
      getExecutingTurnContext: () => undefined,
      sendOriginCard: async () => {
        sendCount += 1
        return { messageId: `om_card_${sendCount}` }
      },
      patchOriginCard: async () => {},
    })
    service.start()

    // First call triggers interactive card; P2P binding owner approves for entire session
    const firstPromise = service.requestForSession({
      sessionId: 'sess_p2p',
      toolName: 'deploy',
      callId: 'c1',
      reason: '触发发布',
    })
    const firstId = service.listPending()[0]!.id
    const click = await service.handleCardAction(
      { kind: 'dsh_approval', approvalId: firstId, decision: 'allow_session' },
      { operatorOpenId: 'ou_p2p_peer', botId: 'bot_alpha', messageId: 'om_card_1' },
    )
    expect(click?.toastType).toBe('success')
    const firstRes = await firstPromise
    expect(firstRes).toMatchObject({
      outcome: 'allowed-once',
      grantScope: 'session',
      status: 'allowed_session',
    })
    expect(service.consumeGrantScope('sess_p2p', 'deploy', 'c1')).toBe('session')

    // Second call for same tool auto-approves without sending another card
    const secondRes = await service.requestForSession({
      sessionId: 'sess_p2p',
      toolName: 'deploy',
      callId: 'c2',
    })
    expect(secondRes).toMatchObject({
      outcome: 'allowed-once',
      grantScope: 'session',
      status: 'allowed_session',
      autoApproved: true,
    })
    expect(sendCount).toBe(1)

    // Clearing session grants requires fresh approval again
    service.clearSessionGrants('sess_p2p')
    expect(service.hasSessionToolGrant('sess_p2p', 'deploy')).toBe(false)
    service.dispose()
  })

  it('fails closed on timeout, aborts cleanly on AbortSignal, and surfaces cardDeliveryError for Owner Web fallback', async () => {
    vi.useFakeTimers()
    const store = createTestStore()
    const fake = createFakeContext()
    const patched: Array<{ statusTitle: string }> = []

    store.upsertBinding({
      routeKey: 'bot_alpha:oc_team',
      aliasRouteKeys: ['bot_alpha:oc_team:om_thread_9'],
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: 'ws',
      sessionId: 'sess_grp',
      agentPreset: 'standard',
      workingDir: '/Users/demo/ws',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActiveAtMs: Date.now(),
    })

    let failSend = false
    const service = new FeishuApprovalService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: () => undefined,
      getExecutingTurnContext: () => undefined,
      sendOriginCard: async () => {
        if (failSend) throw new Error('feishu_api_503')
        return { messageId: 'om_card_timeout' }
      },
      patchOriginCard: async (_b, _m, card) => {
        patched.push({ statusTitle: String((card.header as { title: { content: string } }).title.content) })
      },
    })
    service.start()

    // 1. Timeout fails closed
    const timeoutPromise = service.requestForSession({
      sessionId: 'sess_grp',
      toolName: 'rm_rf',
      timeoutMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    const timedOut = await timeoutPromise
    expect(timedOut).toMatchObject({ outcome: 'rejected', status: 'timed_out' })
    expect(patched.some((p) => p.statusTitle.includes('审批超时已拒绝'))).toBe(true)

    // 2. AbortSignal cancels immediately
    const ac = new AbortController()
    const abortPromise = service.requestForSession({
      sessionId: 'sess_grp',
      toolName: 'shell',
      signal: ac.signal,
    })
    ac.abort()
    const aborted = await abortPromise
    expect(aborted).toMatchObject({ outcome: 'cancelled', status: 'cancelled' })

    // 3. Card send error surfaces cardDeliveryError while Owner Web UI can still approve
    failSend = true
    const webFallbackPromise = service.requestForSession({
      sessionId: 'sess_grp',
      toolName: 'git_push',
      reason: '推送发布标签',
    })
    await Promise.resolve()
    await Promise.resolve()
    const pendingItem = service.listPending()[0]!
    expect(pendingItem.cardDeliveryError).toContain('feishu_api_503')
    const decided = service.decideFromOwnerWeb(pendingItem.id, 'allow_once')
    expect(decided.ok).toBe(true)
    expect(decided.item?.decidedBy).toBe('控制台 Owner')
    expect(await webFallbackPromise).toMatchObject({ outcome: 'allowed-once', status: 'allowed_once' })

    service.dispose()
  })

  it('enforces authorization rules for group requester, admins, and background turns', () => {
    const store = createTestStore()
    const bot = store.getBot('bot_alpha')!
    expect(
      isOperatorAuthorizedForApproval({
        operatorOpenId: 'ou_admin',
        bot,
        chatType: 'group',
        requesterOpenId: 'ou_user_a',
      }),
    ).toBe(true)
    expect(
      isOperatorAuthorizedForApproval({
        operatorOpenId: 'ou_user_a',
        bot,
        chatType: 'group',
        requesterOpenId: 'ou_user_a',
      }),
    ).toBe(true)
    expect(
      isOperatorAuthorizedForApproval({
        operatorOpenId: 'ou_user_b',
        bot,
        chatType: 'group',
        requesterOpenId: 'ou_user_a',
      }),
    ).toBe(false)
    // Background group turn with adminUsers configured rejects non-admin
    expect(
      isOperatorAuthorizedForApproval({
        operatorOpenId: 'ou_user_b',
        bot,
        chatType: 'group',
      }),
    ).toBe(false)
  })

  it('enforces HTTP route auth policies for /approvals, /approvals/:id/decide, and /agent/approval/request', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const service = new FeishuApprovalService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: () => undefined,
      getExecutingTurnContext: () => undefined,
      sendOriginCard: async () => ({ messageId: 'om_route_card' }),
      patchOriginCard: async () => {},
    })
    service.start()

    store.upsertBinding({
      routeKey: 'bot_alpha:oc_team',
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: 'ws',
      sessionId: 'sess_route',
      agentPreset: 'standard',
      workingDir: '/Users/demo/ws',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActiveAtMs: Date.now(),
    })

    const manager = {
      approvals: service,
      recordApiTiming: vi.fn(),
      agentRequestApproval: vi.fn(async (input: { sessionId?: string; toolName: string; reason?: string; signal?: AbortSignal }) => {
        return await service.requestForSession({
          sessionId: input.sessionId ?? 'sess_route',
          toolName: input.toolName,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
      }),
    } as unknown as LarkBridgeManager

    // CLI cannot call Owner-only /approvals/:id/decide
    const cliDecide = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/approvals/appr_1/decide',
      body: { decision: 'allow_once' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliDecide.status).toBe(403)

    // CLI without session context is rejected (400)
    const cliNoSess = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/approval/request',
      body: { toolName: 'bash' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliNoSess.status).toBe(400)

    // CLI cross-session body mismatch is rejected (403)
    const cliCrossSess = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/approval/request',
      sessionId: 'sess_route',
      body: { sessionId: 'sess_other', toolName: 'bash' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliCrossSess.status).toBe(403)

    // CLI valid request + Owner Web decide closes the loop with HTTP 200 `{ ok: true, approved: true }`
    const reqPromise = dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/approval/request',
      sessionId: 'sess_route',
      body: { toolName: 'deploy', reason: '更新灰度配置' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    await Promise.resolve()

    const listRes = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'GET',
      path: '/approvals',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(listRes.status).toBe(200)
    const pendingList = (listRes.payload as { pending: Array<{ id: string }> }).pending
    expect(pendingList).toHaveLength(1)

    const decideRes = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: `/approvals/${pendingList[0]!.id}/decide`,
      body: { decision: 'reject' },
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(decideRes.status).toBe(200)

    const finalRes = await reqPromise
    expect(finalRes.status).toBe(200)
    expect(finalRes.payload).toMatchObject({
      ok: true,
      approved: false,
      outcome: 'rejected',
      status: 'rejected',
    })

    service.dispose()
  })

  it('disables allow_session across card rendering, card actions, owner web API, and session cache for protected console-admin and identity tools', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const sentCards: Array<{ origin: unknown; card: Record<string, unknown> }> = []
    const service = new FeishuApprovalService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
      getExecutingTurnContext: (sid) =>
        sid === 'sess_protected'
          ? {
              botId: 'bot_alpha',
              larkAppId: 'cli_test_alpha',
              chatId: 'oc_team',
              chatType: 'group',
              senderOpenId: 'ou_admin',
              senderName: 'Sam Admin',
              routeKey: 'bot_alpha:oc_team:om_root_p',
              messageId: 'om_msg_p',
              replyMode: 'new-topic',
              replyToMessageId: 'om_root_p',
              replyInThread: true,
            }
          : undefined,
      sendOriginCard: async (origin, card) => {
        sentCards.push({ origin, card })
        return { messageId: `om_card_${sentCards.length}` }
      },
      patchOriginCard: async () => {},
    })
    service.start()

    try {
      for (const protectedTool of ['console-admin:delete-bot', 'workmate_identity_auth']) {
        const prevCardCount = sentCards.length
        const req1 = service.requestForSession({
          sessionId: 'sess_protected',
          toolName: protectedTool,
          reason: `执行 ${protectedTool}`,
        })
        await Promise.resolve()
        await Promise.resolve()

        // 1. View exposes allowSessionGrant=false & Feishu card omits allow_session button
        const pending = service.listPending()
        expect(pending).toHaveLength(1)
        expect(pending[0]!.allowSessionGrant).toBe(false)
        const card = sentCards[prevCardCount]!.card as {
          body: {
            elements: Array<{
              columns?: Array<{ elements: Array<{ value?: Record<string, unknown> }> }>
            }>
          }
        }
        const decisions = (card.body.elements[1]?.columns ?? []).map(
          (c) => c.elements[0]?.value?.decision,
        )
        expect(decisions).toEqual(['allow_once', 'reject'])

        // 2. Forged Feishu card action with allow_session is rejected with warning and keeps ticket pending
        const cardRes = await service.handleCardAction(
          { kind: 'dsh_approval', approvalId: pending[0]!.id, decision: 'allow_session' },
          { operatorOpenId: 'ou_admin', botId: 'bot_alpha' },
        )
        expect(cardRes?.toastType).toBe('warning')
        expect(cardRes?.toast).toContain('不支持「本会话允许」')
        expect(service.listPending()).toHaveLength(1)

        // 3. Web/API decideFromOwnerWeb with allow_session is rejected and keeps ticket pending
        const webRes = service.decideFromOwnerWeb(pending[0]!.id, 'allow_session', '控制台 Owner')
        expect(webRes.ok).toBe(false)
        expect(webRes.error).toContain('不支持「本会话允许」')
        expect(service.listPending()).toHaveLength(1)

        // 4. allow_once resolves the first request cleanly
        const allowRes = service.decideFromOwnerWeb(pending[0]!.id, 'allow_once', '控制台 Owner')
        expect(allowRes.ok).toBe(true)
        const res1 = await req1
        expect(res1).toMatchObject({ outcome: 'allowed-once', grantScope: 'once' })
        expect(res1.autoApproved).toBeUndefined()

        // 5. A second request for the same protected tool still requires a fresh approval card
        const req2 = service.requestForSession({
          sessionId: 'sess_protected',
          toolName: protectedTool,
          reason: `再次执行 ${protectedTool}`,
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(service.listPending()).toHaveLength(1)
        service.decideFromOwnerWeb(service.listPending()[0]!.id, 'reject', '控制台 Owner')
        const res2 = await req2
        expect(res2.outcome).toBe('rejected')
      }

      // 6. Normal (non-protected) tool still exposes allowSessionGrant=true and supports allow_session
      const normalReq = service.requestForSession({
        sessionId: 'sess_protected',
        toolName: 'bash',
        reason: '运行构建',
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(service.listPending()[0]!.allowSessionGrant).toBe(true)
      expect(service.decideFromOwnerWeb(service.listPending()[0]!.id, 'allow_session').ok).toBe(true)
      expect((await normalReq).grantScope).toBe('session')
    } finally {
      service.dispose()
    }
  })
})
