import { redactSecretsAndPii } from './cards.js'

export interface LarkAskUserOption {
  readonly label: string
  readonly description?: string
}

export type LarkAskUserIntent =
  | {
      readonly kind: 'plan-review'
      readonly approve: string
    }
  | {
      readonly kind: 'approval'
      readonly approve: string
      readonly reject: string
      readonly always?: string
    }

export interface LarkAskUserQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly LarkAskUserOption[]
  readonly multiSelect?: boolean
  readonly required?: boolean
  readonly intent?: LarkAskUserIntent
}

export interface LarkAskUserAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface LarkAskUserAnswer {
  readonly answers: readonly LarkAskUserAnswerItem[]
}

export type LarkAskUserResolutionStatus = 'answered' | 'skipped' | 'timed_out' | 'cancelled'

export interface AskUserCardOptions {
  readonly questionId: string
  readonly questions: readonly LarkAskUserQuestionItem[]
  readonly requesterName?: string
  readonly timeoutMinutes?: number
  readonly sessionUrl?: string
}

export interface AskUserStatusCardOptions {
  readonly questions: readonly LarkAskUserQuestionItem[]
  readonly answers?: readonly LarkAskUserAnswerItem[]
  readonly status: LarkAskUserResolutionStatus
  readonly operatorLabel?: string
  readonly resolvedAtText?: string
  readonly sessionUrl?: string
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`
}

export function sanitizeAskUserTextForCard(raw: string, maxLen = 600): string {
  const cleaned = redactSecretsAndPii(raw)
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned
}

function resolveButtonType(
  item: LarkAskUserQuestionItem,
  option: LarkAskUserOption,
  index: number,
): 'primary' | 'default' | 'danger' {
  if (item.intent?.kind === 'approval') {
    if (option.label === item.intent.approve) return 'primary'
    if (option.label === item.intent.reject) return 'danger'
    return 'default'
  }
  if (item.intent?.kind === 'plan-review') {
    return option.label === item.intent.approve ? 'primary' : 'default'
  }
  if (option.label.includes('(Recommended)') || option.label.includes('（推荐）')) {
    return 'primary'
  }
  return index === 0 ? 'primary' : 'default'
}

function sanitizeFormNameSuffix(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 40) || 'q'
}

function buildQuestionBadges(item: LarkAskUserQuestionItem): string {
  if (item.intent?.kind === 'approval') return ''
  const hasOptions = (item.options?.length ?? 0) > 0
  const kindTag = hasOptions ? (item.multiSelect ? '[多选]' : '[单选]') : '[填写]'
  const reqTag = item.required ? (hasOptions ? '（必选）' : '（必填）') : ''
  return `${kindTag}${reqTag} `
}

// Reserve space for callback guidance added by the transport.
const CARD_BUDGET = 18_000
const fitsCard = (card: object) => Buffer.byteLength(JSON.stringify(card)) <= CARD_BUDGET

function cardText(raw: string): string {
  return redactSecretsAndPii(raw)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\*_\x60~]|\[(?=[^\n]*\]\())/g, '\\$1')
}

function formatOption(option: LarkAskUserOption, index: number): string {
  const label = redactSecretsAndPii(option.label)
  const number = `选项 ${index + 1}`
  if (label.length <= 6 && !/[\r\n]/.test(label)) return `${index + 1} · ${label}`
  return /\(Recommended\)|（推荐）/.test(label) ? `${number} ★` : number
}

function buildQuestionMarkdown(item: LarkAskUserQuestionItem, index: number, total: number): string {
  const prefix = total > 1 ? `第 ${index + 1} 题 · ` : ''
  const title = `${prefix}${buildQuestionBadges(item)}${cardText(item.header || '')}`.trim()
  const lines = [...(title ? [`**${title}**`] : []), cardText(item.question)]
  if (item.detail) lines.push(cardText(item.detail))
  for (const [i, option] of (item.options ?? []).entries()) {
    const label = `**选项 ${i + 1}**　${cardText(option.label)}`
    lines.push(option.description ? `${label}\n${cardText(option.description)}` : label)
  }
  return lines.join('\n\n')
}

function buildQuickOptionRows(
  questionId: string,
  item: LarkAskUserQuestionItem,
): Record<string, unknown>[] {
  const options = item.options ?? []
  const rows: Record<string, unknown>[] = []
  const perRow = 2

  for (let start = 0; start < options.length; start += perRow) {
    const slice = options.slice(start, start + perRow)
    rows.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: slice.map((opt, offset) => {
        const idx = start + offset
        return {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: {
                tag: 'plain_text',
                content: formatOption(opt, idx),
              },
              type: resolveButtonType(item, opt, idx),
              value: {
                kind: 'dsh_ask_user',
                questionId,
                mode: 'quick_option',
                optionIndex: idx,
              },
            },
          ],
        }
      }),
    })
  }
  return rows
}

function buildSkipAndLinkFooter(
  questionId: string,
  allowSkip: boolean,
  sessionUrl?: string,
  skipLabel = '跳过',
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (allowSkip) {
    out.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: skipLabel },
              type: 'default',
              size: 'small',
              value: {
                kind: 'dsh_ask_user',
                questionId,
                mode: 'skip',
              },
            },
          ],
        },
      ],
    })
  }
  if (sessionUrl) {
    out.push({
      tag: 'markdown',
      content: `[在 WorkMate 查看上下文](${sessionUrl})`,
    })
  }
  return out
}

const ORDINARY_QUESTION_GUIDE = '在这张卡片上回答即可，稍后也能提交。'

function renderAskUserCard(options: AskUserCardOptions): Record<string, unknown> {
  const { questionId, questions } = options
  const first = questions[0]
  const isSingleQuickSelect =
    questions.length === 1 &&
    first !== undefined &&
    !first.multiSelect &&
    (first.options?.length ?? 0) > 0 &&
    (first.options?.length ?? 0) <= 6
  const isStrictApprovalIntent =
    questions.length === 1 && first?.intent?.kind === 'approval'
  const isPlanReview = questions.length === 1 && first?.intent?.kind === 'plan-review'

  const headerTitle =
    questions.length === 1 && first?.header?.trim()
      ? `需要确认 · ${truncateText(sanitizeAskUserTextForCard(first.header, 32), 32)}`
      : isPlanReview
        ? '方案确认 · 请选择或补充意见'
        : questions.length > 1
          ? `需要你确认 ${questions.length} 项问题`
          : '需要你选择或补充信息'
  const headerTemplate = isStrictApprovalIntent ? 'orange' : isPlanReview ? 'indigo' : 'blue'

  const elements: Record<string, unknown>[] = []
  const metaParts: string[] = []
  if (options.requesterName?.trim()) {
    metaParts.push(`**发起成员**：${cardText(sanitizeAskUserTextForCard(options.requesterName, 40))}`)
  }
  if (questions.every((q) => !q.intent)) {
    metaParts.push(ORDINARY_QUESTION_GUIDE)
  } else if (options.timeoutMinutes && options.timeoutMinutes > 0) {
    metaParts.push(`*建议在 ${options.timeoutMinutes} 分钟内回复*`)
  }
  if (metaParts.length > 0) {
    elements.push({
      tag: 'markdown',
      content: metaParts.join(' · '),
    })
  }

  const formSuffix = sanitizeFormNameSuffix(questionId)
  const formName = `ask_user_form_${formSuffix}`
  const submitButtonName = `ask_submit_${formSuffix}`

  if (isSingleQuickSelect && first) {
    elements.push({
      tag: 'markdown',
      content: buildQuestionMarkdown(first, 0, 1),
    })
    elements.push(...buildQuickOptionRows(questionId, first))

    if (!isStrictApprovalIntent) {
      elements.push({ tag: 'hr' })
      elements.push({
        tag: 'form',
        name: formName,
        elements: [
          {
            tag: 'input',
            name: 'custom_0',
            width: 'fill',
            max_length: 1000,
            placeholder: {
              tag: 'plain_text',
              content: '或输入自定义新选项 / 补充说明…',
            },
          },
          {
            tag: 'button',
            name: submitButtonName,
            text: { tag: 'plain_text', content: '提交自定义选项' },
            type: 'default',
            form_action_type: 'submit',
            value: {
              kind: 'dsh_ask_user',
              questionId,
              mode: 'form',
            },
          },
        ],
      })
    }
    elements.push(...buildSkipAndLinkFooter(questionId, !isStrictApprovalIntent, options.sessionUrl, '跳过'))
  } else {
    const formElements: Record<string, unknown>[] = []
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i]!
      if (i > 0) formElements.push({ tag: 'hr' })
      formElements.push({
        tag: 'markdown',
        content: buildQuestionMarkdown(q, i, questions.length),
      })
      const opts = q.options ?? []
      if (opts.length > 0) {
        formElements.push({
          tag: q.multiSelect ? 'multi_select_static' : 'select_static',
          name: `sel_${i}`,
          width: 'fill',
          placeholder: {
            tag: 'plain_text',
            content: q.multiSelect
              ? '选择一个或多个选项（可留空或配合下方补充新选项）'
              : '请选择一个选项（或留空改填下方自定义）',
          },
          options: opts.map((opt, idx) => ({
            text: {
              tag: 'plain_text',
              content: formatOption(opt, idx),
            },
            value: String(idx),
          })),
        })
      }
      if (q.intent?.kind !== 'approval') {
        formElements.push({
          tag: 'input',
          name: `custom_${i}`,
          width: 'fill',
          max_length: 1000,
          placeholder: {
            tag: 'plain_text',
            content:
              opts.length === 0
                ? '请输入你的回答…'
                : q.multiSelect
                  ? '补充自定义新选项（可选；多条可用逗号/顿号分隔，会与上方已选项合并提交）'
                  : '或输入自定义新选项 / 补充说明（可选）',
          },
        })
      }
    }
    formElements.push({
      tag: 'button',
      name: submitButtonName,
      text: { tag: 'plain_text', content: '确认提交' },
      type: 'primary',
      form_action_type: 'submit',
      value: {
        kind: 'dsh_ask_user',
        questionId,
        mode: 'form',
      },
    })
    elements.push({
      tag: 'form',
      name: formName,
      elements: formElements,
    })
    elements.push(
      ...buildSkipAndLinkFooter(
        questionId,
        !isStrictApprovalIntent,
        options.sessionUrl,
        questions.length > 1 ? '跳过全部' : '跳过',
      ),
    )
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
    },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      template: headerTemplate,
    },
    body: { elements },
  }
}

export function buildAskUserPresentation(options: AskUserCardOptions): {
  card: Record<string, unknown>
  attachment?: string
} {
  const card = renderAskUserCard(options)
  if (fitsCard(card)) return { card }

  const { questions, questionId } = options
  const attachment = questions.map((q, i) => [
    `第 ${i + 1} 题　${buildQuestionBadges(q)}${q.header || ''}`, q.question, q.detail,
    ...(q.options ?? []).map((o, j) => `选项 ${j + 1}　${o.label}${o.description ? '\n' + o.description : ''}`),
  ].filter(Boolean).map((line) => redactSecretsAndPii(line!)).join('\n')).join('\n\n')
  const notice = `全文较长，请查看同一对话中的 ${questionId}.txt，按题内编号作答。`
  const compact = renderAskUserCard({
    ...options,
    questions: questions.map((q, index) => ({
      ...q, header: undefined, detail: undefined, question: index ? '按附件编号作答' : notice,
      options: q.options?.map((opt) => ({ label: opt.label })),
    })),
  })
  if (fitsCard(compact)) return { card: compact, attachment }

  // A large batch can exceed the budget even with only dropdown controls.
  const guidance = questions.every(q => !q.intent) ? ORDINARY_QUESTION_GUIDE : ' 可稍后提交。'
  const fields = questions.flatMap((q, i) => [
    { tag: 'markdown', content: `第 ${i + 1} 题 ${buildQuestionBadges(q)}` },
    ...(q.options?.length ? [{
      tag: 'input', name: `ord_${i}`, width: 'fill',
      placeholder: { tag: 'plain_text', content: q.multiSelect ? '填写选项编号，用逗号分隔' : '填写选项编号' },
    }] : []),
    { tag: 'input', name: `custom_${i}`, width: 'fill', placeholder: { tag: 'plain_text', content: '填写回答或补充' } },
  ])
  const form = {
    tag: 'form', name: `ask_user_form_${questionId}`,
    elements: [...fields, {
      tag: 'button', type: 'primary', name: `ask_submit_${questionId}`, form_action_type: 'submit',
      text: { tag: 'plain_text', content: '确认提交' }, value: { kind: 'dsh_ask_user', questionId, mode: 'form' },
    }],
  }
  return {
    card: { ...compact, body: { elements: [
      { tag: 'markdown', content: notice + guidance }, form, ...buildSkipAndLinkFooter(questionId, true, options.sessionUrl),
    ] } }, attachment,
  }
}

export function buildAskUserCard(options: AskUserCardOptions): Record<string, unknown> {
  return buildAskUserPresentation(options).card
}

export function buildAskUserStatusCard(options: AskUserStatusCardOptions): Record<string, unknown> {
  const meta: Record<
    LarkAskUserResolutionStatus,
    { readonly title: string; readonly template: 'green' | 'grey'; readonly summary: string }
  > = {
    answered: {
      title: '已收到你的回答',
      template: 'green',
      summary: options.operatorLabel ? `已由 **${cardText(options.operatorLabel)}** 提交` : '已提交回答',
    },
    skipped: {
      title: '已跳过提问',
      template: 'grey',
      summary: options.operatorLabel ? `已由 **${cardText(options.operatorLabel)}** 跳过` : '已跳过本次提问',
    },
    timed_out: {
      title: '提问已超时结束',
      template: 'grey',
      summary: '超过等待时限未收到回复，已自动关闭',
    },
    cancelled: {
      title: '提问已取消',
      template: 'grey',
      summary: '当前对话轮次已结束或撤回，提问卡片已关闭',
    },
  }
  const selectedMeta = meta[options.status]
  const answerById = new Map((options.answers ?? []).map((a) => [a.id, a]))
  const lines: string[] = [
    `**处理状态**：${selectedMeta.summary}${options.resolvedAtText ? `（${options.resolvedAtText}）` : ''}`,
  ]

  for (let i = 0; i < options.questions.length; i += 1) {
    const q = options.questions[i]!
    const ans = answerById.get(q.id)
    const qLabel = cardText([q.header, q.question].filter(Boolean).join(' · '))
    const selectedText =
      ans?.selected && ans.selected.length > 0
        ? ans.selected.map((s) => {
            const idx = q.options?.findIndex((o) => o.label === s) ?? -1
            return `${idx >= 0 ? '选项 ' + (idx + 1) + '　' : ''}${cardText(s)}`
          }).join('、')
        : ''
    const customText = ans?.custom?.trim() ? cardText(ans.custom) : ''

    let answerText: string
    if (selectedText && customText) {
      answerText = q.multiSelect
        ? `${selectedText} ＋ 补充新选项：${customText}`
        : `${selectedText}（补充：${customText}）`
    } else if (selectedText) {
      answerText = selectedText
    } else if (customText) {
      answerText = `自定义：${customText}`
    } else {
      answerText = options.status === 'answered' ? '（未填写）' : '—'
    }
    lines.push(`${options.questions.length > 1 ? `${i + 1}. ` : ''}**${qLabel}**：${answerText}`)
  }

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: lines.join('\n'),
    },
  ]
  if (!fitsCard(elements)) {
    // Retain stable numbers even when a receipt cannot fit the full question and answer text.
    elements[0] = { tag: 'markdown', content: [
      lines[0], ...options.questions.map((q, i) => {
        const a = answerById.get(q.id)
        const nums = a?.selected.map((label) => (q.options?.findIndex((o) => o.label === label) ?? -1) + 1)
        return `第 ${i + 1} 题　${nums?.length ? '选项 ' + nums.join('、') : '—'}${a?.custom ? ' · 已填写补充' : ''}`
      }), '回执较长，可通过 workmate ask list 查看最近的完整回答。',
    ].join('\n') }
  }
  if (options.sessionUrl) {
    elements.push({
      tag: 'markdown',
      content: `[在 WorkMate 查看上下文](${options.sessionUrl})`,
    })
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
    },
    header: {
      title: { tag: 'plain_text', content: selectedMeta.title },
      template: selectedMeta.template,
    },
    body: { elements },
  }
}

function extractSelectionTokens(rawSel: unknown): string[] {
  if (Array.isArray(rawSel)) {
    return rawSel
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : ''))
      .filter(Boolean)
  }
  if (typeof rawSel === 'number' && Number.isInteger(rawSel)) {
    return [String(rawSel)]
  }
  if (typeof rawSel === 'string') {
    const trimmed = rawSel.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          return parsed
            .map((item) =>
              typeof item === 'string' || typeof item === 'number' ? String(item).trim() : '',
            )
            .filter(Boolean)
        }
      } catch {
        // Not a JSON array string; treat as a single raw selection token.
      }
    }
    return [trimmed]
  }
  return []
}

/**
 * Shared required-question validator used by Feishu card form callbacks,
 * Owner Web submissions, and UI client-side guards.
 */
export function validateRequiredAskUserAnswers(
  questions: readonly LarkAskUserQuestionItem[],
  answers: readonly LarkAskUserAnswerItem[],
): string | undefined {
  const byId = new Map(answers.map((a) => [a.id, a]))
  const missing: string[] = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!
    if (!q.required) continue
    const ans = byId.get(q.id)
    const hasSelected = Boolean(ans && ans.selected.length > 0)
    const hasCustom = Boolean(ans?.custom?.trim())
    if (hasSelected || hasCustom) continue
    const label = truncateText(sanitizeAskUserTextForCard(q.header || q.question, 24), 24)
    missing.push(questions.length > 1 ? `第 ${i + 1} 题「${label}」` : `「${label}」`)
  }
  if (missing.length === 0) return undefined
  return `以下必填项尚未作答：${missing.join('、')}`
}

export function parseAskUserFormSubmission(
  questions: readonly LarkAskUserQuestionItem[],
  formValue: Record<string, unknown> | undefined,
):
  | { readonly ok: true; readonly answer: LarkAskUserAnswer }
  | { readonly ok: false; readonly error: string } {
  const raw = formValue ?? {}
  const answers: LarkAskUserAnswerItem[] = []
  let hasAnyAnswer = false

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!
    const opts = q.options ?? []
    const ordinal = String(raw[`ord_${i}`] ?? '').trim()
    const numbers = ordinal ? ordinal.split(/[,，、\s]+/).map(Number) : []
    if (numbers.some((n) => !Number.isInteger(n) || n < 1 || n > opts.length)) {
      return { ok: false, error: `第 ${i + 1} 题的编号无效，请对照附件检查` }
    }
    const rawSel = ordinal ? numbers.map((n) => n - 1) : raw[`sel_${i}`]
    const rawCustom = raw[`custom_${i}`]

    const selected: string[] = []
    const rawTokens = extractSelectionTokens(rawSel)
    for (const token of rawTokens) {
      const idx = Number(token)
      if (Number.isInteger(idx) && idx >= 0 && idx < opts.length) {
        const label = opts[idx]!.label
        if (!selected.includes(label)) selected.push(label)
      } else {
        const matched = opts.find((o) => o.label === token)
        if (matched && !selected.includes(matched.label)) {
          selected.push(matched.label)
        }
      }
    }

    if (typeof rawCustom === 'string' && rawCustom.length > 1000) return { ok: false, error: '补充内容不能超过 1000 字' }
    if (!q.multiSelect && selected.length > 1) return { ok: false, error: `第 ${i + 1} 题只能单选` }
    const custom = typeof rawCustom === 'string' ? rawCustom.trim() : ''
    if (selected.length > 0 || custom.length > 0) {
      hasAnyAnswer = true
    }
    answers.push({
      id: q.id,
      selected,
      ...(custom ? { custom } : {}),
    })
  }

  const requiredError = validateRequiredAskUserAnswers(questions, answers)
  if (requiredError) {
    return { ok: false, error: requiredError }
  }

  if (!hasAnyAnswer) {
    return {
      ok: false,
      error: '请至少选择一个选项或填写自定义回答（如需跳过请点击“跳过”）',
    }
  }
  return { ok: true, answer: { answers } }
}
