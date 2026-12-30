import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createExternalRuntimeRegistry } from '../src/runtime/registry.js'

describe('Apps runtime binding', () => {
  it('resolves exposed and explicit profiles identically and refuses mismatches before launch', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wm-apps-test-'))
    const registry = createExternalRuntimeRegistry([
      { id: 'codex', profiles: [{ id: 'demo', name: 'Demo', exposeAsPreset: true }, { id: 'other' }] },
    ], { dataDir, enableDiscovery: false })
    try {
      const base = { prompt: 'public brief', onDelta: vi.fn(), signal: new AbortController().signal }
      await expect(registry.generateApps({ ...base, agentPreset: 'trae' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.resolve('codex')!.generateApps!(base, {
        runtimeId: 'codex', id: 'custom', name: 'Custom', source: 'config', args: ['--custom'],
      })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.resolve('codex')!.generateApps!(base, {
        runtimeId: 'codex', id: 'custom', name: 'Custom', source: 'config', env: { CUSTOM_GATEWAY: 'test' },
      })).rejects.toMatchObject({ code: 'apps_unsupported' })
      const generate = vi.spyOn(registry.resolve('codex')!, 'generateApps').mockResolvedValue('ok')
      const input = { ...base, agentPreset: 'codex' }
      await registry.generateApps({ ...input, runtimeProfileId: 'demo', provider: 'codex--demo-cli' })
      await registry.generateApps({ ...input, agentPreset: 'codex:demo' })
      expect(generate.mock.calls.map(call => call[1]?.id)).toEqual(['demo', 'demo'])
      await expect(registry.generateApps({ ...input, agentPreset: 'codex:demo', runtimeProfileId: 'other' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.generateApps({ ...input, runtimeProfileId: 'missing' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.generateApps({ ...input, agentPreset: 'agy' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.generateApps({ ...input, runtimeProfileId: 'demo', provider: 'codex--other-cli' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      await expect(registry.generateApps({ ...input, provider: 'codex--demo-cli' })).rejects.toMatchObject({ code: 'apps_unsupported' })
      expect(generate).toHaveBeenCalledTimes(2)
    } finally {
      await registry.dispose()
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})
