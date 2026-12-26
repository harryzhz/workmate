import type { Context } from '@deepseek-ai/cordis'
import type { AcpElicitationOutcome, AcpElicitationRequest, AcpTurnHandlers } from '@workmate/runtime-acp'
import { describe, expect, it, vi } from 'vitest'
import type { ExternalAgent } from '../src/external-agent.js'
import {
  ACP_POOL_PROTOCOL_VERSION,
  mapAcpElicitationToQuestions,
  mapAskAnswersToElicitationOutcome,
} from '../src/index.js'
import { executeAcpHandleTurn } from '../src/runtime/acp-runtime.js'

function makeRequest(
  properties: NonNullable<AcpElicitationRequest['requestedSchema']>['properties'],
  opts: { message?: string; required?: readonly string[] } = {},
): AcpElicitationRequest {
  return {
    mode: 'form',
    sessionId: 'sess-demo',
    message: opts.message ?? 'Please answer the following questions.',
    requestedSchema: {
      type: 'object',
      properties,
      ...(opts.required ? { required: opts.required } : {}),
    },
    rawParams: {},
  }
}

describe('ACP form elicitation <-> WorkMate userQuestions schema mapper', () => {
  it('folds agy-style qN + qN_other companion fields, preserves natural numeric order, and maps const back losslessly', () => {
    // Intentionally out of numeric order (Go map lexicographical ordering: q1, q10, q2)
    const req = makeRequest(
      {
        q1: {
          type: 'string',
          title: '发布方式',
          description: '选择发布策略',
          oneOf: [
            { const: 'opt_canary_id', title: '灰度发布', description: '先放 10% 流量' },
            { const: 'opt_full_id', title: '全量发布' },
          ],
        },
        q1_other: {
          type: 'string',
          title: '其他发布策略',
        },
        q10: {
          type: 'string',
          title: '备注',
          description: '额外备注说明',
        },
        q2: {
          type: 'array',
          title: '验收项',
          description: '需要执行哪些检查？',
          items: {
            type: 'string',
            anyOf: [
              { const: 'chk_unit', title: '单元测试' },
              { const: 'chk_e2e', title: 'E2E 冒烟' },
              { const: 'chk_ui', title: 'UI 复核' },
            ],
          },
        },
        q2_other: {
          type: 'string',
          title: '其他检查项',
        },
      },
      { required: ['q1', 'q2_other'] },
    )

    const { questions, plan } = mapAcpElicitationToQuestions(req)
    expect(questions.map((q) => q.id)).toEqual(['q1', 'q2', 'q10'])
    expect(questions[0]).toMatchObject({
      id: 'q1',
      header: '发布方式',
      question: '选择发布策略',
      required: true,
      options: [
        { label: '灰度发布', description: '先放 10% 流量' },
        { label: '全量发布' },
      ],
    })
    // q2 itself is not in required; q2_other being required does not mark q2 required
    expect(questions[1]).toMatchObject({
      id: 'q2',
      header: '验收项',
      question: '需要执行哪些检查？',
      multiSelect: true,
    })
    expect(questions[1]?.required).toBeUndefined()
    expect(questions[2]).toMatchObject({
      id: 'q10',
      header: '备注',
      question: '额外备注说明',
    })

    const outcome = mapAskAnswersToElicitationOutcome(plan, {
      answers: [
        { id: 'q1', selected: ['灰度发布'], custom: '优先华东集群' },
        { id: 'q2', selected: ['单元测试', 'UI 复核'], custom: '压测 10 分钟' },
        { id: 'q10', selected: [], custom: '周五前完成' },
      ],
    })
    expect(outcome).toEqual({
      action: 'accept',
      content: {
        q1: 'opt_canary_id',
        q1_other: '优先华东集群',
        q2: ['chk_unit', 'chk_ui'],
        q2_other: '压测 10 分钟',
        q10: '周五前完成',
      },
    })
  })

  it('folds claude-agent-acp question_0 + question_0_custom with _meta.jetbrains.air.customAnswer and reuses top message on single question', () => {
    const req = makeRequest(
      {
        question_0: {
          type: 'string',
          title: '目标框架',
          oneOf: [
            { const: 'react', title: 'React' },
            { const: 'vue', title: 'Vue' },
          ],
        },
        question_0_custom: {
          type: 'string',
          description: '自定义框架',
          _meta: {
            jetbrains: {
              air: {
                customAnswer: { questionId: 'question_0' },
              },
            },
          },
        },
      },
      { message: '你希望采用哪个前端框架？', required: ['question_0'] },
    )

    const { questions, plan } = mapAcpElicitationToQuestions(req)
    expect(questions).toHaveLength(1)
    expect(questions[0]).toEqual({
      id: 'question_0',
      header: '目标框架',
      question: '你希望采用哪个前端框架？',
      required: true,
      options: [{ label: 'React' }, { label: 'Vue' }],
    })

    const outcome = mapAskAnswersToElicitationOutcome(plan, {
      answers: [{ id: 'question_0', selected: [], custom: 'Svelte' }],
    })
    expect(outcome).toEqual({
      action: 'accept',
      content: {
        question_0_custom: 'Svelte',
      },
    })
  })

  it('disambiguates duplicate option titles while preserving lossless const round-trip', () => {
    const req = makeRequest({
      region: {
        type: 'string',
        description: '选择集群',
        oneOf: [
          { const: 'cn-east-1', title: '华东集群' },
          { const: 'cn-east-2', title: '华东集群' },
        ],
      },
    })
    const { questions, plan } = mapAcpElicitationToQuestions(req)
    expect(questions[0]?.options?.map((o) => o.label)).toEqual([
      '华东集群',
      '华东集群 (cn-east-2)',
    ])
    const outcome = mapAskAnswersToElicitationOutcome(plan, {
      answers: [{ id: 'region', selected: ['华东集群 (cn-east-2)'] }],
    })
    expect(outcome).toEqual({
      action: 'accept',
      content: { region: 'cn-east-2' },
    })
  })

  it('maps generic MCP form primitives (enum+enumNames, array without companion, boolean, number, integer) and declines on skip', () => {
    const req = makeRequest(
      {
        tier: { type: 'string', title: '规格', enum: ['sm', 'lg'], enumNames: ['标准版', '企业版'] },
        tags: { type: 'array', title: '标签', items: { type: 'string', enum: ['web', 'cli'] } },
        dryRun: { type: 'boolean', title: '仅演练' },
        replicas: { type: 'integer', title: '副本数' },
        threshold: { type: 'number', title: '阈值' },
        invalidNum: { type: 'integer', title: '无效整数' },
      },
      { required: ['tier'] },
    )

    const { questions, plan } = mapAcpElicitationToQuestions(req)
    expect(questions.map((q) => q.id)).toEqual([
      'tier',
      'tags',
      'dryRun',
      'replicas',
      'threshold',
      'invalidNum',
    ])
    expect(questions[2]?.options?.map((o) => o.label)).toEqual(['是', '否'])

    // Skip -> decline
    const skipped = mapAskAnswersToElicitationOutcome(plan, {
      answers: questions.map((q) => ({ id: q.id, selected: [] })),
    })
    expect(skipped).toEqual({ action: 'decline' })

    // Filled -> typed wire values; multi-select without companion splits custom; invalid integer omitted (no NaN)
    const accepted = mapAskAnswersToElicitationOutcome(plan, {
      answers: [
        { id: 'tier', selected: ['企业版'] },
        { id: 'tags', selected: ['web'], custom: 'mobile，desktop、web' },
        { id: 'dryRun', selected: ['是'] },
        { id: 'replicas', selected: [], custom: '3' },
        { id: 'threshold', selected: [], custom: '0.85' },
        { id: 'invalidNum', selected: [], custom: 'not-a-number' },
      ],
    })
    expect(accepted).toEqual({
      action: 'accept',
      content: {
        tier: 'lg',
        tags: ['web', 'mobile', 'desktop'],
        dryRun: true,
        replicas: 3,
        threshold: 0.85,
      },
    })
  })

  it('bridges executeAcpHandleTurn onElicitation to ctx.userQuestions and fails closed on errors/abort', async () => {
    expect(ACP_POOL_PROTOCOL_VERSION).toBeGreaterThanOrEqual(10)

    const askSpy = vi.fn(async () => ({
      answers: [{ id: 'q1', selected: ['方案 A'] }],
    }))
    const warnSpy = vi.fn()
    const fakeCtx = {
      get: (key: string) => (key === 'userQuestions' ? { ask: askSpy } : undefined),
      logger: { warn: warnSpy },
    } as unknown as Context
    const fakeAgent = { id: 'agent-1', session: { id: 'sess-1' } } as unknown as ExternalAgent

    const outcomes: AcpElicitationOutcome[] = []
    const handle = {
      setModel: vi.fn(async () => {}),
      setThoughtLevel: vi.fn(async () => {}),
      runTurn: vi.fn(async (_prompt: unknown, handlers?: AcpTurnHandlers) => {
        const req = makeRequest({
          q1: {
            type: 'string',
            description: '选方案',
            oneOf: [
              { const: 'plan_a', title: '方案 A' },
              { const: 'plan_b', title: '方案 B' },
            ],
          },
        })
        outcomes.push(await handlers!.onElicitation!(req, new AbortController().signal))

        // Timeout error -> fail-closed cancel without warning spam
        askSpy.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ASK_TIMED_OUT' }))
        outcomes.push(await handlers!.onElicitation!(req, new AbortController().signal))

        // Pre-aborted signal -> fail-closed cancel without invoking ask
        const abortedAc = new AbortController()
        abortedAc.abort()
        outcomes.push(await handlers!.onElicitation!(req, abortedAc.signal))

        return { text: 'done', stopReason: 'end_turn' }
      }),
    }

    const result = await executeAcpHandleTurn(
      fakeCtx,
      fakeAgent,
      handle,
      { messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, timestamp: Date.now() }] } as never,
      () => {},
      new AbortController().signal,
    )

    expect(result.status).toBe('completed')
    expect(askSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(outcomes).toEqual([
      { action: 'accept', content: { q1: 'plan_a' } },
      { action: 'cancel' },
      { action: 'cancel' },
    ])
  })
})

it('ends only the current ACP prompt for pending answers and leaves the parent session resumable', async () => {
  const ctx = { get: () => ({ ask: async () => { throw Object.assign(new Error('pending'), { code: 'ASK_PENDING' }) } }) }
  const parent = new AbortController()
  const onEvent = vi.fn()
  const handle = {
    setModel: vi.fn(), setThoughtLevel: vi.fn(),
    runTurn: async (_prompt: unknown, handlers: AcpTurnHandlers, signal: AbortSignal) => {
      handlers.onEvent?.({ type: 'text-delta', text: '已核对当前配置。' })
      const req = makeRequest({ choice: { type: 'string', title: '颜色' } })
      expect(await handlers.onElicitation!(req, signal)).toEqual({ action: 'cancel' })
      expect(signal.aborted).toBe(true)
      return { text: '', stopReason: 'cancelled' }
    },
  }
  const result = await executeAcpHandleTurn(ctx as unknown as Context, {} as ExternalAgent,
    handle, { messages: [] } as never, onEvent, parent.signal)
  expect(parent.signal.aborted).toBe(false)
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'text-delta', text: '已核对当前配置。' })
  expect(result.status).toBe('completed')
})
