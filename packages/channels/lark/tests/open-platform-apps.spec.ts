import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkPlatformManager, normalizeVisibleSuggest, slugifyBotId } from '../src/open-platform.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-core-op-test-'))
  tempDirs.push(dir)
  return dir
}

function writeFakeSession(dir: string): void {
  writeFileSync(
    join(dir, 'open-platform-session.json'),
    JSON.stringify({
      cookies: [
        {
          name: 'session',
          value: 'mock-session-cookie',
          domain: 'open.feishu.cn',
          path: '/',
          secure: true,
          httpOnly: true,
          hostOnly: false,
        },
      ],
    }),
    'utf8',
  )
}

function makeConsoleHtml(): string {
  return `<!doctype html><html><script>
    window.csrfToken = "mock-csrf-token";
    window.user = {"id":"u_demo_1","name":"Alex Chen","email":"alex@example.com","tenantId":"t_demo","tenantName":"Acme Corp"};
  </script></html>`
}

describe('LarkPlatformManager Open Platform existing apps listing & credential import', () => {
  it('returns unauthenticated empty list when no open-platform session exists', async () => {
    const dir = makeTempDir()
    const fetcher = vi.fn()
    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)

    const res = await mgr.listOpenPlatformApps()
    expect(res).toEqual({ authenticated: false, apps: [] })
    expect(fetcher).not.toHaveBeenCalled()

    await expect(mgr.fetchOpenPlatformAppCredentials('cli_app_1')).rejects.toThrow(
      /尚未登录飞书开放平台/,
    )
  })

  it('lists, normalizes, deduplicates, and prioritizes Open Platform apps with bot ability first', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    const fetcher = vi.fn(async (url: string | URL) => {
      const target = String(url)
      if (target.endsWith('/app')) {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (target.endsWith('/developers/v1/app/list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              totalCount: 4,
              apps: [
                {
                  appID: 'cli_nobot',
                  name: 'NoBot Portal',
                  desc: 'Web portal only',
                  avatar: 'https://example.com/nobot.png',
                  ability: ['web_page'],
                  appStatus: 2,
                  updateTime: 3000,
                },
                {
                  appID: 'cli_bot_old',
                  name: 'Old Bot',
                  desc: 'Older assistant',
                  avatar: 'https://example.com/old.png',
                  ability: ['bot'],
                  appStatus: 2,
                  version: '1.0.0',
                  updateTime: 1000,
                },
                {
                  appID: 'cli_bot_new',
                  name: 'Fallback Name',
                  primaryLang: 'zh_cn',
                  i18n: {
                    zh_cn: { name: '研发协作助手', description: '团队研发助手简介' },
                  },
                  avatar: 'https://example.com/new.png',
                  ability: ['bot', 'web_page'],
                  appStatus: 2,
                  version: '1.2.0',
                  role: 1,
                  updateTime: 2500,
                },
                {
                  appID: 'cli_bot_draft',
                  name: 'Draft Bot',
                  desc: '',
                  avatar: 'https://example.com/draft.png',
                  ability: ['bot'],
                  appStatus: 0,
                  updateTime: 4000,
                },
                {
                  appID: 'cli_bot_new',
                  name: 'Duplicate Should Be Ignored',
                  ability: ['bot'],
                  appStatus: 2,
                  updateTime: 9999,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)
    const res = await mgr.listOpenPlatformApps()

    expect(res.authenticated).toBe(true)
    expect(res.identity?.userName).toBe('Alex Chen')
    expect(res.apps.map((a) => a.appId)).toEqual([
      'cli_bot_new',
      'cli_bot_old',
      'cli_bot_draft',
      'cli_nobot',
    ])
    expect(res.apps[0]).toMatchObject({
      appId: 'cli_bot_new',
      name: '研发协作助手',
      description: '团队研发助手简介',
      avatarUrl: 'https://example.com/new.png',
      hasBotAbility: true,
      appStatus: 2,
      version: '1.2.0',
    })
  })

  it('fetches app credentials & profile from Open Platform and handles secretRestricted gracefully', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    const fetcher = vi.fn(async (url: string | URL) => {
      const target = String(url)
      if (target.endsWith('/app')) {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (target.endsWith('/developers/v1/app/cli_ready')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              primaryLang: 'zh_cn',
              i18n: { zh_cn: { name: '发布值班机器人', description: '自动响应发布告警' } },
              avatar: 'https://example.com/oncall.png',
              ability: ['bot'],
              secretRestricted: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target.endsWith('/developers/v1/secret/cli_ready')) {
        return new Response(
          JSON.stringify({ code: 0, data: { secret: 'mock_secret_value' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target.endsWith('/developers/v1/app/cli_locked')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { name: 'Locked App', ability: ['bot'], secretRestricted: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target.endsWith('/developers/v1/secret/cli_locked')) {
        return new Response(
          JSON.stringify({ code: 10003, msg: 'permission denied' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)

    const creds = await mgr.fetchOpenPlatformAppCredentials('cli_ready')
    expect(creds).toEqual({
      appId: 'cli_ready',
      appSecret: 'mock_secret_value',
      name: '发布值班机器人',
      description: '自动响应发布告警',
      avatarUrl: 'https://example.com/oncall.png',
      hasBotAbility: true,
    })

    const profile = await mgr.fetchBotAppProfile('cli_ready')
    expect(profile).toEqual({
      name: '发布值班机器人',
      description: '自动响应发布告警',
      avatarUrl: 'https://example.com/oncall.png',
    })

    await expect(mgr.fetchOpenPlatformAppCredentials('cli_locked')).rejects.toThrow(
      /密钥查看限制/,
    )
    expect(slugifyBotId('研发助手', 'cli_ab12cd34')).toBe('bot-ab12cd')
    expect(slugifyBotId('Release Bot', 'cli_ab12cd34')).toBe('release-bot')
  })

  it('normalizes visible/online rich objects into string ID arrays when syncBotBaseInfo creates a new app version', async () => {
    expect(
      normalizeVisibleSuggest({
        Head: { RespFormat: 0 },
        departments: [{ id: 'dept_1', name: 'Engineering' }, 'dept_1', 'dept_2'],
        members: [{ id: 'u_1001', name: 'Alex', avatar: 'https://example.com/a.png' }, { id: 'u_1002' }],
        groups: [{ groupId: 'grp_9', name: 'Core' }],
        isAll: 0,
      }),
    ).toEqual({
      departments: ['dept_1', 'dept_2'],
      members: ['u_1001', 'u_1002'],
      groups: ['grp_9'],
      isAll: 0,
    })
    expect(normalizeVisibleSuggest({ Head: { RespFormat: 0 } })).toBeUndefined()

    const dir = makeTempDir()
    writeFakeSession(dir)

    const postedBodies = new Map<string, Record<string, unknown>>()
    const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      const pathname = new URL(target).pathname
      if (init?.method === 'POST' && typeof init.body === 'string' && init.body) {
        postedBodies.set(pathname, JSON.parse(init.body) as Record<string, unknown>)
      }
      if (pathname === '/app') {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (pathname === '/developers/v1/app/cli_demo_sync') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              primaryLang: 'zh_cn',
              langs: ['zh_cn'],
              name: 'Old Name',
              desc: 'Old desc',
              avatar: 'https://example.com/icon.png',
              i18n: { zh_cn: { name: 'Old Name', description: 'Old desc' } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/visible/online/cli_demo_sync') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Head: { RespFormat: 0 },
              whiteList: {
                departments: [{ id: 'dept_a', name: 'Platform' }],
                members: [
                  {
                    id: '6900000000000000001',
                    name: 'Alex Chen',
                    avatar: 'https://example.com/u1.png',
                    displayName: { value: 'Alex Chen' },
                  },
                ],
                groups: [{ id: 'grp_a', name: 'Beta' }],
                isAll: 0,
              },
              blackList: {
                departments: [],
                members: [{ id: '6900000000000000002', name: 'Blocked User' }],
                groups: [],
                isAll: 0,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/base_info/cli_demo_sync') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/app_version/list/cli_demo_sync') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              versions: [{ versionId: 'ver_1', appVersion: '1.0.9', versionStatus: 2 }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/app_version/create/cli_demo_sync') {
        return new Response(
          JSON.stringify({ code: 0, data: { versionId: 'ver_2' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/publish/commit/cli_demo_sync/ver_2') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)
    const res = await mgr.syncBotBaseInfo('cli_demo_sync', {
      name: 'New Bot Name',
      description: 'Updated description',
    })

    expect(res).toEqual({ synced: true })
    expect(postedBodies.get('/developers/v1/app_version/create/cli_demo_sync')).toMatchObject({
      appVersion: '1.0.10',
      visibleSuggest: {
        departments: ['dept_a'],
        members: ['6900000000000000001'],
        groups: ['grp_a'],
        isAll: 0,
      },
      blackVisibleSuggest: {
        departments: [],
        members: ['6900000000000000002'],
        groups: [],
        isAll: 0,
      },
    })
    expect(postedBodies.has('/developers/v1/publish/commit/cli_demo_sync/ver_2')).toBe(true)
  })

  it('idempotently syncs missing baseline events & publishes a patch version, and skips publish when already complete', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    let currentEvents = [
      'im.message.receive_v1',
      'im.chat.member.bot.added_v1',
      'im.chat.member.bot.deleted_v1',
      'im.message.reaction.created_v1',
      'im.message.reaction.deleted_v1',
    ]
    let currentCallbacks = ['card.action.trigger']
    const postedBodies: Array<{ pathname: string; body: Record<string, unknown> }> = []

    const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname
      const body =
        init?.method === 'POST' && typeof init.body === 'string' && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {}
      if (init?.method === 'POST') {
        postedBodies.push({ pathname, body })
      }
      if (pathname === '/app') {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (pathname === '/developers/v1/event/cli_existing_1') {
        return new Response(
          JSON.stringify({ code: 0, data: { eventMode: 4, events: currentEvents } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/callback/cli_existing_1') {
        return new Response(
          JSON.stringify({ code: 0, data: { callbackMode: 4, callbacks: currentCallbacks } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/event/update/cli_existing_1') {
        const added = Array.isArray(body.appEvents) ? (body.appEvents as string[]) : []
        currentEvents = [...new Set([...currentEvents, ...added])]
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/visible/online/cli_existing_1') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              whiteList: { departments: [], members: [{ id: 'u_demo_1' }], groups: [], isAll: 0 },
              blackList: { departments: [], members: [], groups: [], isAll: 0 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/app_version/list/cli_existing_1') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { versions: [{ appVersion: '1.0.2', versionId: 'ver_old', versionStatus: 2 }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/app_version/create/cli_existing_1') {
        return new Response(
          JSON.stringify({ code: 0, data: { versionId: 'ver_next_3' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/publish/commit/cli_existing_1/ver_next_3') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)

    // 1. Missing im.message.recalled_v1 -> adds only missing event and publishes 1.0.3
    const first = await mgr.syncAppBaselineEvents('cli_existing_1')
    expect(first).toEqual({
      synced: true,
      addedEvents: ['im.message.recalled_v1'],
      addedCallbacks: [],
      callbackReady: true,
      consoleCallbackUrl: 'https://open.feishu.cn/app/cli_existing_1/event?tab=callback',
      version: '1.0.3',
    })
    const eventUpdate = postedBodies.find((p) => p.pathname === '/developers/v1/event/update/cli_existing_1')
    expect(eventUpdate?.body).toMatchObject({
      operation: 'add',
      appEvents: ['im.message.recalled_v1'],
      eventMode: 4,
    })
    expect(postedBodies.some((p) => p.pathname === '/developers/v1/publish/commit/cli_existing_1/ver_next_3')).toBe(
      true,
    )

    // 2. Second run when already subscribed -> idempotently skips update & publish
    postedBodies.length = 0
    const second = await mgr.syncAppBaselineEvents('cli_existing_1')
    expect(second).toEqual({
      synced: true,
      skipped: true,
      addedEvents: [],
      addedCallbacks: [],
      callbackReady: true,
      consoleCallbackUrl: 'https://open.feishu.cn/app/cli_existing_1/event?tab=callback',
    })
    expect(postedBodies.some((p) => p.pathname.includes('/event/update/'))).toBe(false)
    expect(postedBodies.some((p) => p.pathname.includes('/app_version/create/'))).toBe(false)
  })

  it('caches Open Platform identity, clears on logout, and passes creator hints from startAutoCreateBot', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    const fetcher = vi.fn(async (url: string | URL) => {
      const pathname = new URL(String(url)).pathname
      if (pathname === '/app') {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (pathname === '/developers/v1/app/upload/image') {
        return new Response(JSON.stringify({ code: 0, data: { url: 'https://example.com/icon.png' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/manifest/upsert_by_template') {
        return new Response(JSON.stringify({ code: 0, data: { ClientID: 'cli_auto_creator_1' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/app_version/create/cli_auto_creator_1') {
        return new Response(JSON.stringify({ code: 0, data: { versionId: 'ver_init_1' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/secret/cli_auto_creator_1') {
        return new Response(JSON.stringify({ code: 0, data: { secret: 'mock_secret_value' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)
    expect(mgr.getCachedIdentity()).toBeUndefined()

    const captured: Array<Record<string, unknown>> = []
    const job = mgr.startAutoCreateBot(
      { mode: 'open_platform', name: 'Auto Creator Bot' },
      async (created) => {
        captured.push({ ...created })
      },
    )

    await vi.waitFor(() => {
      expect(mgr.getJob(job.jobId)?.status).toBe('succeeded')
    })

    expect(mgr.getCachedIdentity()).toMatchObject({
      userId: 'u_demo_1',
      userName: 'Alex Chen',
      email: 'alex@example.com',
    })
    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({
      larkAppId: 'cli_auto_creator_1',
      larkAppSecret: 'mock_secret_value',
      creatorName: 'Alex Chen',
      creatorEmail: 'alex@example.com',
    })

    mgr.logoutOpenPlatform()
    expect(mgr.getCachedIdentity()).toBeUndefined()
  })

  it('evicts expired and excess terminal jobs while keeping active scan jobs intact', async () => {
    const dir = makeTempDir()
    let nowMs = 1_700_000_000_000
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)

    let holdActiveQr = false
    let releaseActiveQr!: () => void
    const activeQrGate = new Promise<void>((r) => {
      releaseActiveQr = r
    })
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/accounts/qrlogin/init')) {
        if (holdActiveQr) {
          holdActiveQr = false
          await activeQrGate
        }
        return new Response(JSON.stringify({ code: 500, msg: 'simulated init failure' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    try {
      const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)
      const first = mgr.startOpenPlatformQrLogin()
      await vi.waitFor(() => {
        expect(mgr.getJob(first.jobId)?.status).toBe('failed')
      })

      // Advance past 30-minute terminal TTL; starting a new job evicts the expired terminal job
      nowMs += 31 * 60_000
      holdActiveQr = true
      const activeJob = mgr.startOpenPlatformQrLogin()
      expect(mgr.getJob(first.jobId)).toBeUndefined()
      expect(mgr.getJob(activeJob.jobId)?.status).toBe('waiting_scan')

      // Creating >64 terminal jobs evicts oldest terminal entries without evicting the active job
      const terminalIds: string[] = []
      for (let i = 0; i < 70; i += 1) {
        nowMs += 100
        const j = mgr.startOpenPlatformQrLogin()
        terminalIds.push(j.jobId)
        await vi.waitFor(() => {
          expect(mgr.getJob(j.jobId)?.status).toBe('failed')
        })
      }

      expect(mgr.getJob(activeJob.jobId)?.status).toBe('waiting_scan')
      expect(mgr.getJob(terminalIds[0]!)).toBeUndefined()
      expect(mgr.getJob(terminalIds.at(-1)!)).toBeDefined()
      releaseActiveQr()
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('uploads custom PNG avatar, updates base_info while preserving name/desc, and publishes a new version', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    const validPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ])
    const baseInfoPayloads: Array<Record<string, unknown>> = []
    let publishedVersionId = ''

    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/app')) {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (url.endsWith('/developers/v1/app/upload/image')) {
        return new Response(
          JSON.stringify({ code: 0, data: { url: 'https://example.com/new-avatar.png' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/developers/v1/app/cli_avatar_1')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              name: 'Demo Bot',
              desc: 'Original bio',
              avatar: 'https://example.com/old-avatar.png',
              primaryLang: 'zh_cn',
              langs: ['zh_cn'],
              i18n: { zh_cn: { name: 'Demo Bot', description: 'Original bio' } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/developers/v1/visible/online/cli_avatar_1')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { whiteList: { departments: [], members: [], groups: [], isAll: 1 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/developers/v1/base_info/cli_avatar_1')) {
        baseInfoPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/developers/v1/app_version/list/cli_avatar_1')) {
        return new Response(
          JSON.stringify({ code: 0, data: { versions: [{ appVersion: '1.0.2', versionStatus: 1 }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/developers/v1/app_version/create/cli_avatar_1')) {
        return new Response(JSON.stringify({ code: 0, data: { versionId: 'ver_99' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/developers/v1/publish/commit/cli_avatar_1/ver_99')) {
        publishedVersionId = 'ver_99'
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)

    // Invalid binary rejected before hitting network
    const badFormat = await mgr.uploadAndSyncBotAvatar('cli_avatar_1', new Uint8Array([1, 2, 3, 4]))
    expect(badFormat.synced).toBe(false)
    expect(badFormat.message).toMatch(/PNG|JPEG|WebP/)

    const res = await mgr.uploadAndSyncBotAvatar('cli_avatar_1', validPng, 'custom.png')
    expect(res).toEqual({ synced: true, avatarUrl: 'https://example.com/new-avatar.png' })
    expect(baseInfoPayloads).toHaveLength(1)
    expect(baseInfoPayloads[0]).toMatchObject({
      clientId: 'cli_avatar_1',
      name: 'Demo Bot',
      desc: 'Original bio',
      avatar: 'https://example.com/new-avatar.png',
    })
    expect(publishedVersionId).toBe('ver_99')
  })

  it('switches callbackMode to long connection before adding card.action.trigger, preserves custom webhooks when requested, and surfaces callback errors', async () => {
    const dir = makeTempDir()
    writeFakeSession(dir)

    const callOrder: string[] = []
    let failSwitch = false
    let currentCallbackMode = 1
    let currentVerificationUrl = ''
    let currentCallbacks: string[] = []

    const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname
      if (init?.method === 'POST') callOrder.push(pathname)
      if (pathname === '/app') {
        return new Response(makeConsoleHtml(), { status: 200 })
      }
      if (pathname === '/developers/v1/callback/cli_cb_fix') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              callbackMode: currentCallbackMode,
              verificationUrl: currentVerificationUrl,
              callbacks: currentCallbacks,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/callback/switch/cli_cb_fix') {
        if (failSwitch) {
          return new Response(JSON.stringify({ code: 10040, msg: '未检测到应用长连接' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        currentCallbackMode = 4
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/callback/update/cli_cb_fix') {
        currentCallbacks = ['card.action.trigger']
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/visible/online/cli_cb_fix') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { whiteList: { departments: [], members: [{ id: 'u_demo_1' }], groups: [], isAll: 0 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/app_version/list/cli_cb_fix') {
        return new Response(
          JSON.stringify({ code: 0, data: { versions: [{ appVersion: '1.0.0', versionStatus: 2 }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/developers/v1/app_version/create/cli_cb_fix') {
        return new Response(JSON.stringify({ code: 0, data: { versionId: 'ver_cb_1' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (pathname === '/developers/v1/publish/commit/cli_cb_fix/ver_cb_1') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const mgr = new LarkPlatformManager(dir, fetcher as unknown as typeof fetch)

    // 1. Safe auto-sync refuses to overwrite an existing custom Webhook URL
    currentVerificationUrl = 'https://custom-webhook.example.com/lark'
    const skippedWebhook = await mgr.syncAppBaselineEvents('cli_cb_fix', {
      callbacksOnly: true,
      skipCustomWebhookOverwrite: true,
    })
    expect(skippedWebhook.synced).toBe(false)
    expect(skippedWebhook.callbackReady).toBe(false)
    expect(skippedWebhook.callbackError).toContain('Webhook')
    expect(callOrder).not.toContain('/developers/v1/callback/switch/cli_cb_fix')

    // 2. When switch fails (e.g. WS not live yet), surfaces error clearly without creating empty version
    currentVerificationUrl = ''
    failSwitch = true
    callOrder.length = 0
    const failed = await mgr.syncAppBaselineEvents('cli_cb_fix', { callbacksOnly: true })
    expect(failed.synced).toBe(false)
    expect(failed.callbackReady).toBe(false)
    expect(failed.callbackError).toContain('未检测到应用长连接')
    expect(failed.consoleCallbackUrl).toBe('https://open.feishu.cn/app/cli_cb_fix/event?tab=callback')
    expect(callOrder).not.toContain('/developers/v1/app_version/create/cli_cb_fix')

    // 3. Normal callbacksOnly sync calls switch BEFORE update and publishes patch version
    failSwitch = false
    callOrder.length = 0
    const fixed = await mgr.syncAppBaselineEvents('cli_cb_fix', { callbacksOnly: true })
    expect(fixed).toEqual({
      synced: true,
      addedEvents: [],
      addedCallbacks: ['card.action.trigger'],
      callbackReady: true,
      callbackModeSwitched: true,
      consoleCallbackUrl: 'https://open.feishu.cn/app/cli_cb_fix/event?tab=callback',
      version: '1.0.1',
    })
    const switchIdx = callOrder.indexOf('/developers/v1/callback/switch/cli_cb_fix')
    const updateIdx = callOrder.indexOf('/developers/v1/callback/update/cli_cb_fix')
    expect(switchIdx).toBeGreaterThanOrEqual(0)
    expect(updateIdx).toBeGreaterThan(switchIdx)

    // 4. Read-only inspectAppCallbackConfig reflects ready state after sync
    const inspected = await mgr.inspectAppCallbackConfig('cli_cb_fix')
    expect(inspected?.status).toBe('ready')
    expect(inspected?.callbackType).toBe('websocket')
    expect(inspected?.subscribedCallbacks).toEqual(['card.action.trigger'])
  })
})
