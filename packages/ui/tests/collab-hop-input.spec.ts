import { createWindow } from '@mixmark-io/domino'
import { act, createElement, useState, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NumberField } from '../src/components/fields.js'
import { TeamHopLimitRow } from '../src/components/TeamHopLimitRow.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineRegular: () => null,
  Menu: ({ anchor, open, items, onSelect }: {
    anchor: ReactNode
    open: boolean
    items: { id: string; label: ReactNode }[]
    onSelect: (id: string) => void
  }) => createElement('div', null, anchor, open && items.map(({ id, label }) =>
    createElement('button', { key: id, onClick: () => onSelect(id) }, label),
  )),
}))

describe('collaboration hop inputs', () => {
  let root: Root
  beforeEach(async () => {
    const win = createWindow('<main></main>')
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.querySelector('main')!)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  })

  const input = () => document.querySelector<HTMLInputElement>('input[type="number"]')!
  async function edit(value: string) {
    await act(async () => {
      const field = input()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  async function finish(type: 'focusout' | 'keydown') {
    await act(async () => {
      input().dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), { key: 'Enter' }))
    })
  }
  async function click(label: string) {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label)
    await act(async () => button!.click())
  }

  function TeamForm({ teamDefault }: { teamDefault?: number }) {
    const [value, onChange] = useState(teamDefault === undefined ? 30 : 0)
    return createElement(TeamHopLimitRow, { value, teamDefault, onChange })
  }

  it('lets a team replace the default directly and commits only integer hops up to 200', async () => {
    await act(async () => root.render(createElement(TeamForm)))
    expect(document.querySelectorAll('button')).toHaveLength(0)
    expect(input().value).toBe('30')
    await edit('')
    expect(input().value).toBe('')
    for (const digits of ['1', '15', '150']) {
      await edit(digits)
      expect(input().value).toBe(digits)
    }
    await edit('201')
    expect(input().value).toBe('200')
    await edit('99.9')
    expect(input().value).toBe('99')
    await edit('0')
    expect(input().value).toBe('0')
    await finish('keydown')
    expect(input().value).toBe('1')
    await edit('')
    await finish('focusout')
    expect(input().value).toBe('1')
  })

  it('starts an override at the team limit and discards it when inheritance resumes', async () => {
    await act(async () => root.render(createElement(TeamForm, { teamDefault: 73 })))
    const inherit = '跟随小队默认（73 轮）'
    expect(document.querySelectorAll('input')).toHaveLength(0)
    await click(inherit)
    await click('自定义上限')
    expect(input().value).toBe('73')
    await edit('200')
    expect(input().value).toBe('200')
    await click('自定义上限')
    await click(inherit)
    expect(document.querySelectorAll('input')).toHaveLength(0)
    await click(inherit)
    await click('自定义上限')
    expect(input().value).toBe('73')
  })

  it('keeps partial prefixes local, clamps on blur and follows external resets', async () => {
    const onChange = vi.fn()
    const render = (value: number) => act(async () => root.render(createElement(NumberField, {
      value, onChange, min: 3, max: 20, suffix: '秒',
    })))
    await render(8)
    await edit('1')
    expect(input().value).toBe('1')
    expect(onChange).not.toHaveBeenCalled()
    await edit('12')
    expect(onChange).toHaveBeenLastCalledWith(12)
    await render(12)
    await edit('2')
    await finish('focusout')
    expect(onChange).toHaveBeenLastCalledWith(3)
    await edit('')
    await render(15)
    expect(input().value).toBe('15')
    expect(onChange).toHaveBeenCalledTimes(2)
  })
})
