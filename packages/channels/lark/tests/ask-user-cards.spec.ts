import { describe, expect, it } from 'vitest'
import {
  buildAskUserCard,
  buildAskUserPresentation,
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
      config: { width_mode: string }
      header: { template: string; title: { content: string } }
      body: { elements: Array<Record<string, unknown>> }
    }

    expect(card.schema).toBe('2.0')
    expect(card.config.width_mode).toBe('fill')
    expect(card.header.template).toBe('blue')
    expect(card.header.title.content).toContain('发布方式')

    const serialized = JSON.stringify(card)
    expect(serialized).toContain('在这张卡片上回答即可，稍后也能提交。')
    expect(serialized).toContain('[单选]')
    expect(serialized).not.toContain('demo@example.com')
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('secret_xyz')
    expect(serialized).toContain('Bearer [REDACTED]')

    // Quick option row + inline custom form with unique name + skip button
    const quickRow = card.body.elements.find(
      (el) =>
        el.tag === 'column_set' &&
        JSON.stringify(el).includes('"mode":"quick_option"'),
    )
    expect(quickRow).toBeDefined()
    const customForm = card.body.elements.find((el) => el.tag === 'form') as
      | { name: string; elements: Array<Record<string, unknown>> }
      | undefined
    expect(customForm).toBeDefined()
    expect(customForm?.name).toBe('ask_user_form_ask_demo_1')
    expect(customForm?.elements.some((el) => el.tag === 'input' && el.name === 'custom_0')).toBe(true)
    expect(
      customForm?.elements.some(
        (el) =>
          el.tag === 'button' &&
          el.form_action_type === 'submit' &&
          el.name === 'ask_submit_ask_demo_1',
      ),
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

  it('builds single unified form with select_static, multi_select_static, required checks, JSON array fallback, and custom summary', () => {
    const questions: LarkAskUserQuestionItem[] = [
      {
        id: 'env',
        header: '环境',
        question: '目标部署环境？',
        required: true,
        options: [{ label: 'Staging' }, { label: 'Prod' }],
      },
      {
        id: 'checks',
        header: '验收项',
        question: '需要执行哪些检查？',
        multiSelect: true,
        required: true,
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
    }) as {
      config: { width_mode: string }
      body: { elements: Array<Record<string, unknown>> }
    }
    expect(card.config.width_mode).toBe('fill')

    const form = card.body.elements.find((el) => el.tag === 'form') as {
      name: string
      elements: Array<Record<string, unknown>>
    }
    expect(form).toBeDefined()
    expect(form.name).toBe('ask_user_form_ask_multi_1')
    const serializedForm = JSON.stringify(form)
    expect(serializedForm).toContain('[单选]（必选）')
    expect(serializedForm).toContain('[多选]（必选）')
    expect(serializedForm).toContain('[填写]')
    expect(form.elements.some((el) => el.tag === 'select_static' && el.name === 'sel_0')).toBe(true)
    expect(
      form.elements.some((el) => el.tag === 'multi_select_static' && el.name === 'sel_1'),
    ).toBe(true)
    expect(form.elements.some((el) => el.tag === 'input' && el.name === 'custom_2')).toBe(true)
    expect(
      form.elements.some(
        (el) =>
          el.tag === 'button' &&
          el.name === 'ask_submit_ask_multi_1' &&
          (el.text as { content?: string })?.content === '确认提交',
      ),
    ).toBe(true)

    // Missing required question is blocked with clear Chinese error
    const missingReq = parseAskUserFormSubmission(questions, {
      sel_0: '1',
      custom_2: '仅填了备注',
    })
    expect(missingReq.ok).toBe(false)
    if (!missingReq.ok) {
      expect(missingReq.error).toContain('以下必填项尚未作答')
      expect(missingReq.error).toContain('第 2 题「验收项」')
    }

    // Supports JSON-encoded string array in multi_select_static form_value
    const parsed = parseAskUserFormSubmission(questions, {
      sel_0: '1',
      custom_0: '灰度优先',
      sel_1: '["0","2"]',
      custom_1: '冒烟验证',
      custom_2: '优先发布',
    })
    expect(parsed).toEqual({
      ok: true,
      answer: {
        answers: [
          { id: 'env', selected: ['Prod'], custom: '灰度优先' },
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
    }) as {
      config: { width_mode: string }
      header: { template: string }
      body: { elements: Array<Record<string, unknown>> }
    }
    expect(statusCard.config.width_mode).toBe('fill')
    expect(statusCard.header.template).toBe('green')
    expect(statusCard.body.elements.some((el) => el.tag === 'form')).toBe(false)
    const statusJson = JSON.stringify(statusCard)
    expect(statusJson).toContain('Prod')
    expect(statusJson).toContain('（补充：灰度优先）')
    expect(statusJson).toContain('＋ 补充新选项：冒烟验证')
    expect(statusJson).toContain('优先发布')
  })

  it('uses unified form card for single multi-select question', () => {
    const card = buildAskUserCard({
      questionId: 'ask_single_multi',
      questions: [
        {
          id: 'targets',
          header: '发布渠道',
          question: '选择目标渠道',
          multiSelect: true,
          options: [{ label: 'Web' }, { label: 'CLI' }],
        },
      ],
    }) as { body: { elements: Array<Record<string, unknown>> } }

    const form = card.body.elements.find((el) => el.tag === 'form') as {
      elements: Array<Record<string, unknown>>
    }
    expect(form).toBeDefined()
    expect(JSON.stringify(card)).toContain('在这张卡片上回答即可，稍后也能提交。')
    expect(form.elements.some((el) => el.tag === 'multi_select_static' && el.name === 'sel_0')).toBe(true)
    expect(form.elements.some((el) => el.tag === 'input' && el.name === 'custom_0')).toBe(true)
  })
})

it('keeps full question, detail and common-prefix choices without descriptions, with matching receipt numbers', () => {
  const label = '相同的发布范围'.repeat(25)
  const question = '详细问题'.repeat(90) + '题尾'
  const detail = '详情'.repeat(500) + '末尾'
  const questions = [{ id: 'q', question, detail, options: [{ label: label + '甲' }, { label: label + '乙' }] }]
  const card = JSON.stringify(buildAskUserCard({ questionId: 'ask_long', questions }))
  for (const part of ['题尾', '末尾', label + '甲', label + '乙', '选项 1', '选项 2', '稍后']) {
    expect(card).toContain(part)
  }
  const receipt = JSON.stringify(buildAskUserStatusCard({
    questions, answers: [{ id: 'q', selected: [label + '乙'] }], status: 'answered',
  }))
  expect(receipt).toContain(label + '乙')
  expect(receipt).toContain('选项 2')
})

it('redacts and escapes free text, preserves long descriptions and provides the full numbered overflow attachment', () => {
  const description = '这是一段说明'.repeat(60) + '说明尾部'
  const questions = [{ id: 'q', question: '<at id=all></at> **标题**', options: [
    { label: '第一个', description }, { label: '第二个（推荐）' },
  ] }]
  const regular = JSON.stringify(buildAskUserCard({ questions, questionId: 'ask_small' }))
  expect(regular).toContain('说明尾部')
  expect(regular).not.toContain('<at')
  expect(regular).toContain('★')
  const large = Array.from({ length: 16 }, (_, i) => ({
    id: String(i), question: '题干'.repeat(500) + '尾部' + i, multiSelect: true,
    options: Array.from({ length: 20 }, (_, n) => ({ label: '选项' + n, description: 'Bearer secret_xyz' })),
  }))
  const { card, attachment } = buildAskUserPresentation({ questions: large, questionId: 'ask_big' })
  expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThan(18_000)
  expect(JSON.stringify(card)).toContain('ask_big.txt')
  expect(JSON.stringify(card)).toContain('在这张卡片上回答即可，稍后也能提交。')
  expect(attachment).toContain('尾部15')
  expect(attachment).toContain('选项 20')
  expect(attachment).not.toContain('secret_xyz')
  expect(parseAskUserFormSubmission(large, { ord_0: '1、20', custom_0: '其他' })).toMatchObject({
    ok: true, answer: { answers: expect.arrayContaining([{ id: '0', selected: ['选项0', '选项19'], custom: '其他' }]) },
  })
  expect(parseAskUserFormSubmission(large, { ord_0: '21' }).ok).toBe(false)
})
