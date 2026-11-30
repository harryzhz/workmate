import { describe, expect, it } from 'vitest'
import {
  buildAskUserCard,
  buildAskUserStatusCard,
  parseAskUserFormSubmission,
  type LarkAskUserQuestionItem,
} from '../src/index.js'

describe('Feishu Card JSON 2.0 AskUser cards and form parser', () => {
  it('builds single-question quick-option buttons plus inline custom form and redacts PII/secrets', () => {
    const q: LarkAskUserQuestionItem = {
      id: 'deploy_strategy',
      header: '发布方式',
      question: '请选择发布策略（联系 demo@example.com 13800138000 Bearer secret_xyz）',
      options: [
        { label: '灰度发布 (Recommended)', description: '先放 10% 流量观察' },
        { label: '全量发布', description: '直接全量生效' },
      ],
    }
    const card = buildAskUserCard({
      questionId: 'ask_demo_1',
      questions: [q],
      requesterName: 'Alex Chen',
      timeoutMinutes: 10,
      sessionUrl: 'http://127.0.0.1:3980/#session=s1',
    }) as {
      schema: string
      header: { template: string; title: { content: string } }
      body: { elements: Array<Record<string, unknown>> }
    }

    expect(card.schema).toBe('2.0')
    expect(card.header.template).toBe('blue')
    expect(card.header.title.content).toContain('发布方式')

    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain('demo@example.com')
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('secret_xyz')
    expect(serialized).toContain('Bearer [REDACTED]')

    // Quick option row + inline custom form + skip button
    const quickRow = card.body.elements.find(
      (el) =>
        el.tag === 'column_set' &&
        JSON.stringify(el).includes('"mode":"quick_option"'),
    )
    expect(quickRow).toBeDefined()
    const customForm = card.body.elements.find((el) => el.tag === 'form') as
      | { elements: Array<Record<string, unknown>> }
      | undefined
    expect(customForm).toBeDefined()
    expect(customForm?.elements.some((el) => el.tag === 'input' && el.name === 'custom_0')).toBe(true)
    expect(
      customForm?.elements.some((el) => el.tag === 'button' && el.form_action_type === 'submit'),
    ).toBe(true)
    expect(serialized).toContain('"mode":"skip"')
  })

  it('omits custom input and skip button for strict approval intent', () => {
    const card = buildAskUserCard({
      questionId: 'ask_appr_1',
      questions: [
        {
          id: 'perm',
          question: '允许访问剪贴板？',
          detail: '读取剪贴板以粘贴内容',
          options: [{ label: 'Allow' }, { label: 'Reject' }],
          intent: { kind: 'approval', approve: 'Allow', reject: 'Reject' },
        },
      ],
    }) as { header: { template: string }; body: { elements: Array<Record<string, unknown>> } }

    expect(card.header.template).toBe('orange')
    expect(card.body.elements.some((el) => el.tag === 'form')).toBe(false)
    expect(JSON.stringify(card)).not.toContain('"mode":"skip"')
  })

  it('builds single unified form with select_static, multi_select_static, and inputs for multi-question batches', () => {
    const questions: LarkAskUserQuestionItem[] = [
      {
        id: 'env',
        header: '环境',
        question: '目标部署环境？',
        options: [{ label: 'Staging' }, { label: 'Prod' }],
      },
      {
        id: 'checks',
        header: '验收项',
        question: '需要执行哪些检查？',
        multiSelect: true,
        options: [{ label: '单测' }, { label: 'E2E' }, { label: '压测' }],
      },
      {
        id: 'notes',
        question: '补充备注',
      },
    ]

    const card = buildAskUserCard({
      questionId: 'ask_multi_1',
      questions,
    }) as { body: { elements: Array<Record<string, unknown>> } }

    const form = card.body.elements.find((el) => el.tag === 'form') as {
      elements: Array<Record<string, unknown>>
    }
    expect(form).toBeDefined()
    expect(form.elements.some((el) => el.tag === 'select_static' && el.name === 'sel_0')).toBe(true)
    expect(
      form.elements.some((el) => el.tag === 'multi_select_static' && el.name === 'sel_1'),
    ).toBe(true)
    expect(form.elements.some((el) => el.tag === 'input' && el.name === 'custom_2')).toBe(true)

    const parsed = parseAskUserFormSubmission(questions, {
      sel_0: '1',
      sel_1: ['0', '2'],
      custom_1: '冒烟验证',
      custom_2: '优先发布',
    })
    expect(parsed).toEqual({
      ok: true,
      answer: {
        answers: [
          { id: 'env', selected: ['Prod'] },
          { id: 'checks', selected: ['单测', '压测'], custom: '冒烟验证' },
          { id: 'notes', selected: [], custom: '优先发布' },
        ],
      },
    })

    const empty = parseAskUserFormSubmission(questions, { custom_0: '   ' })
    expect(empty.ok).toBe(false)

    const statusCard = buildAskUserStatusCard({
      questions,
      answers: parsed.ok ? parsed.answer.answers : [],
      status: 'answered',
      operatorLabel: 'Alex Chen',
      resolvedAtText: '13:55:00',
    }) as { header: { template: string }; body: { elements: Array<Record<string, unknown>> } }
    expect(statusCard.header.template).toBe('green')
    expect(statusCard.body.elements.some((el) => el.tag === 'form')).toBe(false)
    expect(JSON.stringify(statusCard)).toContain('Prod')
    expect(JSON.stringify(statusCard)).toContain('优先发布')
  })
})
