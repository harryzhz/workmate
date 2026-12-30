import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { RuntimeCatalog } from '../src/runtime-catalog.js'

function fixture(chunks: unknown[] = [], external?: { supportsApps?: boolean; generateApps?: (options: unknown) => Promise<string> }) {
  const defaults = { provider: 'test-native', model: 'small' }
  const stream = vi.fn(async function* () { yield* chunks })
  const providers = { get: (id: string) => id === 'test-worker' ? { id, supportsApps: external?.supportsApps } : undefined, list: () => [], ...external }
  const catalog = new RuntimeCatalog({
    get: (id: string) => id === 'externalRuntimes' ? providers
      : id === 'agentDefaultModel' ? { currentSelection: () => defaults } : undefined,
    llm: { stream },
  } as unknown as Context)
  const controller = new AbortController()
  const input = {
    agentPreset: 'standard', prompt: 'public brief', signal: controller.signal, onDelta: vi.fn(),
  }
  return { input, stream, controller, catalog }
}

const finish = { type: 'finish', reason: { kind: 'stop' } }

describe('Apps model selection', () => {
  it('only invokes the bound external worker with the selected profile and model', async () => {
    const generateApps = vi.fn(async () => '<button>OK</button>')
    const { input, catalog, stream } = fixture([], { generateApps })
    const request = { ...input, agentPreset: 'test-worker', runtimeProfileId: 'test-team', model: 'large' }
    await expect(catalog.generateApps(request)).resolves.toBe('<button>OK</button>')
    expect(generateApps).toHaveBeenCalledWith(request)
    expect(stream).not.toHaveBeenCalled()
  })

  it('distinguishes unsupported workers from transient provider failures without changing identity', async () => {
    const generateApps = vi.fn(async () => { throw Error('private provider error') })
    for (const external of [{}, { supportsApps: false, generateApps }]) {
      const { input, catalog, stream } = fixture([], external)
      await expect(catalog.generateApps({ ...input, agentPreset: 'test-worker' })).rejects.toMatchObject({
        name: 'AppsUnsupportedError', code: 'apps_unsupported',
      })
      expect(stream).not.toHaveBeenCalled()
    }
    expect(generateApps).not.toHaveBeenCalled()
    const { input, catalog, stream } = fixture([], { generateApps })
    await expect(catalog.generateApps({ ...input, agentPreset: 'test-worker' })).rejects.toThrow(/^Apps generation failed$/)
    expect(stream).not.toHaveBeenCalled()
  })

  it('preserves only the unsupported code across runtime boundaries', async () => {
    const { input, catalog, stream } = fixture([], {
      generateApps: async () => { throw Object.assign(Error('private diagnostics'), { code: 'apps_unsupported' }) },
    })
    await expect(catalog.generateApps({ ...input, agentPreset: 'test-worker' })).rejects.toMatchObject({
      message: 'Apps generation unavailable', code: 'apps_unsupported',
    })
    expect(stream).not.toHaveBeenCalled()
  })

  it.each(['NO_ADAPTER', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL'])('classifies %s without exposing native details', async code => {
    const { input, catalog } = fixture([{ type: 'finish', reason: { kind: 'error', failure: { code, message: 'private' } } }])
    await expect(catalog.generateApps(input)).rejects.toMatchObject({ code: 'apps_unsupported', message: 'Apps generation unavailable' })
  })

  it.each([
    { agentPreset: 'missing' }, { runtimeProfileId: 'orphan' }, { provider: 'external-cli', model: 'm' },
    { model: 'not-default' }, { provider: 'not-default' },
  ])('does not send ambiguous or stale requests to a different provider %#', async overrides => {
    const { input, catalog, stream } = fixture()
    await expect(catalog.generateApps({ ...input, ...overrides })).rejects.toMatchObject({ code: 'apps_unsupported' })
    expect(stream).not.toHaveBeenCalled()
  })

  it('uses a single stateless native request without tools, recordings or reasoning deltas', async () => {
    const { input, catalog, stream } = fixture([
      { type: 'reasoning-delta', text: 'private' },
      { type: 'text-delta', index: 1, text: '<main>' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '<main>' } },
      { type: 'block-end', index: 2, block: { type: 'text', text: 'OK</main>' } }, finish,
    ])
    await expect(catalog.generateApps(input)).resolves.toBe('<main>OK</main>')
    expect(input.onDelta.mock.calls).toEqual([['<main>'], ['OK</main>']])
    expect(stream).toHaveBeenCalledWith({
      provider: 'test-native', model: 'small', tools: [], signal: input.signal, maxTokens: expect.any(Number),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'public brief' }] }],
    })
  })

  it.each([
    { type: 'text-delta', index: 1, text: 'x'.repeat(49153) },
    { type: 'tool-call-delta', argumentsDelta: 'hidden' },
    { type: 'block-end', block: { type: 'tool-call', arguments: 'hidden' } },
    { type: 'finish', reason: { kind: 'aborted' } },
    { type: 'finish', reason: { kind: 'error', failure: { message: 'hidden' } } },
  ])('discards invalid native results %#', async chunk => {
    const { input, catalog } = fixture([chunk, finish])
    await expect(catalog.generateApps(input)).rejects.toThrow(/^Apps generation failed$/)
    expect(input.onDelta).not.toHaveBeenCalled()
  })

  it('does not publish a partial result or launch after cancellation', async () => {
    const { input, catalog, controller, stream } = fixture([{ type: 'text-delta', text: 'partial' }])
    await expect(catalog.generateApps(input)).rejects.toThrow('Apps generation failed')
    controller.abort()
    await expect(catalog.generateApps(input)).rejects.toThrow('Apps generation cancelled')
    expect(stream).toHaveBeenCalledOnce()
  })
})
