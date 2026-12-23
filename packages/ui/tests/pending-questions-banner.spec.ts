import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getAskQuestionCustomPlaceholder,
  getAskQuestionKindLabel,
  getQuestionWaitHint,
  validatePendingQuestionAnswers,
} from '../src/components/PendingQuestionsBanner.js'
import { ensureLarkUiStyles } from '../src/styles.js'
import type { AskUserQuestionItem, PendingUserQuestionView } from '../src/types.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PendingQuestionsBanner model helpers and token styles', () => {
  it('labels question kinds and placeholders accurately for single, multi-select, free-text, and approval', () => {
    const single: AskUserQuestionItem = {
      id: 'q1',
      question: '选择环境',
      options: [{ label: 'Staging' }, { label: 'Prod' }],
    }
    const multi: AskUserQuestionItem = {
      id: 'q2',
      question: '选择检查项',
      multiSelect: true,
      options: [{ label: '单测' }, { label: 'E2E' }],
    }
    const freeText: AskUserQuestionItem = {
      id: 'q3',
      question: '补充备注',
    }
    const approval: AskUserQuestionItem = {
      id: 'q4',
      question: '允许执行？',
      options: [{ label: '允许' }, { label: '拒绝' }],
      intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
    }

    expect(getAskQuestionKindLabel(single)).toBe('单选')
    expect(getAskQuestionKindLabel(multi)).toBe('多选')
    expect(getAskQuestionKindLabel(freeText)).toBe('填写')
    expect(getAskQuestionKindLabel(approval)).toBeUndefined()

    expect(getAskQuestionCustomPlaceholder(single)).toContain('自定义新选项')
    expect(getAskQuestionCustomPlaceholder(multi)).toContain('逗号/顿号分隔')
    expect(getAskQuestionCustomPlaceholder(freeText)).toBe('请输入你的回答…')
  })

  it('enforces required questions before submission while allowing either selection or custom text', () => {
    const questions: AskUserQuestionItem[] = [
      {
        id: 'env',
        header: '环境',
        question: '选择部署环境',
        required: true,
        options: [{ label: 'Staging' }, { label: 'Prod' }],
      },
      {
        id: 'checks',
        header: '检查项',
        question: '选择验收检查',
        multiSelect: true,
        required: true,
        options: [{ label: '单测' }, { label: 'E2E' }],
      },
      {
        id: 'notes',
        question: '备注',
      },
    ]

    // Missing both required questions
    const missingBoth = validatePendingQuestionAnswers(questions, [
      { id: 'env', selected: [] },
      { id: 'checks', selected: [] },
      { id: 'notes', selected: [], custom: '仅填了非必填' },
    ])
    expect(missingBoth).toContain('以下必填项尚未作答')
    expect(missingBoth).toContain('第 1 题「环境」')
    expect(missingBoth).toContain('第 2 题「检查项」')

    // Missing second required question
    const missingSecond = validatePendingQuestionAnswers(questions, [
      { id: 'env', selected: ['Staging'] },
      { id: 'checks', selected: [] },
      { id: 'notes', selected: [] },
    ])
    expect(missingSecond).toBe('以下必填项尚未作答：第 2 题「检查项」')

    // Custom text alone satisfies required question
    const customSatisfies = validatePendingQuestionAnswers(questions, [
      { id: 'env', selected: [], custom: 'Canary' },
      { id: 'checks', selected: ['单测'], custom: '压测' },
      { id: 'notes', selected: [] },
    ])
    expect(customSatisfies).toBeUndefined()

    // Non-required batch still requires at least one answer
    const optionalOnly: AskUserQuestionItem[] = [{ id: 'opt', question: '可选说明' }]
    expect(validatePendingQuestionAnswers(optionalOnly, [{ id: 'opt', selected: [] }])).toContain(
      '请至少选择一个选项或输入自定义回答',
    )
  })

  it('defines .fb-ask-kind, .fb-ask-required, .fb-ask-detail, and full-width .fb-ask-custom input rules strictly with --dsw-* tokens', () => {
    const appended: Array<{ id?: string; textContent?: string }> = []
    vi.stubGlobal('document', {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      head: {
        appendChild: (node: { id?: string; textContent?: string }) => {
          appended.push(node)
          return node
        },
      },
    })

    ensureLarkUiStyles()
    const css = appended[0]?.textContent ?? ''
    expect(css).toContain('.fb-ask-kind')
    expect(css).toContain('.fb-ask-required')
    expect(css).toContain('.fb-ask-detail')
    expect(css).toMatch(/\.fb-ask-required\s*\{[^}]*var\(--dsw-alias-state-error-primary\)/)
    expect(css).toMatch(/\.fb-ask-kind\s*\{[^}]*var\(--dsw-alias-label-tertiary\)/)
    expect(css).toMatch(/\.fb-ask-custom\s*\{[^}]*width:\s*100%[^}]*max-width:\s*460px/)
    expect(css).toMatch(
      /\.fb-ask-custom\s+\.fb-ask-custom-input\s*\{[^}]*display:\s*flex[^}]*width:\s*100%[^}]*box-sizing:\s*border-box/,
    )
    expect(css).toMatch(
      /\.fb-ask-custom\s+\.fb-ask-custom-input\s+input\s*\{[^}]*flex:\s*1[^}]*min-width:\s*0/,
    )
  })
})

it('does not turn the expired foreground deadline into a fake late-answer deadline', () => {
  const item = { mode: 'continued', expiresAtMs: 1 } as PendingUserQuestionView
  expect(getQuestionWaitHint(item)).toBe('可稍后回复，提交后继续原任务')
  expect(getQuestionWaitHint({ ...item, queued: true })).toContain('无需重复提交')
  expect(getQuestionWaitHint({ ...item, resumeError: '请重试' })).toBe('请重试')
})
