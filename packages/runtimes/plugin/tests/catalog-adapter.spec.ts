import { describe, expect, it, vi } from 'vitest'
import {
  ExternalCatalogLlmAdapter,
  formatCatalogModelName,
  normalizeCatalogModels,
} from '../src/catalog-adapter.js'

describe('ExternalCatalogLlmAdapter', () => {
  it('deduplicates, caches within TTL, and singleflights concurrent model probes', async () => {
    const fetchModels = vi.fn().mockResolvedValue([
      {
        id: 'gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        contextWindow: 400_000,
        reasoningEfforts: ['low', 'xhigh'],
        defaultEffort: 'xhigh',
      },
      { id: 'gpt-6.1-sol', name: 'Duplicate should be dropped' },
    ])

    const adapter = new ExternalCatalogLlmAdapter({
      displayName: 'Codex CLI',
      ttlMs: 60_000,
      fallbackModels: [{ id: 'fallback', name: 'Fallback' }],
      fetchModels,
    })

    const [listA, listB] = await Promise.all([
      adapter.listModels('codex-cli'),
      adapter.listModels('codex-cli'),
    ])
    expect(fetchModels).toHaveBeenCalledTimes(1)
    expect(listA).toHaveLength(1)
    expect(listB).toEqual(listA)

    const resolved = await adapter.resolveModel('codex-cli', 'gpt-6.1-sol')
    expect(resolved.context?.contextWindow).toBe(400_000)
    expect(resolved.reasoning?.defaultEffort).toBe('xhigh')
    expect(resolved.reasoning?.efforts.map((e) => e.id)).toEqual(['low', 'xhigh'])
  })

  it('falls back cleanly and warns when live CLI probe fails', async () => {
    const onWarn = vi.fn()
    const adapter = new ExternalCatalogLlmAdapter({
      displayName: 'Antigravity CLI',
      ttlMs: 60_000,
      fallbackModels: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' }],
      fetchModels: vi.fn().mockRejectedValue(new Error('binary not found')),
      onWarn,
    })

    const list = await adapter.listModels('agy-cli')
    expect(list).toEqual([
      {
        provider: 'agy-cli',
        id: 'gemini-4-neon-xhigh',
        name: 'Gemini 4 Neon (XHigh)',
        inputModalities: ['text', 'image'],
      },
    ])
    expect(onWarn).toHaveBeenCalledTimes(1)
  })

  it('formats known lowercase model slugs into display names while preserving formatted/custom labels and supports cache invalidation', async () => {
    expect(formatCatalogModelName('gpt-6.1-sol')).toBe('GPT-6.1-Sol')
    expect(formatCatalogModelName('gpt-6-astra', 'gpt-6-astra')).toBe('GPT-6-Astra')
    expect(formatCatalogModelName('gemini-4-neon', 'gemini-4-neon')).toBe('Gemini 4 Neon')
    expect(formatCatalogModelName('claude-opus-5-5', 'claude-opus-5-5')).toBe('Claude Opus 5.5')
    expect(formatCatalogModelName('deepseek-v4.1-flash', 'deepseek-v4.1-flash')).toBe(
      'DeepSeek-V4.1-Flash',
    )
    expect(formatCatalogModelName('glm-5.3', 'glm-5.3')).toBe('GLM-5.3')
    expect(formatCatalogModelName('kimi-k3', 'kimi-k3')).toBe('Kimi-K3')
    expect(formatCatalogModelName('doubao-seed-2.1-pro', 'doubao-seed-2.1-pro')).toBe(
      'Doubao-Seed-2.1-Pro',
    )
    expect(formatCatalogModelName('opus', 'glm-5.3 (opus)')).toBe('GLM-5.3 (opus)')
    // Already human-formatted names and arbitrary custom IDs remain untouched
    expect(formatCatalogModelName('default', 'Default (recommended)')).toBe('Default (recommended)')
    expect(formatCatalogModelName('gpt-6.1-sol', 'GPT 6.1 Sol')).toBe('GPT 6.1 Sol')
    expect(formatCatalogModelName('custom-ep-1', 'custom-ep-1')).toBe('custom-ep-1')

    expect(
      normalizeCatalogModels([
        { id: 'gemini-4-neon', name: 'gemini-4-neon' },
        { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol' },
      ]),
    ).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol' },
    ])

    let round = 0
    const fetchModels = vi.fn().mockImplementation(async () => {
      round += 1
      return [{ id: 'gemini-4-neon', name: round === 1 ? 'gemini-4-neon' : 'Gemini 4 Neon (Live)' }]
    })
    const adapter = new ExternalCatalogLlmAdapter({
      displayName: 'ClaudeCode',
      ttlMs: 60_000,
      fallbackModels: [],
      fetchModels,
    })
    expect((await adapter.listModels('claude-code--proxy-cli'))[0]?.name).toBe('Gemini 4 Neon')
    adapter.invalidate()
    expect((await adapter.listModels('claude-code--proxy-cli'))[0]?.name).toBe(
      'Gemini 4 Neon (Live)',
    )
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })
})
