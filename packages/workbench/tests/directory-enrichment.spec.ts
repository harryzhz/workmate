import { describe, expect, it, vi } from 'vitest'
import type { LarkPlatformManager } from '@workmate/channel-lark'
import { LarkDirectoryEnricher } from '../src/directory-enrichment.js'

describe('LarkDirectoryEnricher bounded caches', () => {
  it('bounds appAvatarCache by evicting oldest entries beyond capacity', async () => {
    const fetchBotAppProfile = vi.fn(async (appId: string) => ({
      avatarUrl: `https://example.invalid/avatar/${appId}.png`,
    }))
    const platform = {
      fetchBotAppProfile,
      getAnyValidUserAccessToken: vi.fn(async () => undefined),
    } as unknown as LarkPlatformManager

    const enricher = new LarkDirectoryEnricher(platform, () => [])

    // Fill cache beyond the 256-entry bound.
    for (let i = 0; i < 260; i += 1) {
      const url = await enricher.resolveAppAvatar(`app_demo_${i}`)
      expect(url).toBe(`https://example.invalid/avatar/app_demo_${i}.png`)
    }
    expect(fetchBotAppProfile).toHaveBeenCalledTimes(260)

    // Latest entry is still cached (no new fetch).
    await enricher.resolveAppAvatar('app_demo_259')
    expect(fetchBotAppProfile).toHaveBeenCalledTimes(260)

    // Oldest entry (`app_demo_0`) was evicted and triggers a fresh fetch.
    await enricher.resolveAppAvatar('app_demo_0')
    expect(fetchBotAppProfile).toHaveBeenCalledTimes(261)
  })
})
