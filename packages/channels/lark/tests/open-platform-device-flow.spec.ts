import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const registerAppMock = vi.fn()

vi.mock('@larksuiteoapi/node-sdk', () => ({
  registerApp: (...args: unknown[]) => registerAppMock(...args),
}))

import { LarkPlatformManager } from '../src/open-platform.js'

const tempDirs: string[] = []

afterEach(() => {
  registerAppMock.mockReset()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LarkPlatformManager device_flow SDK registration addons', () => {
  it('passes appPreset and baseline events/scopes/callbacks including card.action.trigger to registerApp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-device-flow-'))
    tempDirs.push(dir)

    registerAppMock.mockImplementationOnce(async (opts: { onQRCodeReady?: (info: { url: string }) => void }) => {
      opts.onQRCodeReady?.({ url: 'https://accounts.feishu.cn/mock-register' })
      return {
        client_id: 'cli_device_addons_1',
        client_secret: 'mock-test-value',
        user_info: { open_id: 'ou_creator_1', tenant_brand: 'feishu' },
      }
    })

    const mgr = new LarkPlatformManager(dir)
    const onCreated = vi.fn(async () => {})
    const job = mgr.startAutoCreateBot(
      {
        mode: 'device_flow',
        name: 'QuickBot',
        description: '快速创建的协作伙伴',
      },
      onCreated,
    )

    await vi.waitFor(() => {
      expect(mgr.getJob(job.jobId)?.status).toBe('succeeded')
    })

    expect(registerAppMock).toHaveBeenCalledTimes(1)
    const arg = registerAppMock.mock.calls[0]?.[0] as {
      source?: string
      appPreset?: { name?: string; desc?: string }
      addons?: {
        scopes?: { tenant?: string[]; user?: string[] }
        events?: { items?: { tenant?: string[] } }
        callbacks?: { items?: string[] }
      }
    }
    expect(arg.source).toBe('workmate')
    expect(arg.appPreset).toEqual({ name: 'QuickBot', desc: '快速创建的协作伙伴' })
    expect(arg.addons?.callbacks?.items).toContain('card.action.trigger')
    expect(arg.addons?.events?.items?.tenant).toContain('im.message.receive_v1')
    expect(arg.addons?.scopes?.tenant).toContain('application:application:self_manage')
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        larkAppId: 'cli_device_addons_1',
        creatorOpenId: 'ou_creator_1',
      }),
    )
  })
})
