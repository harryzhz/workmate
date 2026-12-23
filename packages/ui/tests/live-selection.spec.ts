import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { selectionIdentity, useSelection, type SelectionProps } from '../src/live/selection.js'

it('hands a preview to its own revision once, isolating retries, interrupted runs and other sessions', async () => {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const plan = { v: 1 as const, scope: 'ab12ab12ab12ab12', at: '14:24', backlog: 1800000,
    perGroup: 500, inflow: 3000, minutes: 20, groups: 10, cap: null }
  const answer: SelectionProps['answer'] = { plan, history: [
    { source: 'user', at: '14:10', backlog: 540000, inflow: 3000, written: 1500 },
  ] }
  let current: ReturnType<typeof useSelection>
  function Panel(props: SelectionProps) {
    current = useSelection(props)
    return null
  }
  async function mount(attempt: number, revision?: string, session = 'example', step = 1) {
    const identity = selectionIdentity(session, { turn: 2, step, attempt, answer })
    await act(async () => root.render(null))
    await act(async () => root.render(createElement(Panel, { identity, revision, answer })))
    return current[0]
  }
  try {
    const initial = await mount(3)
    const edited = { values: { ...initial.values, minutes: 25 }, cursor: 2, undo: [initial.values],
      pane: 'handover' as const, draft: { audience: '项目负责人' as const, recipient: '下一班', note: '等待核对' } }
    await act(async () => current[1](edited))
    expect(await mount(3)).toEqual(edited)
    expect(await mount(4)).toEqual(initial)
    expect(await mount(5, 'direct-final')).toEqual(initial)
    expect(await mount(3, undefined, 'another')).toEqual(initial)
    expect(await mount(3, undefined, 'example', 2)).toEqual(initial)
    // Withdrawing all evidence in the same attempt leaves the edited forecast and draft intact.
    answer.history = []
    expect(await mount(3, 'final')).toEqual(edited)
    expect(await mount(3, 'revision')).toEqual(initial)
    expect(await mount(3, 'final')).toEqual(edited)
    expect(await mount(3)).toEqual(initial)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
