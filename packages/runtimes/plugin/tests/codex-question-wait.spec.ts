import type { Context } from '@deepseek-ai/cordis'
import { CodexRuntimeClient } from '@workmate/runtime-codex'
import { expect, it, vi } from 'vitest'
import type { ExternalAgent } from '../src/external-agent.js'
import { createCodexRuntime } from '../src/runtime/codex-runtime.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'

it('stops Codex on pending input without guessing answers and can run a subsequent turn on the same driver', async () => {
  const ask = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('pending'), { code: 'ASK_PENDING' }))
    .mockResolvedValueOnce({ answers: [{ id: 'q', selected: ['青'], custom: '松果' }] })
  const ctx = { get: () => ({ ask }) } as unknown as Context
  const agent = { id: 'demo', session: { id: 'demo', header: { cwd: '/tmp' } } } as unknown as ExternalAgent
  const runtime = createCodexRuntime(resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!)
  const driver = runtime.createDriver({ ctx, agent })
  const responses: unknown[] = []
  const run = vi.spyOn(CodexRuntimeClient.prototype, 'runTurn').mockImplementation(
    async (_input, handlers, signal) => {
      const answer = await handlers!.onUserInput!({
        questions: [{ id: 'q', question: '颜色', options: [{ label: '青' }] }], rawParams: {},
      }, signal!)
      if (signal?.aborted) return { text: '', status: 'interrupted' }
      responses.push(answer)
      return { text: 'ok', status: 'completed' }
    },
  )
  const parent = new AbortController()
  const onEvent = vi.fn()
  try {
    const request = { messages: [] } as never
    expect((await driver.runTurn(request, onEvent, parent.signal)).status).toBe('completed')
    expect(parent.signal.aborted).toBe(false)
    expect(responses).toEqual([])
    expect(onEvent).toHaveBeenCalledWith({ type: 'text-delta', text: expect.stringContaining('原提问卡片') })
    await driver.runTurn(request, onEvent, parent.signal)
    expect(responses).toEqual([{ answers: { q: { answers: ['青', '松果'] } } }])
  } finally {
    run.mockRestore()
    await driver.close()
  }
})
