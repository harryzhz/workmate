import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkAskUserAnswer, LarkAskUserQuestionItem } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FeishuAskUserService,
  LarkBridgeStore,
  dispatchLarkApiRequest,
  type LarkBridgeManager,
} from '../src/index.js'

function createFakeContext() {
  const services = new Map<string, unknown>()
  const listeners: Array<{
    event: string
    fn: (req: unknown, next: () => Promise<LarkAskUserAnswer>) => Promise<LarkAskUserAnswer>
  }> = []

  const ctx = {
    provide: (name: string, val: unknown) => services.set(name, val),
    get: (name: string) => services.get(name),
    on: (
      event: string,
      fn: (req: unknown, next: () => Promise<LarkAskUserAnswer>) => Promise<LarkAskUserAnswer>,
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
      fallback: () => Promise<LarkAskUserAnswer>,
    ): Promise<LarkAskUserAnswer> => {
      const chain = listeners.filter((l) => l.event === event).map((l) => l.fn)
      let i = 0
      const next = async (): Promise<LarkAskUserAnswer> => {
        const fn = chain[i++]
        if (!fn) return await fallback()
        return await fn(req, next)
      }
      return await next()
    },
  }

  return { ctx: ctx as unknown as Context, services, dispatchWaterfall: ctx.dispatchWaterfall }
}

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function createTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'wm-ask-user-test-'))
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
  while (openStores.length > 0) openStores.pop()?.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('FeishuAskUserService interactive AskUser closed loop', () => {
  it('preempts Web answerers for Feishu sessions, supports quick option & custom form, and passes Web sessions through', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const webAnswerer = vi.fn(async () => ({ answers: [{ id: 'q1', selected: ['WebChoice'] }] }))
    ;(fake.ctx as unknown as { on: (e: string, fn: typeof webAnswerer) => void }).on(
      'user-questions/request',
      webAnswerer,
    )

    const sentCards: Array<Record<string, unknown>> = []
    const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = []

    const service = new FeishuAskUserService({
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
      sendOriginCard: async (_origin, card) => {
        sentCards.push(card)
        return { messageId: `om_ask_card_${sentCards.length}` }
      },
      patchOriginCard: async (_botId, messageId, card) => {
        patchedCards.push({ messageId, card })
      },
    })
    service.start()

    // Non-Feishu Web session passes through to next()
    const webRes = await fake.dispatchWaterfall(
      'user-questions/request',
      {
        agent: { session: { id: 'sess_web' } },
        questions: [{ id: 'q1', question: 'Web Q', options: [{ label: 'WebChoice' }] }],
      },
      async () => ({ answers: [] }),
    )
    expect(webRes.answers[0]?.selected).toEqual(['WebChoice'])
    expect(webAnswerer).toHaveBeenCalledTimes(1)
    expect(sentCards).toHaveLength(0)

    // Feishu session: 1-click quick option
    const q1Promise = fake.dispatchWaterfall(
      'user-questions/request',
      {
        agent: { session: { id: 'sess_feishu' } },
        questions: [
          {
            id: 'mode',
            header: '模式',
            question: '选择执行模式',
            options: [{ label: '快速模式' }, { label: '严谨模式' }],
          },
        ],
      },
      async () => ({ answers: [] }),
    )
    await Promise.resolve()

    const pending1 = service.listPending()[0]!
    expect(pending1.questions[0]?.id).toBe('mode')

    // Unauthorized stranger is blocked
    const unauth = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_stranger',
      actionValue: {
        kind: 'dsh_ask_user',
        questionId: pending1.id,
        mode: 'quick_option',
        itemId: 'mode',
        optionIndex: 1,
      },
    })
    expect(unauth?.toastType).toBe('warning')
    expect(service.listPending()).toHaveLength(1)

    // Requester clicks option 1 ("严谨模式") -> returns synchronous status card without duplicate async PATCH
    const okClick = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_requester',
      messageId: 'om_ask_card_1',
      actionValue: {
        kind: 'dsh_ask_user',
        questionId: pending1.id,
        mode: 'quick_option',
        itemId: 'mode',
        optionIndex: 1,
      },
    })
    expect(okClick?.toastType).toBe('success')
    expect(okClick?.card).toBeDefined()
    expect((okClick?.card as { header?: { template?: string } }).header?.template).toBe('green')
    expect(JSON.stringify(okClick?.card)).toContain('严谨模式')
    expect(await q1Promise).toEqual({
      answers: [{ id: 'mode', selected: ['严谨模式'] }],
    })
    expect(patchedCards).toHaveLength(0)

    // Repeated click on settled card refreshes status card synchronously
    const repeatClick = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_requester',
      actionValue: {
        kind: 'dsh_ask_user',
        questionId: pending1.id,
        mode: 'quick_option',
        itemId: 'mode',
        optionIndex: 0,
      },
    })
    expect(repeatClick?.toastType).toBe('info')
    expect(repeatClick?.card).toBeDefined()

    // Second Feishu question: multi-question + multi-select + required + button name fallback
    const q2Promise = fake.dispatchWaterfall(
      'user-questions/request',
      {
        agent: { session: { id: 'sess_feishu' } },
        questions: [
          {
            id: 'branch',
            header: '分支',
            question: '目标发布分支？',
            required: true,
            options: [{ label: 'main' }, { label: 'release' }],
          },
          {
            id: 'checks',
            header: '检查项',
            question: '需要执行哪些检查？',
            multiSelect: true,
            options: [{ label: '单测' }, { label: 'E2E' }],
          },
        ],
      },
      async () => ({ answers: [] }),
    )
    await Promise.resolve()
    const pending2 = service.listPending()[0]!

    const emptyForm = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_admin',
      actionValue: { kind: 'dsh_ask_user', questionId: pending2.id, mode: 'form' },
      formValue: { sel_1: ['0'], custom_0: '   ' },
    })
    expect(emptyForm?.toastType).toBe('warning')
    expect(emptyForm?.toast).toContain('以下必填项尚未作答')
    expect(service.listPending()).toHaveLength(1)

    // Fallback identification via button name `ask_submit_<questionId>` when actionValue.kind is absent
    const customForm = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_admin',
      messageId: 'om_ask_card_2',
      name: `ask_submit_${pending2.id}`,
      actionValue: {},
      formValue: { custom_0: 'hotfix/2026-11', sel_1: '["0","1"]', custom_1: '冒烟' },
    })
    expect(customForm?.toastType).toBe('success')
    expect(customForm?.card).toBeDefined()
    expect(JSON.stringify(customForm?.card)).toContain('hotfix/2026-11')
    expect(JSON.stringify(customForm?.card)).toContain('＋ 补充新选项：冒烟')
    expect(await q2Promise).toEqual({
      answers: [
        { id: 'branch', selected: [], custom: 'hotfix/2026-11' },
        { id: 'checks', selected: ['单测', 'E2E'], custom: '冒烟' },
      ],
    })
    expect(patchedCards).toHaveLength(0)

    // Third Feishu question answered via Owner Web still enforces required check and uses async patchOriginCard
    const q3Promise = fake.dispatchWaterfall(
      'user-questions/request',
      {
        agent: { session: { id: 'sess_feishu' } },
        questions: [
          {
            id: 'env',
            header: '环境',
            question: '选择环境',
            required: true,
            options: [{ label: 'Staging' }, { label: 'Prod' }],
          },
        ],
      },
      async () => ({ answers: [] }),
    )
    await Promise.resolve()
    const pending3 = service.listPending()[0]!
    const webMissing = service.answerFromOwnerWeb(pending3.id, {
      answers: [{ id: 'env', selected: [] }],
    })
    expect(webMissing.ok).toBe(false)
    expect(webMissing.error).toContain('以下必填项尚未作答')

    const webOk = service.answerFromOwnerWeb(pending3.id, {
      answers: [{ id: 'env', selected: ['Staging'] }],
    })
    expect(webOk.ok).toBe(true)
    expect(await q3Promise).toEqual({
      answers: [{ id: 'env', selected: ['Staging'] }],
    })
    expect(patchedCards).toHaveLength(1)

    service.dispose()
  })

  it('transitions timed ask_user_question into continued late-reply mode on ASK_TIMED_OUT and steers via userQuestions.answer()', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const lateAnswerSpy = vi.fn(() => true)
    fake.services.set('userQuestions', { answer: lateAnswerSpy })

    store.upsertBinding({
      routeKey: 'bot_alpha:oc_team',
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      chatType: 'group',
      chatId: 'oc_team',
      workspaceName: 'ws',
      sessionId: 'sess_timed',
      agentPreset: 'standard',
      workingDir: '/Users/demo/ws',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActiveAtMs: Date.now(),
    })

    const service = new FeishuAskUserService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: () => undefined,
      getExecutingTurnContext: () => undefined,
      sendOriginCard: async () => ({ messageId: 'om_timed_card' }),
      patchOriginCard: async () => {},
    })
    service.start()

    const ac = new AbortController()
    const fakeAgent = { session: { id: 'sess_timed' } }
    const reqPromise = fake.dispatchWaterfall(
      'user-questions/request',
      {
        agent: fakeAgent,
        questions: [{ id: 'choice', question: '请选择颜色', options: [{ label: '蓝' }, { label: '绿' }] }],
        signal: ac.signal,
        wait: { callId: 'call_timed_1', timed: true },
      },
      async () => ({ answers: [] }),
    )
    await Promise.resolve()

    // Simulate DSH TimedQuestionWait expiring with ASK_TIMED_OUT
    const timeoutErr = Object.assign(new Error('timed out'), {
      name: 'UserQuestionError',
      code: 'ASK_TIMED_OUT',
    })
    ac.abort(timeoutErr)

    await expect(reqPromise).rejects.toMatchObject({ code: 'ASK_TIMED_OUT' })

    // Card MUST remain pending in `continued` mode!
    const continuedPending = service.listPending()
    expect(continuedPending).toHaveLength(1)
    expect(continuedPending[0]?.mode).toBe('continued')

    // User clicks option later -> steers into live agent via ctx.userQuestions.answer()
    const lateClick = await service.handleCardAction({
      botId: 'bot_alpha',
      larkAppId: 'cli_test_alpha',
      operatorOpenId: 'ou_admin',
      actionValue: {
        kind: 'dsh_ask_user',
        questionId: continuedPending[0]!.id,
        mode: 'quick_option',
        itemId: 'choice',
        optionIndex: 0,
      },
    })
    expect(lateClick?.toastType).toBe('success')
    expect(lateAnswerSpy).toHaveBeenCalledWith(fakeAgent, 'call_timed_1', {
      answers: [{ id: 'choice', selected: ['蓝'] }],
    })
    expect(service.listPending()).toHaveLength(0)

    service.dispose()
  })

  it('enforces HTTP auth policies for /questions, /questions/:id/answer, and /agent/ask-user', async () => {
    const store = createTestStore()
    const fake = createFakeContext()
    const service = new FeishuAskUserService({
      ctx: fake.ctx,
      store,
      sessionWebUrl: () => undefined,
      getExecutingTurnContext: () => undefined,
      sendOriginCard: async () => ({ messageId: 'om_route_q' }),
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
      sessionId: 'sess_route_q',
      agentPreset: 'standard',
      workingDir: '/Users/demo/ws',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActiveAtMs: Date.now(),
    })

    const manager = {
      questions: service,
      recordApiTiming: vi.fn(),
      agentAskUser: vi.fn(
        async (input: { sessionId?: string; questions: readonly LarkAskUserQuestionItem[] }) =>
          await service.requestForSession({
            sessionId: input.sessionId ?? 'sess_route_q',
            questions: input.questions,
          }),
      ),
    } as unknown as LarkBridgeManager

    // CLI cannot call Owner-only /questions/:id/answer
    const cliAnswer = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/questions/ask_1/answer',
      body: { skip: true },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliAnswer.status).toBe(403)

    // CLI without session context gets 400
    const cliNoSess = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/ask-user',
      body: { questions: [{ id: 'q1', question: 'Hi?' }] },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliNoSess.status).toBe(400)

    // CLI cross-session body mismatch gets 403
    const cliCross = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/ask-user',
      sessionId: 'sess_route_q',
      body: { sessionId: 'sess_forged', questions: [{ id: 'q1', question: 'Hi?' }] },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliCross.status).toBe(403)

    // CLI valid ask + Owner Web answer closes the loop
    const reqPromise = dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: '/agent/ask-user',
      sessionId: 'sess_route_q',
      body: {
        questions: [
          { id: 'q1', question: '选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
        ],
      },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    await Promise.resolve()

    const listRes = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'GET',
      path: '/questions',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(listRes.status).toBe(200)
    const qId = (listRes.payload as { pending: Array<{ id: string }> }).pending[0]!.id

    const ownerRes = await dispatchLarkApiRequest(fake.ctx, manager, {
      method: 'POST',
      path: `/questions/${qId}/answer`,
      body: { answers: [{ id: 'q1', selected: ['方案 A'], custom: '附带说明' }] },
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(ownerRes.status).toBe(200)

    const finalRes = await reqPromise
    expect(finalRes.status).toBe(200)
    expect(finalRes.payload).toMatchObject({
      ok: true,
      status: 'answered',
      answers: [{ id: 'q1', selected: ['方案 A'], custom: '附带说明' }],
    })

    service.dispose()
  })
})
