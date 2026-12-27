import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ComponentType } from 'react'
import { expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { installLiveAnswers } from '../src/host-compat/live-answer.js'

vi.mock('../src/live/LivePanel.js', () => ({ LivePanel: () => null }))

it('mounts each completed program inline automatically, keeps previous results and respects session access', async () => {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 900 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true, value: () => ({ top: 0, bottom: 90 }),
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const access = vi.spyOn(bridgeApi, 'liveScope').mockResolvedValue({ scope: 'allowed' })
  const api = vi.spyOn(bridgeApi, 'liveAnswer').mockImplementation(async (_session, seq) =>
    ({ snapshot: { tree: '演示 ' + seq, summary: '' }, expires: Date.now() + 60_000 }))
  let Tail!: ComponentType<any>
  let face: object
  installLiveAnswers({ slots: {
    inject: (_, start) => start(),
    register(slot, component) {
      if (slot.name === 'conversation.chat.turnTail') {
        Tail = component
        face = (slot.inject as (id: string) => object)('session')
      }
    },
  } }, false)
  function answer(seq: number, allowed = true) {
    const source = seq === 1 ? ['```workmate-live-jsx', 'function view(){return <button/>}'] :
      ['```workmate-page', '<button>仅存在本地源码中</button>']
    const text = ['正文'.repeat(20000), ...source, '```'].join('\n')
    const node = { kind: 'assistant', turn: seq, step: 1, seq, messageId: 'a' + seq, blocks: [{ kind: 'text', text }] }
    const closing = { turn: seq, step: 1, status: 'settled', finalNode: node }
    const turn = { turn: seq, status: 'closed', end: { data: { reason: { kind: 'completed' } } },
      data: new Map([['turn-tail', { closing }]]) }
    return createElement(Tail, { ...face, key: seq, turn, seq, useAccess: (key: string) => allowed && key === 'session/prompt' })
  }
  try {
    await act(async () => root.render([answer(1)]))
    expect(document.body.textContent).toContain('演示 1')
    await act(async () => root.render([answer(1), answer(2), answer(3, false)]))
    expect(document.querySelectorAll('.wm-program-view')).toHaveLength(2)
    expect(document.body.textContent).toContain('演示 2')
    expect(document.body.textContent).not.toContain('仅存在本地源码中')
    expect(JSON.stringify(api.mock.calls)).not.toContain('仅存在本地源码中')
    expect(api.mock.calls.map(call => call[1])).toEqual([1, 2])
    access.mockResolvedValue({ scope: null })
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelectorAll('.wm-program-view')).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
