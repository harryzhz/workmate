import { getEventListeners } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkAskUserAnswer, LarkAskUserQuestionItem, LarkContactRequest } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FeishuAskUserService,
  LarkBridgeStore,
  dispatchLarkApiRequest,
  type LarkBridgeManager,
} from '../src/index.js'
import { reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { TopicService } from '../src/topics/topic-service.js'
import { FeishuApprovalService } from '../src/approval-service.js'
import { resolveFeishuApprovalOrigin, type TopicInteraction } from '../src/approval-policy.js'
import { prepareQuestionResume, questionReplyId, resolveQuestionMember } from '../src/ask-user-resume.js'
import {
  buildExecutingTurnContext, extractOriginHumanFromExecutingContext, taintExecutingTurnContextForSteer,
  type ExecutingTurnContext,
} from '../src/inbound/turn-execution-envelope.js'
import { MemberIdentityService, type MemberIdentityServiceHost } from '../src/identity/identity-service.js'
import { resolveCreatorIdentityFromTurn } from '../src/reminders/origin-resolver.js'
import { evaluateAdminCliAccess } from '../src/routes/admin-cli-guard.js'
import { prepareQuestionRetry } from '../src/question-admission.js'
import { loadWaitingQuestions, saveWaitingQuestion } from '../src/storage/waiting-questions.js'
import { runTurnAndCollectReply } from '../src/turn-runner.js'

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

  const emit = (event: string, ...args: unknown[]) => {
    for (const entry of listeners.filter((l) => l.event === event)) Reflect.apply(entry.fn, undefined, args)
  }
  return { ctx: ctx as unknown as Context, services, dispatchWaterfall: ctx.dispatchWaterfall, emit }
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
    groupAccessMode: 'all_joined',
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
      messageId: 'om_ask_card_1',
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
    expect(okClick).toMatchObject({ toastType: 'success', toast: '已收到你的回答' })
    expect(okClick?.card).toBeDefined()
    expect((okClick?.card as { header?: { template?: string } }).header?.template).toBe('green')
    expect(JSON.stringify(okClick?.card)).toContain('严谨模式')
    expect(await q1Promise).toEqual({
      answers: [{ id: 'mode', selected: ['严谨模式'] }],
    })
    expect(patchedCards).toHaveLength(0)

    // Repeated click on settled card refreshes status card synchronously
    const repeatClick = await service.handleCardAction({
      messageId: 'om_ask_card_1',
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
    expect(repeatClick).toMatchObject({ toastType: 'info', toast: '回答已提交，请勿重复提交' })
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
      messageId: 'om_ask_card_2',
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
      getExecutingTurnContext: () => ({
        executionId: 'exec', botId: 'bot_alpha', larkAppId: 'cli_test_alpha',
        chatType: 'group', chatId: 'oc_team', messageId: 'om_root', routeKey: 'bot_alpha:oc_team',
        replyMode: 'chat', replyInThread: false,
      }),
      sendOriginCard: async () => ({ messageId: 'om_timed_card' }),
      patchOriginCard: async () => {},
    })
    service.start()

    const ac = new AbortController()
    const fakeAgent = { session: { id: 'sess_timed' }, status: 'running' }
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
      messageId: 'om_timed_card',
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
    expect(lateClick?.toastType).toBe('info')
    expect(lateClick?.card).toBeUndefined()
    const answers = [{ id: 'choice', selected: ['蓝'] }]
    expect(lateAnswerSpy).toHaveBeenCalledWith(fakeAgent, 'call_timed_1', { answers })
    const native = (callId: string, value = answers) => ({
      id: 'reply', source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', callId, answers: value }) }],
    })
    const message = native('call_timed_1')
    const receipt = { type: 'user/message', data: message }
    fake.emit('agent/inbox/claimed', { agent: fakeAgent, message, turn: 5 })
    fake.emit('session/event', { id: 'elsewhere' }, receipt)
    fake.emit('session/event', fakeAgent.session, { ...receipt, data: native('other') })
    fake.emit('session/event', fakeAgent.session, { ...receipt, data: native('call_timed_1', []) })
    expect(service.listRecent()).toEqual([])
    expect(service.listPending()[0]?.queued).toBe(true)
    expect(loadWaitingQuestions(store.db)[0]?.submission?.answers).toEqual(answers)
    expect(service.answerFromOwnerWeb(continuedPending[0]!.id, { skip: true }).ok).toBe(false)
    expect(lateAnswerSpy).toHaveBeenCalledOnce()
    fake.emit('session/event', fakeAgent.session, receipt)
    fake.emit('session/event', fakeAgent.session, receipt)
    expect(service.listPending()).toHaveLength(0)
    expect(service.listRecent()).toHaveLength(1)
    expect(loadWaitingQuestions(store.db)).toEqual([])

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

function lateFixture(defaultTimeoutMs?: number) {
  const store = createTestStore()
  const fake = createFakeContext()
  const routeKey = 'cli_test_alpha:oc_team:om_root'
  const binding = {
    routeKey, botId: 'bot_alpha', larkAppId: 'cli_test_alpha', chatType: 'group' as const,
    chatId: 'oc_team', workspaceName: 'ws', sessionId: 's1', agentPreset: 'standard',
    workingDir: '/Users/demo/ws', trigger: 'mention', createdAtMs: Date.now(), lastActivityMs: Date.now(),
  }
  store.upsertBinding(binding)
  const host = {
    ctx: fake.ctx, store, sessionWebUrl: () => undefined, getExecutingTurnContext: () => undefined,
    sendOriginCard: vi.fn(async () => ({ messageId: 'om_ask' })), patchOriginCard: vi.fn(async () => {}),
    onHumanWaitChanged: vi.fn(), onInteractionSettled: vi.fn(), defaultTimeoutMs,
    resumeQuestion: vi.fn((job: import('../src/ask-user-resume.js').QuestionResume) => {
      job.onAccepted()
      return true
    }),
  }
  const service = new FeishuAskUserService(host)
  service.start()
  const questions = [{ id: 'q', question: '选色', options: [{ label: '青色' }] }]
  const input = { sessionId: 's1', questions, timeoutMs: 5000 }
  const click = (questionId: string) => ({
    botId: binding.botId, larkAppId: binding.larkAppId, chatId: binding.chatId, messageId: 'om_ask',
    operatorOpenId: 'ou_admin', actionValue: { kind: 'dsh_ask_user', mode: 'quick_option', itemId: 'q', optionIndex: 0, questionId },
  })
  return { host, fake, service, input, binding, click }
}


function memberQuestion(overrides: Partial<ExecutingTurnContext> = {}) {
  vi.useFakeTimers()
  const fixture = lateFixture()
  const { host, binding, input, click, service } = fixture
  const { store } = host
  let turn: ExecutingTurnContext = {
    ...binding, trigger: 'mention', executionId: 'initial', messageId: 'om_root',
    replyMode: 'reply', replyInThread: true, senderType: 'user', batchAllHuman: true,
    senderOpenId: 'ou_peer', senderUnionId: 'on_peer', ...overrides,
  }
  const getExecutingTurnContext = vi.fn(() => turn)
  Object.assign(host, { getExecutingTurnContext })
  host.resumeQuestion.mockImplementation(() => true)
  const wait = async () => {
    const pending = service.requestForSession(input)
    await vi.advanceTimersByTimeAsync(5000)
    const result = await pending
    expect(result.status).toBe('pending')
    return { ...click(result.questionId!), operatorOpenId: 'ou_peer' }
  }
  const resume = () => {
    const job = host.resumeQuestion.mock.calls.at(-1)![0]
    const prepared = prepareQuestionResume({
      store, connections: { getTransport: () => ({}) }, isDisposed: () => false,
    } as never, job)!
    turn = buildExecutingTurnContext(prepared.bot, prepared.msg, prepared.decision)
    job.onAccepted()
    return turn
  }
  return { ...fixture, wait, resume, getExecutingTurnContext }
}

function questionSandbox(
  fixture: ReturnType<typeof memberQuestion>,
  lookup?: MemberIdentityServiceHost['resolveUserUnionId'],
) {
  const { host: { store }, input: { sessionId }, getExecutingTurnContext } = fixture
  const dataDir = dirname(store.db.dbPath)
  const identity = new MemberIdentityService({
    db: store.db, dataDir, endpointFile: join(dataDir, 'test-endpoint.json'), baseEnv: {},
    resolveCliSessionIdentity: () => ({ provided: true, unresolved: false, canonicalSessionId: sessionId }),
    getExecutingTurnContext, resolveQuestionMember: (sid, turn) => resolveQuestionMember(store, sid, turn),
    resolveUserUnionId: lookup,
  })
  const toolName = 'color-cli'
  identity.updateConfig({ enabled: true })
  identity.upsertTool({ name: toolName, mode: 'isolated-home', requireAuth: true, enabled: true })
  const authorize = (unionId: string) => {
    identity.ensureMember({ unionId })
    identity.markGrantAuthorized({ unionIdOrSlug: unionId, toolName })
  }
  return {
    identity, toolName, authorize,
    execute: () => identity.resolveForExecution({ sessionId, toolName }),
    inspect: () => identity.inspectSessionIdentity({ sessionId }),
    dispose: () => { identity.dispose(); fixture.service.dispose() },
  }
}

it.each([
  'known', 'live-control', 'callback', 'profile', 'queued', 'after-reply',
  'live', 'live-denied', 'conflict', 'other-app',
] as const)('checks the actual member and current grant when identity arrives via %s', async scenario => {
  const fixture = memberQuestion({ senderUnionId: scenario === 'known' ? 'on_peer' : undefined })
  const { binding, host, service, wait, resume } = fixture
  const learn = (botId = binding.botId, unionId = 'on_peer') =>
    host.store.upsertSenderProfile({ botId, openId: 'ou_peer', unionId, senderType: 'user' })
  const live = vi.fn(async () => {
    if (scenario === 'live-control') learn()
    return { openId: 'ou_peer', ...(scenario.startsWith('live') ? { unionId: 'on_peer' } : {}) }
  })
  const sandbox = questionSandbox(fixture, live)
  try {
    // Never grant both keys. In the denied case only the obsolete key has access.
    sandbox.authorize(scenario === 'live-denied' ? 'open:ou_peer' : 'on_peer')
    if (scenario === 'live-control') {
      expect(await sandbox.execute()).toMatchObject({ allowed: true, source: 'human_turn', member: { unionId: 'on_peer' } })
    }
    const action = await wait()
    if (scenario === 'profile' || scenario === 'conflict') learn()
    if (scenario === 'other-app') learn('bot_other')
    const operatorUnionId = scenario === 'callback' ? 'on_peer' : scenario === 'conflict' ? 'on_other' : undefined
    const click = { ...action, operatorUnionId }
    await Promise.all([service.handleCardAction(click), service.handleCardAction(click)])
    if (scenario === 'queued') learn()
    resume()
    if (scenario === 'after-reply') learn()
    expect(host.resumeQuestion).toHaveBeenCalledOnce()
    expect(service.listRecent()).toMatchObject([{ status: 'answered' }])
    if (scenario === 'conflict') {
      sandbox.identity.updateConfig({ allowNonHumanServiceIdentity: true, serviceIdentityUnionId: 'on_peer' })
      expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'non_human_turn_denied' })
      expect(await sandbox.inspect()).toMatchObject({ resolved: false })
      return
    }
    const unionId = scenario === 'other-app' ? 'open:ou_peer' : 'on_peer'
    const expected = { source: 'question_reply', member: { unionId } }
    if (scenario === 'live') {
      expect(await sandbox.inspect()).toMatchObject({ resolved: true, unionId })
    }
    const allowed = scenario !== 'live-denied' && scenario !== 'other-app'
    expect(await sandbox.execute()).toMatchObject({ ...expected, allowed, ...(!allowed ? { code: 'auth_required' } : {}) })
    expect(await sandbox.inspect()).toMatchObject({ resolved: true, source: 'question_reply', unionId })
    if (scenario === 'live' || scenario === 'live-denied') {
      expect(live).toHaveBeenCalledExactlyOnceWith(binding.botId, 'ou_peer', binding.larkAppId,
        expect.objectContaining({ signal: expect.any(AbortSignal), deadlineMs: expect.any(Number) }))
    }
    if (scenario === 'other-app') return
    learn(binding.botId, 'on_other')
    expect(await sandbox.inspect()).toMatchObject({ resolved: false })
    expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'non_human_turn_denied' })
  } finally { sandbox.dispose() }
})

describe.each(['execute', 'inspect'] as const)('late-answer request lifetime for %s', mode => {
  it.each(['already-aborted', 'turn-ended', 'caller', 'turn', 'timeout', 'late-success'] as const)(
    'rejects %s without accepting late identity evidence', async change => {
      const fixture = memberQuestion({ senderUnionId: undefined })
      const caller = new AbortController()
      const turn = new AbortController()
      const late = Promise.withResolvers<{ openId: string; unionId: string }>()
      const lookup = vi.fn((_bot, _open, _app, _request?: LarkContactRequest) => late.promise)
      const sandbox = questionSandbox(fixture, lookup)
      const { identity, toolName } = sandbox
      const { sessionId } = fixture.input
      try {
        sandbox.authorize('open:ou_peer')
        sandbox.authorize('on_peer')
        identity.updateConfig({ allowNonHumanServiceIdentity: true, serviceIdentityUnionId: 'on_peer' })
        await fixture.service.handleCardAction(await fixture.wait())
        const current = { ...fixture.resume(), cancelSignal: turn.signal }
        fixture.getExecutingTurnContext.mockReturnValue(current)
        if (change === 'already-aborted') caller.abort()
        if (change === 'turn-ended') turn.abort()
        const manager = { identity, store: fixture.host.store } as unknown as LarkBridgeManager
        const timers = vi.getTimerCount()
        let settled = false
        const pending = dispatchLarkApiRequest(fixture.fake.ctx, manager, {
          ...(mode === 'execute'
            ? { method: 'POST', path: '/agent/identity/resolve', body: { toolName } }
            : { method: 'GET', path: '/agent/identity/me' }),
          sessionId, isCliAuthenticated: true, principalKind: 'cli',
          ...(change === 'timeout' ? {} : { signal: caller.signal }),
        }).finally(() => { settled = true })
        await vi.advanceTimersByTimeAsync(0)
        const preCancelled = change === 'already-aborted' || change === 'turn-ended'
        expect(lookup).toHaveBeenCalledTimes(preCancelled ? 0 : 1)
        const request = lookup.mock.calls[0]?.[3]
        if (!preCancelled) {
          expect(settled).toBe(false)
          expect(request?.signal.aborted).toBe(false)
          expect(request?.deadlineMs).toBe(Date.now() + 10_000)
          if (change === 'timeout') {
            await vi.advanceTimersByTimeAsync(9_999)
            expect(settled).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
          } else if (change === 'turn') turn.abort()
          else {
            if (change === 'late-success') late.resolve({ openId: 'ou_peer', unionId: 'on_peer' })
            caller.abort()
          }
          await vi.advanceTimersByTimeAsync(0)
          expect(request?.signal.aborted).toBe(true)
          expect(getEventListeners(request!.signal, 'abort')).toHaveLength(0)
        }
        expect(settled).toBe(true)
        expect((await pending).payload).toMatchObject(mode === 'execute' ? { allowed: false } : { resolved: false })
        expect(vi.getTimerCount()).toBe(timers)
        late.resolve({ openId: 'ou_peer', unionId: 'on_peer' })
        await vi.advanceTimersByTimeAsync(0)
        expect(current.questionMember?.unionId).toBeUndefined()
        const audit = identity.listAuditEvents({ limit: 20 }).filter(e => e.action === 'resolve')
        expect(audit.map(e => e.outcome)).toEqual(mode === 'execute' ? ['denied'] : [])
        if (!turn.signal.aborted) {
          expect(await sandbox.execute()).toMatchObject({ allowed: true, member: { unionId: 'on_peer' } })
          expect(lookup).toHaveBeenCalledTimes(preCancelled ? 1 : 2)
          expect(vi.getTimerCount()).toBe(timers)
        }
      } finally { sandbox.dispose() }
    },
  )
})

it.each(['caller', 'turn', 'replacement', 'revoked'] as const)(
  'rechecks %s before recording a late-answer tool grant after asynchronous setup', async change => {
    const fixture = memberQuestion()
    const caller = new AbortController()
    const turn = new AbortController()
    const sandbox = questionSandbox(fixture)
    const { identity, toolName } = sandbox
    try {
      sandbox.authorize('on_peer')
      await fixture.service.handleCardAction(await fixture.wait())
      const current = { ...fixture.resume(), cancelSignal: turn.signal }
      fixture.getExecutingTurnContext.mockReturnValue(current)
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      vi.spyOn(identity.registry.get('isolated-home'), 'resolveEnv').mockImplementation(async () => {
        started.resolve()
        await release.promise
        return { envSet: {}, envUnset: [], prependArgs: [] }
      })
      const pending = identity.resolveForExecution({ sessionId: fixture.input.sessionId, toolName, signal: caller.signal })
      await started.promise
      if (change === 'caller') caller.abort()
      if (change === 'turn') turn.abort()
      if (change === 'replacement') fixture.getExecutingTurnContext.mockReturnValue({ ...current, executionId: 'new' })
      if (change === 'revoked') identity.resetMember('on_peer', toolName)
      release.resolve()
      expect(await pending).toMatchObject({ allowed: false, code: change === 'revoked' ? 'auth_required' : 'non_human_turn_denied' })
      const audit = identity.listAuditEvents({ limit: 20 }).filter(e => e.action === 'resolve')
      expect(audit.map(e => e.outcome)).toEqual([change === 'revoked' ? 'auth_required' : 'denied'])
    } finally { sandbox.dispose() }
  },
)

it.each(['replacement', 'rebind', 'cancel', 'conflict', 'revoked'] as const)(
  'revalidates a late answer after an in-flight directory lookup (%s)', async change => {
    const controller = new AbortController()
    const fixture = memberQuestion({ senderUnionId: undefined })
    const { service, host, binding, wait, resume } = fixture
    const lookup = Promise.withResolvers<{ openId: string; unionId: string }>()
    const started = Promise.withResolvers<void>()
    const sandbox = questionSandbox(fixture, () => { started.resolve(); return lookup.promise })
    try {
      sandbox.authorize('on_peer')
      sandbox.identity.updateConfig({ allowNonHumanServiceIdentity: true, serviceIdentityUnionId: 'on_peer' })
      const action = await wait()
      await service.handleCardAction(action)
      const turn = resume()
      const current = { ...turn, cancelSignal: controller.signal }
      fixture.getExecutingTurnContext.mockReturnValue(current)
      const pending = sandbox.execute()
      await started.promise
      if (change === 'replacement') fixture.getExecutingTurnContext.mockReturnValue({ ...current, executionId: 'new' })
      if (change === 'rebind') host.store.upsertBinding({ ...binding, sessionId: 'replacement' })
      if (change === 'cancel') controller.abort()
      if (change === 'conflict') {
        host.store.upsertSenderProfile({ botId: binding.botId, openId: 'ou_peer', unionId: 'on_other', senderType: 'user' })
      }
      if (change === 'revoked') sandbox.identity.resetMember('on_peer', sandbox.toolName)
      lookup.resolve({ openId: 'ou_peer', unionId: 'on_peer' })
      expect(await pending).toMatchObject({ allowed: false, code: change === 'revoked' ? 'auth_required' : 'non_human_turn_denied' })
      if (change === 'conflict' || change === 'rebind' || change === 'cancel') {
        expect(await sandbox.inspect()).toMatchObject({ resolved: false })
      }
      expect(host.resumeQuestion).toHaveBeenCalledOnce()
    } finally { sandbox.dispose() }
  },
)

it.each([
  ['no provider', undefined],
  ['empty response', async () => undefined],
  ['unconfirmed user', async () => ({ unionId: 'on_peer' })],
  ['different user', async () => ({ openId: 'ou_other' })],
] as const)('rejects incomplete question identity evidence (%s) even with a service grant', async (_, lookup) => {
  const fixture = memberQuestion({ senderUnionId: undefined })
  const sandbox = questionSandbox(fixture, lookup)
  try {
    sandbox.authorize('open:ou_peer')
    sandbox.authorize('on_peer')
    sandbox.identity.updateConfig({ allowNonHumanServiceIdentity: true, serviceIdentityUnionId: 'on_peer' })
    await fixture.service.handleCardAction(await fixture.wait())
    fixture.resume()
    expect(await sandbox.inspect()).toMatchObject({ resolved: false })
    expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'missing_sender_identity' })
  } finally { sandbox.dispose() }
})

it('does not reuse a temporary grant if a scoped lookup fails or returns a synthetic key', async () => {
  const fixture = memberQuestion({ senderUnionId: undefined })
  const live = vi.fn().mockRejectedValueOnce(new Error('directory unavailable'))
    .mockResolvedValue({ openId: 'ou_peer', unionId: 'open:ou_other' })
  const sandbox = questionSandbox(fixture, live)
  try {
    sandbox.authorize('open:ou_peer')
    await fixture.service.handleCardAction(await fixture.wait())
    fixture.resume()
    expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'missing_sender_identity' })
    expect(await sandbox.inspect()).toMatchObject({ resolved: false })
    expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'non_human_turn_denied' })
  } finally { sandbox.dispose() }
})

it('keeps the first same-app mapping across a queued restart instead of adopting a replacement', async () => {
  const fixture = memberQuestion({ senderUnionId: undefined })
  const { host, service, binding, wait, resume } = fixture
  const sandbox = questionSandbox(fixture)
  try {
    sandbox.authorize('on_other')
    const action = await wait()
    const profile = { botId: binding.botId, openId: action.operatorOpenId, senderType: 'user' as const }
    host.store.upsertSenderProfile({ ...profile, unionId: 'on_peer' })
    await service.handleCardAction(action)
    service.dispose()
    host.store.upsertSenderProfile({ ...profile, unionId: 'on_other' })
    service.start()
    service.resumeQueued()
    resume()
    expect(await sandbox.execute()).toMatchObject({ allowed: false, code: 'non_human_turn_denied' })
    expect(await sandbox.inspect()).toMatchObject({ resolved: false })
    expect(service.listRecent()).toHaveLength(1)
  } finally { sandbox.dispose() }
})

it('restores a queued self-answer, rechecks member grants and keeps admin, approval and delegation separate', async () => {
  const fixture = memberQuestion()
  const { host, binding, input: { sessionId }, service, wait, resume, getExecutingTurnContext } = fixture
  const { store } = host
  store.upsertBot({ ...store.getBot(binding.botId)!, adminUsers: ['ou_peer'], adminCliControlEnabled: true })
  const manager = { store, inbound: { getExecutingTurnContext } } as unknown as LarkBridgeManager
  const { identity, toolName, authorize, execute, dispose } = questionSandbox(fixture)
  try {
    authorize('on_peer')
    expect(evaluateAdminCliAccess(manager, { sessionId }).ok).toBe(true)
    const click = await wait()
    await service.handleCardAction(click)
    service.dispose()
    service.start()
    service.resumeQueued()
    service.resumeQueued()
    expect(host.resumeQuestion).toHaveBeenCalledTimes(2)
    const resumed = resume()
    expect(await execute()).toMatchObject({ allowed: true, source: 'question_reply', member: { unionId: 'on_peer' } })
    expect(evaluateAdminCliAccess(manager, { sessionId })).toMatchObject({ ok: false, code: 'admin_cli_not_admin' })
    expect(resolveFeishuApprovalOrigin(host, sessionId)?.requesterOpenId).toBeUndefined()
    expect(extractOriginHumanFromExecutingContext(resumed)).toBeUndefined()
    expect(resolveCreatorIdentityFromTurn({}, binding.botId, {} as never, resumed)).toEqual({})
    const steer = taintExecutingTurnContextForSteer(resumed, { senderType: 'user', senderOpenId: 'ou_peer' })
    expect(resolveQuestionMember(store, sessionId, steer.tainted)).toBeUndefined()
    expect(resolveQuestionMember(store, 'another', resumed)).toBeUndefined()
    const next = await wait()
    identity.resetMember('on_peer', toolName)
    await service.handleCardAction(next)
    resume()
    expect(await execute()).toMatchObject({ allowed: false, code: 'auth_required', source: 'question_reply' })
    identity.ensureMember({ unionId: 'on_peer', status: 'disabled' })
    expect(await execute()).toMatchObject({ allowed: false, code: 'member_disabled' })
    store.upsertBinding({ ...binding, sessionId: 'replacement' })
    expect(await identity.inspectSessionIdentity({ sessionId })).toMatchObject({ resolved: false })
    expect(await execute()).toMatchObject({ allowed: false, code: 'non_human_turn_denied' })
  } finally { dispose() }
})

it.each(['admin', 'console', 'skip', 'conflict', 'legacy', 'retry'] as const)(
  'does not grant a member identity on %s, even for a later follow-up', async mode => {
    const { host, service, wait, resume } = memberQuestion()
    const action = await wait()
    if (mode === 'legacy') {
      service.dispose()
      const [saved] = loadWaitingQuestions(host.store.db)
      saveWaitingQuestion(host.store.db, { ...saved!, target: { ...saved!.target, member: undefined } })
      service.start()
    }
    if (mode === 'retry') {
      await service.handleCardAction(action)
      host.resumeQuestion.mock.calls[0]![0].onRejected()
    }
    if (mode === 'console') {
      expect(service.answerFromOwnerWeb(action.actionValue.questionId, {
        answers: [{ id: 'q', selected: ['青色'] }],
      }, 'ou_peer').ok).toBe(true)
    } else if (mode === 'skip') {
      await service.handleCardAction({ ...action, actionValue: { ...action.actionValue, mode: 'skip' } })
    } else if (mode === 'conflict') {
      await service.handleCardAction({ ...action, operatorUnionId: 'on_other' })
    } else {
      await service.handleCardAction({ ...action, operatorOpenId: mode === 'legacy' ? 'ou_peer' : 'ou_admin' })
    }
    for (let i = 0; i < 2; i++) {
      if (i) await service.handleCardAction(await wait())
      const turn = resume()
      expect(turn.questionRequester?.openId).toBe('ou_peer')
      expect(resolveQuestionMember(host.store, 's1', turn)).toBeUndefined()
    }
    service.dispose()
  },
)

const peerOrigin = {
  trigger: 'peer-collab', senderType: 'bot', batchAllHuman: false, batchAllBot: true,
  senderOpenId: 'ou_bot', senderUnionId: undefined, originHumanOpenId: 'ou_peer', originHumanUnionId: 'on_peer',
} as const

it.each([
  { batchSenderOpenIds: ['ou_peer', 'ou_other'] }, { steered: true }, { originHumanAmbiguous: true },
  { trigger: 'listener' }, { trigger: 'substitute' }, { routeKey: 'other' },
  peerOrigin, { ...peerOrigin, localBusHumanUnionId: 'on_other' },
  { ...peerOrigin, localBusHumanUnionId: 'on_peer', originFromAutomation: true },
  { ...peerOrigin, localBusHumanUnionId: 'on_peer', originHumanDelegatedFromSchedule: true },
] as const)('rejects insufficient or mixed registration evidence %j', async origin => {
  const { host, service, binding, wait, resume } = memberQuestion(origin)
  host.store.upsertSenderProfile({ botId: binding.botId, openId: 'ou_peer', unionId: 'on_peer', senderType: 'user' })
  await service.handleCardAction(await wait())
  expect(resolveQuestionMember(host.store, 's1', resume())).toBeUndefined()
  service.dispose()
})

it('uses the private sender on the original app and rejects loss of private access', async () => {
  const fixture = memberQuestion({ trigger: 'p2p', chatType: 'p2p', senderUnionId: undefined, replyInThread: false })
  const { host, binding, service, wait, resume } = fixture
  const { store } = host
  store.upsertBinding({ ...binding, chatType: 'p2p', trigger: 'p2p', userOpenId: 'ou_peer' })
  store.upsertBot({ ...store.getBot(binding.botId)!, p2pEnabled: true, allowedUsers: ['ou_peer'] })
  store.upsertSenderProfile({ botId: 'other', openId: 'ou_peer', unionId: 'on_other', senderType: 'user' })
  await service.handleCardAction(await wait())
  resume()
  const sandbox = questionSandbox(fixture, async () => ({ openId: 'ou_peer' }))
  try {
    sandbox.authorize('open:ou_peer')
    expect(await sandbox.execute()).toMatchObject({ allowed: true, member: { unionId: 'open:ou_peer' } })
    store.upsertBot({ ...store.getBot(binding.botId)!, allowedUsers: ['ou_someone'] })
    expect(await sandbox.inspect()).toMatchObject({ resolved: false })
  } finally { sandbox.dispose() }
})

it('refuses wrong apps and cards, empty answers and conflicting target-app profiles', async () => {
  const { host, service, binding, wait, resume } = memberQuestion({ ...peerOrigin, localBusHumanUnionId: 'on_peer' })
  const profile = { botId: binding.botId, openId: 'ou_peer', unionId: 'on_peer', senderType: 'user' as const }
  host.store.upsertSenderProfile(profile)
  const action = await wait()
  for (const change of [{ larkAppId: 'cli_other' }, { messageId: 'om_elsewhere' },
    { actionValue: { ...action.actionValue, mode: 'form' }, formValue: { custom_0: '   ' } }]) {
    expect((await service.handleCardAction({ ...action, ...change }))?.toastType).toBe('warning')
  }
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  await service.handleCardAction(action)
  host.store.upsertSenderProfile({ ...profile, unionId: 'on_other' })
  expect(resolveQuestionMember(host.store, 's1', resume())).toBeUndefined()
  service.dispose()
})

function legacyQuestion(chatType: 'group' | 'p2p') {
  const fixture = lateFixture()
  const { store } = fixture.host
  const binding = {
    ...fixture.binding, chatType: undefined, trigger: chatType === 'p2p' ? 'p2p' : 'mention',
    userOpenId: chatType === 'p2p' ? 'ou_peer' : undefined,
  }
  store.upsertBot({ ...store.getBot(binding.botId)!, p2pEnabled: true, allowedUsers: ['ou_peer'] })
  store.upsertBinding(binding)
  expect(store.getBinding(binding.routeKey)?.chatType).toBeUndefined()
  return { ...fixture, binding }
}

it.each(['group', 'p2p'] as const)('accepts a valid early answer on a legacy %s binding', async (chatType) => {
  const { service, host, input } = legacyQuestion(chatType)
  const wait = service.requestForSession(input)
  await Promise.resolve()
  const card = service.listPending()[0]!
  expect(card).toMatchObject({ chatType, cardMessageId: 'om_ask' })
  const answers = [{ id: 'q', selected: ['青色'] }]
  expect(service.answerFromOwnerWeb(card.id, { answers }).ok).toBe(true)
  expect(await wait).toMatchObject({ status: 'answered', answers })
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  service.dispose()
})

it.each(['group', 'p2p'] as const)('reopens a legacy %s database and resumes the original card once', async (chatType) => {
  vi.useFakeTimers()
  const { service, host, input, binding, click } = legacyQuestion(chatType)
  const wait = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const result = await wait
  expect(result.status).toBe('pending')
  const id = result.questionId!
  service.dispose()
  const dir = dirname(host.store.db.dbPath)
  host.store.close()
  openStores.splice(openStores.indexOf(host.store), 1)
  host.store = new LarkBridgeStore(dir)
  openStores.push(host.store)
  const restored = new FeishuAskUserService(host)
  restored.start()
  const expected = { id, chatType, sessionId: input.sessionId, cardMessageId: 'om_ask', mode: 'continued' }
  expect(restored.listPending()).toMatchObject([expected])
  expect(host.store.getBinding(binding.routeKey)?.chatType).toBeUndefined()
  expect(host.sendOriginCard).toHaveBeenCalledOnce()
  const action = { ...click(id), operatorOpenId: chatType === 'p2p' ? 'ou_peer' : 'ou_admin' }
  host.resumeQuestion.mockImplementationOnce(() => true)
  await restored.handleCardAction(action)
  expect(restored.answerFromOwnerWeb(id, { skip: true }).ok).toBe(false)
  const job = host.resumeQuestion.mock.calls[0]![0]
  expect(job.view).toMatchObject({ id, chatType, sessionId: input.sessionId })
  expect(job.canSubmit()).toBe(true)
  expect(job.cardMessageId).toBe(expected.cardMessageId)
  expect(restored.listPending()[0]?.queued).toBe(true)
  job.onAccepted()
  await restored.handleCardAction(action)
  expect(host.resumeQuestion).toHaveBeenCalledOnce()
  expect(host.onInteractionSettled).toHaveBeenCalledOnce()
  expect(loadWaitingQuestions(host.store.db)).toEqual([])
  restored.dispose()
})

it.each([
  ['group', { chatType: 'p2p' }], ['p2p', { chatType: 'group' }],
  ['p2p', { userOpenId: 'ou_other' }], ['group', { sessionId: 'other' }],
  ['group', { chatId: 'oc_other' }], ['p2p', { trigger: 'mention' }],
] as const)('rejects a legacy %s answer after a conflicting binding change %j', async (chatType, change) => {
  const { service, host, binding, input } = legacyQuestion(chatType)
  const wait = service.requestForSession(input)
  await Promise.resolve()
  const card = service.listPending()[0]!
  host.store.upsertBinding({ ...binding, ...change })
  expect(service.answerFromOwnerWeb(card.id, { skip: true }).ok).toBe(false)
  expect((await wait).status).toBe('cancelled')
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  service.dispose()
})

it('keeps the explicit binding requirement for an approval on a legacy session', async () => {
  const { service, input } = legacyQuestion('group')
  const wait = service.requestForSession({ ...input, questions: [{
    id: 'auth', question: '是否授权', options: [{ label: '允许' }, { label: '拒绝' }],
    intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
  }] })
  const id = service.listPending()[0]!.id
  expect(service.answerFromOwnerWeb(id, { answers: [{ id: 'auth', selected: ['允许'] }] }).ok).toBe(false)
  expect((await wait).status).toBe('cancelled')
  service.dispose()
})

it('does not restore a legacy private card after access was revoked', async () => {
  vi.useFakeTimers()
  const { service, host, binding, input } = legacyQuestion('p2p')
  const wait = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  expect((await wait).status).toBe('pending')
  service.dispose()
  host.store.upsertBot({ ...host.store.getBot(binding.botId)!, allowedUsers: ['ou_other'] })
  service.start()
  expect(service.listPending()).toEqual([])
  expect(loadWaitingQuestions(host.store.db)).toEqual([])
  service.dispose()
})

it('does not infer a private target over an explicit group when sending a question', async () => {
  const { service, host, binding, input } = legacyQuestion('p2p')
  host.store.upsertBinding({ ...binding, chatType: 'group' })
  const wait = service.requestForSession(input)
  expect(host.sendOriginCard).not.toHaveBeenCalled()
  expect((await wait).status).toBe('cancelled')
  service.dispose()
})

it.each([
  [undefined, 3_600_000], [1_000, 5_000], [5_000, 5_000], [2_700_000, 2_700_000],
  [43_200_000, 43_200_000], [43_200_001, 43_200_000],
] as const)('keeps ordinary CLI questions blocking until the deadline for %s ms, then resumes once', async (timeoutMs, waitMs) => {
  const { service, input, host, click, resume } = memberQuestion()
  const result = service.requestForSession({ ...input, timeoutMs })
  const card = service.listPending()[0]!
  expect(card.expiresAtMs - card.createdAtMs).toBe(waitMs)
  await vi.advanceTimersByTimeAsync(waitMs - 1)
  expect(service.listPending()[0]).toMatchObject({ id: card.id, mode: 'blocking' })
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toMatchObject({ questionId: card.id, status: 'pending' })
  expect(service.listPending()[0]).toMatchObject({ id: card.id, mode: 'continued', cardMessageId: 'om_ask' })
  const action = { ...click(card.id), operatorOpenId: 'ou_peer' }
  await Promise.all([service.handleCardAction(action), service.handleCardAction(action)])
  expect(host.resumeQuestion).toHaveBeenCalledOnce()
  expect(resume().questionMember?.openId).toBe('ou_peer')
  expect(service.listPending()).toHaveLength(0)
  service.dispose()
})

it('accepts a native ordinary answer just before the one-hour deadline', async () => {
  vi.useFakeTimers()
  const { service, fake, input, click, host } = lateFixture()
  const result = fake.dispatchWaterfall('user-questions/request', {
    agent: { session: { id: input.sessionId } }, questions: input.questions,
  }, async () => ({ answers: [] }))
  const card = service.listPending()[0]!
  expect(card.expiresAtMs - card.createdAtMs).toBe(3_600_000)
  await vi.advanceTimersByTimeAsync(3_599_999)
  await service.handleCardAction(click(card.id))
  expect(await result).toMatchObject({ answers: [{ id: 'q', selected: ['青色'] }] })
  await vi.advanceTimersByTimeAsync(1)
  expect(service.listPending()).toHaveLength(0)
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  service.dispose()
})

it('prefers an explicit ordinary wait over the host default and respects early cancellation', async () => {
  vi.useFakeTimers()
  const { service, input, host } = lateFixture(8_000)
  const controller = new AbortController()
  const waiting = [undefined, 9_000].map(timeoutMs =>
    service.requestForSession({ ...input, timeoutMs, signal: controller.signal }))
  expect(service.listPending().map(q => q.expiresAtMs - q.createdAtMs)).toEqual([8_000, 9_000])
  controller.abort()
  expect((await Promise.all(waiting)).map(r => r.status)).toEqual(['cancelled', 'cancelled'])
  expect(service.listPending()).toHaveLength(0)
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  service.dispose()
})

it.each(['approval', 'plan-review'] as const)('keeps %s at 10 minutes by default and at most 30 minutes without late answers', async kind => {
  vi.useFakeTimers()
  const { service, input, host } = lateFixture()
  for (const [timeoutMs, waitMs] of [[undefined, 600_000], [43_200_000, 1_800_000]] as const) {
    const result = service.requestForSession({ ...input, timeoutMs, questions: [{
      ...input.questions[0]!, intent: { kind, approve: '允许', reject: '拒绝' },
    }] })
    const card = service.listPending()[0]!
    expect(card.expiresAtMs - card.createdAtMs).toBe(waitMs)
    await vi.advanceTimersByTimeAsync(waitMs)
    expect(await result).toMatchObject({ status: 'timed_out', answers: kind === 'approval' ? [{ selected: ['拒绝'] }] : [] })
    expect(service.listPending()).toHaveLength(0)
    expect(service.answerFromOwnerWeb(card.id, { skip: true }).ok).toBe(false)
  }
  expect(host.resumeQuestion).not.toHaveBeenCalled()
  service.dispose()
})

it('releases CLI wait once, leaves the original card alone and resumes the same task once beyond 30 minutes', async () => {
  vi.useFakeTimers()
  const { service, host, input, click } = lateFixture()
  const result = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await result).toMatchObject({ status: 'pending', answers: [] })
  await vi.advanceTimersByTimeAsync(3600_000)
  const pending = service.listPending()[0]!
  expect(pending.mode).toBe('continued')
  expect(host.sendOriginCard).toHaveBeenCalledTimes(1)
  expect(host.patchOriginCard).not.toHaveBeenCalled()
  expect(host.onInteractionSettled).not.toHaveBeenCalled()
  await Promise.all([service.handleCardAction(click(pending.id)), service.handleCardAction(click(pending.id))])
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  expect(host.onHumanWaitChanged.mock.calls.map(([event]) => event.waiting)).toEqual([true, false])
  expect(host.onInteractionSettled).toHaveBeenCalledTimes(1)
  service.dispose()
})

it.each(['cli', 'native'] as const)('only counts a delivered pending card for its own execution (%s)', async source => {
  const { service, fake, host, input, getExecutingTurnContext } = memberQuestion({ activeTurnIds: ['turn'] })
  Object.assign(host, { defaultTimeoutMs: 5000 })
  const current = getExecutingTurnContext()
  const result = source === 'cli' ? service.requestForSession(input) : fake.dispatchWaterfall(
    'user-questions/request', { agent: { session: { id: 's1' } }, questions: input.questions },
    async () => ({ answers: [] }),
  ).catch(error => ({ status: error.code, message: error.message }))
  await vi.advanceTimersByTimeAsync(1)
  expect(service.pendingQuestionForTurn('s1', 'turn')).toBeUndefined()
  await vi.advanceTimersByTimeAsync(4999)
  expect(await result).toMatchObject({
    status: source === 'cli' ? 'pending' : 'ASK_PENDING', message: expect.stringMatching(/已送达.*不再.*等待.*<no_reply\/>/),
  })
  expect(service.pendingQuestionForTurn('s1', 'turn')).toEqual({
    delivered: true, executionId: current.executionId, canSkipEmptyReply: true, unconfirmedAtTimeout: false,
  })
  expect(service.pendingQuestionForTurn('s1', 'other')).toBeUndefined()
  expect(service.pendingQuestionForTurn('other', 'turn')).toBeUndefined()
  getExecutingTurnContext.mockReturnValueOnce({ ...current, executionId: 'next' })
  expect(service.pendingQuestionForTurn('s1', 'turn')).toBeUndefined()
  for (const patch of [{ steered: true }, { activeTurnIds: ['first', 'turn'] }]) {
    getExecutingTurnContext.mockReturnValueOnce({ ...current, ...patch })
    expect(service.pendingQuestionForTurn('s1', 'turn')).toMatchObject({ delivered: true, canSkipEmptyReply: false })
  }
  service.cancelMatching({ sessionId: 's1' })
  expect(service.pendingQuestionForTurn('s1', 'turn')).toBeUndefined()
  expect(host.sendOriginCard).toHaveBeenCalledOnce()
  service.dispose()
})

it.each(['failed', 'missing', 'slow'])('keeps the console path until a valid card receipt (%s)', async mode => {
  const { service, host, input } = memberQuestion({ activeTurnIds: ['turn'] })
  const receipt = Promise.withResolvers<{ messageId: string }>()
  if (mode === 'failed') host.sendOriginCard.mockRejectedValueOnce(new Error('unavailable'))
  else if (mode === 'missing') host.sendOriginCard.mockResolvedValueOnce({ messageId: '  ' })
  else host.sendOriginCard.mockReturnValueOnce(receipt.promise)
  const result = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const pending = await result
  expect(pending.message).toContain('控制台')
  expect(pending.message).not.toContain('原卡')
  expect(pending.message).not.toContain('<no_reply/>')
  expect(service.pendingQuestionForTurn('s1', 'turn')).toMatchObject({
    delivered: false, notice: expect.stringContaining(mode === 'slow' ? '未确认' : '失败'),
  })
  if (mode === 'slow') {
    receipt.resolve({ messageId: 'om_ask' })
    await vi.advanceTimersByTimeAsync(0)
    expect(service.pendingQuestionForTurn('s1', 'turn')).toMatchObject({
      delivered: true, canSkipEmptyReply: true, unconfirmedAtTimeout: true,
    })
  }
  service.dispose()
})

it('keeps a second failed delivery visible even when the first card has a receipt', async () => {
  const { service, host, input } = memberQuestion({ activeTurnIds: ['turn'] })
  const first = service.requestForSession(input)
  host.sendOriginCard.mockRejectedValueOnce(new Error('offline'))
  const second = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  await Promise.all([first, second])
  expect(service.pendingQuestionForTurn('s1', 'turn')).toMatchObject({
    delivered: false, notice: expect.stringContaining('失败'),
  })
  service.dispose()
})

it('acknowledges a skip without claiming to have received an answer', async () => {
  vi.useFakeTimers()
  const { service, input, click } = lateFixture()
  const req = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(0)
  const action = click(service.listPending()[0]!.id)
  const skip = { ...action, actionValue: { ...action.actionValue, mode: 'skip' } }
  const response = await service.handleCardAction(skip)
  expect(response?.toast).toBe('已跳过本次提问')
  expect(JSON.stringify(response?.card)).toContain('已跳过')
  expect((await req).status).toBe('skipped')
  expect((await service.handleCardAction(skip))?.toast).toBe('跳过请求已提交，请勿重复提交')
  service.dispose()
})

it('keeps the form on rejection, ignores duplicate and stale callbacks, and patches once on admission', async () => {
  const { service, host, wait } = memberQuestion()
  const action = await wait()
  host.resumeQuestion.mockImplementationOnce(job => { job.onRejected(); return true })
  expect(await service.handleCardAction(action)).toEqual({
    toast: '暂未送达，请稍后在这张卡上重试。', toastType: 'warning',
  })
  expect(service.listPending()[0]?.queued).toBeUndefined()
  const skip = { ...action, actionValue: { ...action.actionValue, mode: 'skip' } }
  expect(await service.handleCardAction(skip)).toEqual({ toast: '已提交跳过请求，无需重复操作', toastType: 'info' })
  expect((await service.handleCardAction(action))?.toast).toBe('跳过请求已提交，请勿重复提交')
  host.resumeQuestion.mock.calls[0]![0].onAccepted()
  expect(host.patchOriginCard).not.toHaveBeenCalled()
  const job = host.resumeQuestion.mock.calls[1]![0]
  job.onRejected()
  expect(service.listPending()[0]?.resumeError).toContain('重新提交')
  expect(host.patchOriginCard).not.toHaveBeenCalled()
  expect((await service.handleCardAction(action))?.toast).toBe('已提交，无需重复操作')
  job.onAccepted()
  expect(host.patchOriginCard).not.toHaveBeenCalled()
  const accepted = host.resumeQuestion.mock.calls[2]![0]
  accepted.onAccepted()
  accepted.onAccepted()
  expect(host.patchOriginCard).toHaveBeenCalledOnce()
  expect(JSON.stringify(host.patchOriginCard.mock.calls[0])).toContain('已收到你的回答')
  expect(service.listPending()).toHaveLength(0)
  service.dispose()
})

it('revalidates the actual card, actor and binding and only accepts one Owner/Feishu answer during name lookup', async () => {
  vi.useFakeTimers()
  const { service, host, input, click } = lateFixture()
  let finish!: (v: string) => void
  Object.assign(host, { resolveMemberName: () => new Promise<string>((resolve) => { finish = resolve }) })
  const result = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(4999)
  const id = service.listPending()[0]!.id
  for (const bad of [{ operatorOpenId: 'ou_other' }, { messageId: 'om_wrong' }, { chatId: 'oc_wrong' }, { botId: 'wrong' }, { larkAppId: 'cli_wrong' }]) {
    expect((await service.handleCardAction({ ...click(id), ...bad }))?.toastType).toBe('warning')
  }
  const concurrent = service.handleCardAction(click(id))
  await vi.advanceTimersByTimeAsync(1)
  expect((await result).status).toBe('pending')
  expect(service.answerFromOwnerWeb(id, { answers: [{ id: 'q', selected: [], custom: '红色' }] }).ok).toBe(true)
  finish('Alex')
  expect((await concurrent)?.toastType).toBe('warning')
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  expect(host.resumeQuestion.mock.calls[0]![0]).toMatchObject({
    view: { sessionId: 's1', questions: input.questions },
    answers: [{ id: 'q', selected: [], custom: '红色' }],
    origin: { replyToMessageId: 'om_root' },
  })
  expect(service.answerFromOwnerWeb(id, { skip: true }).ok).toBe(false)
  service.dispose()
})

it('restores a continued card across restart, survives admission failure, and never submits to a new binding', async () => {
  vi.useFakeTimers()
  const { service, host, input, binding, click } = lateFixture()
  const req = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const id = (await req).questionId!
  service.dispose()
  const restored = new FeishuAskUserService(host)
  restored.start()
  expect(restored.listPending()[0]).toMatchObject({ id, cardMessageId: 'om_ask', mode: 'continued' })
  expect(host.sendOriginCard).toHaveBeenCalledTimes(1)
  host.resumeQuestion.mockReturnValueOnce(false)
  expect((await restored.handleCardAction(click(id)))?.toast).toBe('暂未送达，请稍后在这张卡上重试。')
  expect(restored.listPending()).toHaveLength(1)
  expect(host.onInteractionSettled).not.toHaveBeenCalled()
  host.store.upsertBinding({ ...binding, sessionId: 'other' })
  expect(await restored.handleCardAction(click(id))).toMatchObject({
    toastType: 'warning', toast: expect.stringMatching(/原会话已失效.*重新提问/),
  })
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  expect(restored.listPending()).toHaveLength(0)
  restored.dispose()
})

it('keeps a queued claim until followup admission, retries on rejection, cancels without resurrection', async () => {
  vi.useFakeTimers()
  const { service, host, input, click } = lateFixture()
  host.resumeQuestion.mockImplementation(() => true)
  const first = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const id = (await first).questionId!
  const submitted = await service.handleCardAction(click(id))
  expect(submitted).toEqual({ toast: '已提交，无需重复操作', toastType: 'info' })
  expect((await service.handleCardAction(click(id)))?.toast).toBe('回答已提交，请勿重复提交')
  expect(host.resumeQuestion).toHaveBeenCalledOnce()
  expect(host.patchOriginCard).not.toHaveBeenCalled()
  const job = host.resumeQuestion.mock.calls[0]![0]
  expect(job.canSubmit()).toBe(true)
  expect(service.listPending()[0]?.queued).toBe(true)
  expect(service.answerFromOwnerWeb(id, { skip: true }).ok).toBe(false)
  expect(host.onInteractionSettled).not.toHaveBeenCalled()
  job.onRejected()
  expect(job.canSubmit()).toBe(false)
  expect(service.answerFromOwnerWeb(id, { skip: true }).ok).toBe(true)
  expect(host.resumeQuestion.mock.calls[1]![0].status).toBe('skipped')
  expect(service.cancelMatching({ botId: 'bot_alpha', chatId: 'another', messageId: 'om_ask' })).toBe(0)
  expect(service.cancelMatching({ botId: 'bot_alpha', chatId: 'oc_team', messageId: 'om_ask' })).toBe(1)
  const second = host.resumeQuestion.mock.calls[1]![0]
  expect(second.canSubmit()).toBe(false)
  second.onAccepted()
  expect(service.listRecent()[0]?.status).toBe('cancelled')
  service.dispose()
  service.start()
  expect(service.listPending()).toHaveLength(0)
  service.dispose()
})

it('retains untimed waterfall questions after driver cleanup, but closes explicit aborts and timed authorization requests', async () => {
  vi.useFakeTimers()
  const { service, host, fake, input, click } = lateFixture(5000)
  const controller = new AbortController()
  const res = fake.dispatchWaterfall('user-questions/request', {
    agent: { session: { id: 's1' } }, questions: input.questions, signal: controller.signal,
  }, async () => ({ answers: [] }))
  const rejection = expect(res).rejects.toMatchObject({ code: 'ASK_PENDING' })
  await vi.advanceTimersByTimeAsync(5000)
  await rejection
  controller.abort()
  await service.handleCardAction(click(service.listPending()[0]!.id))
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  const abort = new AbortController()
  const cancelled = service.requestForSession({ ...input, signal: abort.signal })
  abort.abort()
  expect((await cancelled).status).toBe('cancelled')
  for (const kind of ['approval', 'plan-review'] as const) {
    const auth = service.requestForSession({ ...input, questions: [{
      id: 'auth', question: '是否授权', detail: '本次操作',
      options: [{ label: '允许' }, { label: '拒绝' }], intent: { kind, approve: '允许', reject: '拒绝' },
    }] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(await auth).toMatchObject({ status: 'timed_out', answers: kind === 'approval' ? [{ id: 'auth', selected: ['拒绝'] }] : [] })
    expect(service.listPending()).toHaveLength(0)
    expect(service.answerFromOwnerWeb((await auth).questionId!, { skip: true }).ok).toBe(false)
  }
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  service.dispose()
})

it('restores a queued answer on hot reload and refuses a revoked responder before dispatch', async () => {
  vi.useFakeTimers()
  const { service, host, input, click } = lateFixture()
  const result = service.requestForSession(input)
  await Promise.resolve()
  service.dispose({ preserveOrdinary: true })
  const id = (await result).questionId!
  service.start()
  host.resumeQuestion.mockImplementation(() => true)
  await service.handleCardAction(click(id))
  const first = host.resumeQuestion.mock.calls[0]![0]
  expect(first.canSubmit()).toBe(true)
  service.dispose()
  expect(first.canSubmit()).toBe(false)
  service.start()
  service.resumeQueued()
  service.resumeQueued()
  expect(host.resumeQuestion).toHaveBeenCalledTimes(2)
  const recovered = host.resumeQuestion.mock.calls[1]![0]
  expect(recovered.answers).toEqual(first.answers)
  host.store.upsertBot({ ...host.store.getBot('bot_alpha'), adminUsers: ['ou_other'] })
  expect(recovered.canSubmit()).toBe(false)
  recovered.onRejected()
  expect((await service.handleCardAction(click(id)))?.toastType).toBe('warning')
  expect(service.listRecent()).toHaveLength(0)
  service.dispose()
})

it('does not steer the next task when the same agent is now running a different execution', async () => {
  vi.useFakeTimers()
  const { service, host, fake, input, click } = lateFixture(5000)
  const answer = vi.fn(() => true)
  fake.services.set('userQuestions', { answer })
  let executionId = 'first'
  Object.assign(host, { getExecutingTurnContext: () => ({
    botId: 'bot_alpha', chatId: 'oc_team', chatType: 'group', senderOpenId: 'ou_admin',
    replyInThread: true, replyToMessageId: 'om_root', executionId,
  }) })
  const req = fake.dispatchWaterfall('user-questions/request', {
    agent: { session: { id: 's1' }, status: 'running' }, questions: input.questions,
    wait: { timed: true, callId: 'call_1' },
  }, async () => ({ answers: [] }))
  const expired = expect(req).rejects.toMatchObject({ code: 'ASK_TIMED_OUT' })
  await vi.advanceTimersByTimeAsync(5000)
  await expired
  executionId = 'another'
  await service.handleCardAction(click(service.listPending()[0]!.id))
  expect(answer).not.toHaveBeenCalled()
  expect(host.resumeQuestion).toHaveBeenCalledTimes(1)
  service.dispose()
})

it.each([
  ['p2p', 'owner', false, false], ['p2p', 'peer', true, false], ['group', 'peer', false, false], ['group', 'peer', true, false],
  ['p2p', 'peer', true, true], ['group', 'peer', true, true],
] as const)('preserves only the original requester for a second %s question via %s (late=%s, legacy=%s)', async (chatType, by, late, legacy) => {
  vi.useFakeTimers()
  const { host, service, binding, input, click } = lateFixture()
  const { store } = host
  store.upsertBot({ ...store.getBot(binding.botId)!, p2pEnabled: true, allowedUsers: ['ou_peer'] })
  store.upsertBinding({
    ...binding, chatType: legacy ? undefined : chatType, trigger: chatType === 'p2p' ? 'p2p' : 'mention',
    userOpenId: chatType === 'p2p' ? 'ou_peer' : undefined,
  })
  Object.assign(host, { getExecutingTurnContext: () => ({
    ...binding, chatType, senderType: 'user', senderOpenId: 'ou_peer', messageId: 'om_root',
    replyMode: 'chat', replyInThread: false,
  }) })
  const first = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const firstId = (await first).questionId!
  host.resumeQuestion.mockImplementationOnce(() => true)
  // An admin answers on behalf of the requester. The bot must not acquire either person's privileges.
  await service.handleCardAction(click(firstId))
  const job = host.resumeQuestion.mock.calls[0]![0]
  const prepared = prepareQuestionResume({
    store, connections: { getTransport: () => ({}) }, isDisposed: () => false,
  } as never, job)!
  job.onAccepted()
  const turn = buildExecutingTurnContext(prepared.bot, prepared.msg, prepared.decision)
  expect(turn.senderType).toBe('bot')
  expect(turn.batchAllHuman).toBe(false)
  expect(turn.senderOpenId).toBeUndefined()
  expect(turn.originHumanOpenId).toBeUndefined()
  Object.assign(host, { getExecutingTurnContext: () => turn })
  expect(resolveFeishuApprovalOrigin(host, input.sessionId)?.requesterOpenId).toBeUndefined()

  const second = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(late ? 5000 : 0)
  const next = service.listPending()[0]!
  expect(next.requesterOpenId).toBe('ou_peer')
  if (chatType === 'p2p') {
    expect(host.sendOriginCard).toHaveBeenLastCalledWith(expect.objectContaining({ userOpenId: 'ou_peer' }), expect.anything())
  }
  const answer = (operatorOpenId: string) => service.handleCardAction({ ...click(next.id), operatorOpenId })
  expect((await answer('ou_other'))?.toastType).toBe('warning')
  if (by === 'owner') {
    expect(service.answerFromOwnerWeb(next.id, { answers: [{ id: 'q', selected: ['青色'] }] }).ok).toBe(true)
  } else {
    expect(await answer('ou_peer')).toMatchObject({ toastType: 'success', toast: '已收到你的回答' })
  }
  expect((await second).status).toBe(late ? 'pending' : 'answered')
  expect(service.listRecent()[0]).toMatchObject({ id: next.id, status: 'answered' })
  expect(host.resumeQuestion).toHaveBeenCalledTimes(late ? 2 : 1)
  if (chatType === 'p2p') {
    store.upsertBot({ ...store.getBot(binding.botId)!, allowedUsers: ['ou_other'] })
    expect((await service.requestForSession(input)).status).toBe('cancelled')
    store.upsertBot({ ...store.getBot(binding.botId)!, allowedUsers: ['ou_peer'] })
    store.upsertBinding({ ...binding, chatType, userOpenId: 'ou_other' })
    expect((await service.requestForSession(input)).status).toBe('cancelled')
  }
  store.deleteBinding(binding.routeKey)
  expect((await service.requestForSession(input)).status).toBe('cancelled')
  expect(host.sendOriginCard).toHaveBeenCalledTimes(2)
  service.dispose()
})

it.each(['admitted', 'discarded', 'idle', 'disposed', 'timeout'] as const)(
  'waits for the exact session and user message before settling followup (%s)', async (outcome) => {
    vi.useFakeTimers()
    const { host, service, fake, input, click } = lateFixture()
    const signal = new AbortController()
    let completion!: Promise<unknown>
    let message!: { id: string }
    const agent = { session: { id: input.sessionId }, followup: vi.fn((msg) => { message = msg }) }
    const event = (type: string, data: unknown) => fake.emit('session/event', agent.session, { type, data })
    host.resumeQuestion.mockImplementation((job) => {
      completion = runTurnAndCollectReply(fake.ctx, agent as never, [{ type: 'text', text: '回答' }], {
        signal: signal.signal, onUserMessageSubmitted: job.onDispatched, onAdmitted: job.onAccepted,
      }).catch(() => job.onRejected())
      return true
    })
    const req = service.requestForSession(input)
    await vi.advanceTimersByTimeAsync(5000)
    const id = (await req).questionId!
    await service.handleCardAction(click(id))
    expect(agent.followup).toHaveBeenCalledOnce()
    expect(loadWaitingQuestions(host.store.db)[0]?.submission?.delivery).toEqual({ kind: 'followup', messageId: message.id })
    event('turn/start', { turn: 2 })
    fake.emit('agent/inbox/claimed', { agent, message, turn: 2 })
    event('step/start', { turn: 2, step: 0 })
    fake.emit('session/event', { id: 'other' }, { type: 'user/message', data: message })
    event('user/message', { id: 'other' })
    expect(service.listPending()[0]?.queued).toBe(true)
    expect(host.patchOriginCard).not.toHaveBeenCalled()
    expect(service.listRecent()).toEqual([])
    if (outcome === 'admitted') {
      event('user/message', message)
      event('user/message', message)
      expect(host.patchOriginCard).toHaveBeenCalledOnce()
      expect(service.listRecent()).toHaveLength(1)
      expect(service.listPending()).toHaveLength(0)
      signal.abort()
    } else if (outcome === 'discarded') fake.emit('agent/inbox/discarded', { agent, message })
    else if (outcome === 'idle') fake.emit('agent/status', { agent, status: 'idle' })
    else if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(300_000)
    else signal.abort()
    await completion
    if (outcome !== 'admitted') {
      expect(service.listPending()[0]?.resumeError).toContain('重新提交')
      expect(host.patchOriginCard).not.toHaveBeenCalled()
      expect(service.listRecent()).toEqual([])
      if (outcome === 'timeout') {
        event('user/message', message)
        expect(service.listPending()).toEqual([])
        expect(host.patchOriginCard).toHaveBeenCalledOnce()
        expect(agent.followup).toHaveBeenCalledOnce()
      }
    }
    service.dispose()
  },
)

it.each(['before', 'after', 'live', 'legacy'] as const)('reconciles a dispatched answer on restart (%s)', async (when) => {
  vi.useFakeTimers()
  const { host, service, fake, input, binding, click } = lateFixture()
  const req = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const id = (await req).questionId!
  host.resumeQuestion.mockImplementation((job) => {
    if (when !== 'legacy') job.onDispatched('original')
    return true
  })
  await service.handleCardAction(click(id))
  const messageId = questionReplyId(id)
  host.store.upsertPendingTurn({
    id: messageId, messageId, sessionId: input.sessionId, userMessageId: 'original', targetTurn: 4,
    botId: binding.botId, chatId: binding.chatId, routeKey: binding.routeKey, replyMode: 'chat',
    trigger: 'mention', startedAtMs: Date.now(), allowSilentEmptyReply: false,
  })
  service.dispose()
  const receipt = { type: 'user/message', data: { id: 'original' } }
  const session = { id: input.sessionId, snapshotEvents: () => when === 'after' ? [receipt] : [] }
  Object.assign(fake.ctx, {
    sessions: { get: () => session },
    agents: { get: () => when === 'live' ? { session, status: 'running' } : undefined },
  })
  const restored = new FeishuAskUserService(host)
  restored.start()
  expect(restored.listPending()[0]?.queued).toBe(true)
  await restored.reconcileDispatched()
  restored.resumeQueued()
  expect(host.resumeQuestion).toHaveBeenCalledOnce()
  if (when === 'live') {
    expect(restored.listPending()[0]?.queued).toBe(true)
    fake.emit('session/event', session, receipt)
  }
  if (when === 'before' || when === 'legacy') {
    expect(restored.listPending()[0]?.resumeError).toContain('重新提交')
    expect(host.store.listPendingTurns()).toHaveLength(0)
    expect(host.patchOriginCard).not.toHaveBeenCalled()
    const remove = vi.fn(() => true)
    const inbox = { nextTurn: [{ id: 'other' }, { id: 'original' }], nextStep: [], remove }
    host.resumeQuestion.mockImplementationOnce((job) => {
      expect(prepareQuestionRetry({ session, inbox } as never, job.previous!.delivery!)).toBe(true)
      expect(remove).toHaveBeenCalledExactlyOnceWith('original')
      job.onDispatched('retry')
      job.onAccepted()
      return true
    })
    await restored.handleCardAction(click(id))
    expect(host.resumeQuestion).toHaveBeenCalledTimes(2)
  }
  expect(host.patchOriginCard).toHaveBeenCalledOnce()
  expect(restored.listPending()).toEqual([])
  expect(restored.listRecent()).toHaveLength(1)
  restored.dispose()
  restored.start()
  restored.resumeQueued()
  expect(restored.listPending()).toEqual([])
  expect(host.patchOriginCard).toHaveBeenCalledOnce()
  restored.dispose()
})

it.each(['sync', 'discard', 'restart', 'cancel'] as const)(
  'records a timed native reply before steering and settles only on receipt (%s)', async (when) => {
    vi.useFakeTimers()
    const { service, host, fake, input, click, binding } = lateFixture(5000)
    const agent = { session: { id: input.sessionId }, status: 'running' }
    Object.assign(host, { getExecutingTurnContext: () => ({
      ...binding, executionId: 'native', replyInThread: false, messageId: 'om_root',
    }) })
    const answers = [{ id: 'q', selected: ['青色'] }]
    const callId = 'call_native'
    const message = {
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', callId, answers }) }],
    }
    const receipt = { type: 'user/message', data: message }
    const answer = vi.fn(() => {
      expect(loadWaitingQuestions(host.store.db)[0]?.submission?.answers).toEqual(answers)
      if (when === 'sync') fake.emit('session/event', agent.session, receipt)
      return true
    })
    fake.services.set('userQuestions', { answer })
    const req = fake.dispatchWaterfall('user-questions/request', {
      agent, questions: input.questions, wait: { timed: true, callId },
    }, async () => ({ answers: [] }))
    const expired = expect(req).rejects.toMatchObject({ code: 'ASK_TIMED_OUT' })
    await vi.advanceTimersByTimeAsync(5000)
    await expired
    const id = service.listPending()[0]!.id
    const result = await service.handleCardAction(click(id))
    expect(result?.toast).toBe(when === 'sync' ? '已收到你的回答' : '已提交，无需重复操作')
    expect(answer).toHaveBeenCalledOnce()
    if (when === 'restart') {
      service.dispose()
      const close = vi.fn(async () => {})
      fake.services.set('sessionPersistence', { open: async () => ({
        read: async () => ({ events: [receipt] }), close,
      }) })
      service.start()
      await service.reconcileDispatched()
      service.resumeQueued()
      expect(close).toHaveBeenCalledOnce()
      expect(host.resumeQuestion).not.toHaveBeenCalled()
    } else if (when === 'discard') {
      fake.emit('agent/inbox/discarded', { agent, message })
      expect(service.listPending()[0]?.resumeError).toContain('重新提交')
      expect(host.patchOriginCard).not.toHaveBeenCalled()
      expect(service.answerFromOwnerWeb(id, { answers }).ok).toBe(true)
      expect(host.resumeQuestion).toHaveBeenCalledOnce()
    } else if (when === 'cancel') {
      const remove = vi.fn(() => true)
      const inbox = { nextStep: [{ id: 'unrelated' }, { ...message, id: 'answer' }], nextTurn: [], remove }
      Object.assign(fake.ctx, { agents: { get: () => ({ ...agent, inbox }) } })
      service.cancelMatching({ sessionId: input.sessionId })
      expect(remove).toHaveBeenCalledExactlyOnceWith('answer')
      fake.emit('session/event', agent.session, receipt)
    }
    expect(service.listPending()).toEqual([])
    expect(service.listRecent()).toHaveLength(1)
    expect(service.listRecent()[0]?.status).toBe(when === 'cancel' ? 'cancelled' : 'answered')
    expect(host.patchOriginCard).toHaveBeenCalledOnce()
    expect(answer).toHaveBeenCalledOnce()
    service.dispose()
  },
)

it('never treats a turn number as an admission or replays an unverified legacy answer', async () => {
  vi.useFakeTimers()
  const { host, service, input, click, binding } = lateFixture()
  const req = service.requestForSession(input)
  await vi.advanceTimersByTimeAsync(5000)
  const id = (await req).questionId!
  host.resumeQuestion.mockReturnValueOnce(true)
  await service.handleCardAction(click(id))
  const messageId = questionReplyId(id)
  host.store.upsertPendingTurn({
    id: messageId, messageId, sessionId: input.sessionId, targetTurn: 4, botId: binding.botId,
    chatId: binding.chatId, routeKey: binding.routeKey, replyMode: 'chat', trigger: 'mention',
    startedAtMs: Date.now(), allowSilentEmptyReply: false,
  })
  service.dispose()
  service.start()
  await service.reconcileDispatched()
  service.resumeQueued()
  expect(service.listPending()[0]?.resumeError).toContain('重新提交')
  expect(service.listRecent()).toEqual([])
  expect(host.resumeQuestion).toHaveBeenCalledOnce()
  expect(host.store.listPendingTurns()).toHaveLength(0)
  service.dispose()
})

it.each(['sent', 'failed'])('restores a %s question to the original topic until its answer is accepted', async delivery => {
  vi.useFakeTimers()
  const { service, host, input, binding, click } = lateFixture()
  service.dispose()
  const { store, ctx } = host
  const rootId = 'om_question'
  const { chatId, botId } = binding
  const turn = {
    ...binding, messageId: 'om_request', replyToMessageId: 'om_child', replyMode: 'new-topic' as const,
    rootId, threadId: 'omt_question', sessionMode: 'thread' as const, replyInThread: true,
  }
  const read = () => store.topicRepo.getTopic(chatId, rootId)
  let topics = new TopicService({ ctx, store, getTransport: () => undefined, getExecutingTurnContext: () => turn })
  const events = {
    onInteractionPending: (event: TopicInteraction) => topics.markWaitingBySession({ ...event, reason: event.kind }),
    onInteractionSettled: (event: TopicInteraction) => topics.markActiveAfterInteractionBySession(event),
  }
  const original = new FeishuAskUserService({ ...host, ...events, getExecutingTurnContext: () => turn })
  original.start()
  if (delivery === 'failed') host.sendOriginCard.mockRejectedValueOnce(new Error('offline'))
  const wait = original.requestForSession(input)
  expect(read()?.status).toBe('waiting')
  const id = original.listPending()[0]!.id
  await vi.advanceTimersByTimeAsync(5000)
  expect((await wait).status).toBe('pending')
  expect(read()?.status).toBe('waiting')
  original.dispose()
  topics.dispose()

  // The shared session has since moved, and an unrelated approval did not survive the restart.
  store.topicRepo.upsertTopic({
    chatId, topicAnchor: 'om_elsewhere', ownerBotId: botId, latestSessionId: input.sessionId,
    status: 'waiting', statusReason: 'approval', nowMs: Date.now() + 100,
  })
  topics = new TopicService({ ctx, store, getTransport: () => undefined })
  const restored = new FeishuAskUserService({ ...host, ...events })
  try {
    reconcileTopicHistory(store.db)
    restored.start()
    expect(read()?.status).toBe('waiting')
    expect(store.topicRepo.getTopic(chatId, 'om_elsewhere')?.status).toBe('failed')
    expect(store.topicRepo.getTopic(chatId, 'om_child')).toBeUndefined()
    host.resumeQuestion.mockImplementationOnce(() => true)
    if (delivery === 'sent') await restored.handleCardAction(click(id))
    else {
      expect(restored.listPending()[0]?.cardDeliveryError).toContain('offline')
      expect(restored.answerFromOwnerWeb(id, { skip: true }).ok).toBe(true)
    }
    expect(host.resumeQuestion).toHaveBeenCalledOnce()
    expect(read()).toMatchObject({ status: 'active', statusReason: 'queued' })
    host.resumeQuestion.mock.calls[0]![0].onAccepted()
    // A dispatch ACK alone cannot repair the interrupted turn from before the restart.
    expect(read()).toMatchObject({ status: 'failed', statusReason: 'interrupted' })
    expect(host.sendOriginCard).toHaveBeenCalledOnce()
  } finally { restored.dispose(); topics.dispose() }
})

it('restores both cards but only an originally valid question holds the reopened topic waiting', async () => {
  vi.useFakeTimers()
  const { service, host, input, binding, click } = lateFixture()
  service.dispose()
  const { store, ctx } = host
  const { botId, chatId } = binding
  const rootId = 'om_root'
  const key = { chatId, botId, topicAnchor: rootId }
  let eligible = true
  const turn = {
    ...binding, rootId, threadId: 'omt_question', messageId: 'om_request', replyToMessageId: rootId,
    replyMode: 'new-topic' as const, sessionMode: 'thread' as const, replyInThread: true,
    hasLiveTopicMember: () => eligible,
  }
  const read = () => store.topicRepo.getTopic(chatId, rootId)!
  const makeTopics = () => new TopicService({
    ctx, store, getTransport: () => undefined, getExecutingTurnContext: () => turn,
  })
  let topics = makeTopics()
  const hooks = {
    ...host, getExecutingTurnContext: () => turn,
    onInteractionPending: (event: TopicInteraction) => topics.markWaitingBySession({ ...event, reason: event.kind }),
    onInteractionSettled: (event: TopicInteraction) => topics.markActiveAfterInteractionBySession(event),
  }
  const original = new FeishuAskUserService(hooks)
  const ask = async () => {
    const request = original.requestForSession(input)
    await vi.advanceTimersByTimeAsync(5000)
    return (await request).questionId!
  }
  original.start()
  const current = await ask()
  await topics.markDone(key)
  await topics.reopenTopic(key)
  eligible = false
  const stale = await ask()
  expect(read().status).toBe('waiting')
  original.dispose()
  topics.dispose()

  topics = makeTopics()
  const restored = new FeishuAskUserService(hooks)
  try {
    reconcileTopicHistory(store.db)
    restored.start()
    expect(restored.listPending()).toHaveLength(2)
    expect(host.sendOriginCard).toHaveBeenCalledTimes(2)
    expect(read().status).toBe('waiting')
    await restored.handleCardAction(click(current))
    expect(read().status).toBe('active')
    const before = read()
    host.resumeQuestion.mockReturnValueOnce(true)
    await restored.handleCardAction(click(stale))
    const job = host.resumeQuestion.mock.calls.at(-1)![0]
    const prepared = prepareQuestionResume({
      store, connections: { getTransport: () => ({}) }, isDisposed: () => false,
    } as never, job)!
    const execution = topics.beginExecution({ msg: prepared.msg, sessionMode: 'thread', startedAtMs: Date.now(), recovery: true })
    expect(execution?.isLive()).toBe(false)
    job.onAccepted()
    await execution?.finish()
    expect(restored.listPending()).toHaveLength(0)
    expect(read()).toEqual(before)
  } finally { restored.dispose(); topics.dispose() }
})

it('keeps the original topic waiting for an undelivered approval after the question is cancelled', async () => {
  vi.useFakeTimers()
  const { service, host, input, binding } = lateFixture()
  service.dispose()
  const { store, ctx } = host
  const topics = new TopicService({ ctx, store, getTransport: () => undefined })
  const hooks = {
    ...host,
    onInteractionPending: (event: TopicInteraction) => topics.markWaitingBySession({ ...event, reason: event.kind }),
    onInteractionSettled: (event: TopicInteraction) => topics.markActiveAfterInteractionBySession(event),
  }
  const approvals = new FeishuApprovalService(hooks)
  const questions = new FeishuAskUserService(hooks)
  const status = () => store.topicRepo.getTopic(binding.chatId, 'om_root')?.status
  try {
    host.sendOriginCard.mockRejectedValueOnce(new Error('offline'))
    const approval = approvals.requestForSession({ sessionId: input.sessionId, toolName: 'example', timeoutMs: 5000 })
    expect(status()).toBe('waiting')
    const controller = new AbortController()
    const question = questions.requestForSession({ ...input, signal: controller.signal })
    controller.abort()
    expect((await question).status).toBe('cancelled')
    expect(approvals.listPending()[0]?.cardDeliveryError).toContain('offline')
    expect(status()).toBe('waiting')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await approval).toMatchObject({ outcome: 'rejected', status: 'timed_out' })
    expect(status()).toBe('failed')
  } finally { approvals.dispose(); questions.dispose(); topics.dispose() }
})
