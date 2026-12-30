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
      const generate = vi.spyOn(registry.resolve('codex')!, 'generateApps').mockResolvedValue('ok')
      const input = { agentPreset: 'codex', prompt: 'public brief', onDelta: vi.fn(), signal: new AbortController().signal }
      await registry.generateApps({ ...input, runtimeProfileId: 'demo', provider: 'codex--demo-cli' })
      await registry.generateApps({ ...input, agentPreset: 'codex:demo' })
      expect(generate.mock.calls.map(call => call[1]?.id)).toEqual(['demo', 'demo'])
      await expect(registry.generateApps({ ...input, agentPreset: 'codex:demo', runtimeProfileId: 'other' })).rejects.toThrow()
      await expect(registry.generateApps({ ...input, runtimeProfileId: 'missing' })).rejects.toThrow()
      await expect(registry.generateApps({ ...input, agentPreset: 'agy' })).rejects.toThrow()
      await expect(registry.generateApps({ ...input, runtimeProfileId: 'demo', provider: 'codex--other-cli' })).rejects.toThrow()
      await expect(registry.generateApps({ ...input, provider: 'codex--demo-cli' })).rejects.toThrow()
      expect(generate).toHaveBeenCalledTimes(2)
    } finally {
      await registry.dispose()
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})
