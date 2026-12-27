import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isGroupEnabled, type LarkQrJobView } from '@workmate/channel-lark'
import type { BotConnectionPool } from '../src/bot-connection-pool.js'
import type { PeerCollabService } from '../src/peer/collab-service.js'
import { CollabTeamBuilderService } from '../src/peer/team-builder.js'
import { CollabTeamService } from '../src/peer/team-service.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wm-team-builder-'))
  tempDirs.push(dir)
  return dir
}

describe('CollabTeamBuilderService', () => {
  it.each([
    { maxHops: undefined, expectedHops: 30 },
    { maxHops: 200, expectedHops: 200 },
  ])('creates and binds a mixed team with $expectedHops hops without changing existing roles', async ({ maxHops, expectedHops }) => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'existing-verifier',
      name: 'Existing Verifier',
      larkAppId: 'app_existing_ver',
      larkAppSecret: 'sec_ver',
      defaultWorkingDir: workDir,
      role: {
        enabled: true,
        name: '通用助手',
        systemPrompt: '保持客观简洁',
      },
    })

    const qrJobs = new Map<string, LarkQrJobView>()
    let createdSeq = 0
    const startAutoCreateBot = vi.fn(async (rawBody: Record<string, unknown>) => {
      createdSeq += 1
      const botId = `auto-bot-${createdSeq}`
      const larkAppId = `app_auto_${createdSeq}`
      const role = rawBody.role as { enabled?: boolean; name?: string; systemPrompt?: string } | undefined
      store.upsertBot({
        id: botId,
        name: String(rawBody.name ?? botId),
        description: String(rawBody.description ?? ''),
        larkAppId,
        larkAppSecret: `sec_${createdSeq}`,
        defaultWorkingDir: String(rawBody.defaultWorkingDir ?? workDir),
        ...(role
          ? {
              role: {
                enabled: role.enabled !== false,
                name: role.name ?? '',
                systemPrompt: role.systemPrompt ?? '',
              },
            }
          : {}),
      })
      const job: LarkQrJobView = {
        jobId: `qr-job-${createdSeq}`,
        status: 'succeeded',
        stepMessage: '已创建完成',
        createdBotId: botId,
        larkAppId,
      }
      qrJobs.set(job.jobId, job)
      return job
    })

    const platform = {
      inspectOpenPlatformSession: vi.fn(async () => ({ authenticated: true })),
      getJob: (id: string) => qrJobs.get(id),
    }

    const listGroupMembers = vi.fn(async (viewerBotId: string) => {
      if (viewerBotId === 'auto-bot-1') {
        return [
          { openId: 'ou_in_leader_app_builder', name: 'Core · Builder', memberType: 'bot', larkAppId: 'app_auto_2' },
          { openId: 'ou_in_leader_app_verifier', name: 'Core · Verifier', memberType: 'bot', larkAppId: 'app_existing_ver' },
        ]
      }
      return []
    })
    const connections = {
      startAutoCreateBot,
      listGroupMembers,
      listBotStatuses: () => [
        { botId: 'auto-bot-1', botOpenId: 'user_open_leader', connected: true },
        { botId: 'auto-bot-2', botOpenId: 'user_open_builder_other_app', connected: true },
        { botId: 'existing-verifier', botOpenId: 'user_open_verifier_other_app', connected: true },
      ],
    } as unknown as BotConnectionPool
    store.attachBotOpenIdProvider((botId) =>
      botId === 'auto-bot-1'
        ? 'user_open_leader'
        : botId === 'auto-bot-2'
          ? 'user_open_builder_other_app'
          : 'user_open_verifier_other_app',
    )

    const collabTeamService = new CollabTeamService({
      store,
      connections,
      syncGroupWorkspace: vi.fn(async () => {}),
    })
    const syncLocalPeerGroupConfigs = vi.fn(async () => ['auto-bot-2', 'existing-verifier'])
    const peerCollab = {
      syncLocalPeerGroupConfigs,
    } as unknown as PeerCollabService

    const builder = new CollabTeamBuilderService({
      store,
      platform,
      connections,
      peerCollab,
      teamService: collabTeamService,
      syncGroupWorkspace: vi.fn(async () => {}),
      pollIntervalMs: 5,
    })

    await expect(builder.startCreateTeam({
      teamName: 'Invalid',
      maxHops: 201,
      members: ['first', 'second'].map((name) => ({
        roleKey: name, mode: 'auto_create', name, roleSummary: name,
      })),
    })).rejects.toThrow(/200/)
    expect(platform.inspectOpenPlatformSession).not.toHaveBeenCalled()
    expect(startAutoCreateBot).not.toHaveBeenCalled()

    const initial = await builder.startCreateTeam({
      templateId: 'dev-trio',
      teamName: 'Core',
      maxHops,
      defaultWorkingDir: workDir,
      agentPreset: 'codex',
      bindChatId: 'chat_team_demo',
      members: [
        { roleKey: 'leader', mode: 'auto_create', name: 'Core · Leader', roleSummary: '主持架构与调度', isCoordinator: true },
        { roleKey: 'builder', mode: 'auto_create', name: 'Core · Builder', roleSummary: '编码实现与单测' },
        { roleKey: 'verifier', mode: 'existing', existingBotId: 'existing-verifier', name: 'Core · Verifier', roleSummary: '独立验收把关' },
      ],
    })

    let latest = builder.getJob(initial.jobId)
    for (let i = 0; i < 40 && latest?.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
      latest = builder.getJob(initial.jobId)
    }

    expect(latest?.status).toBe('succeeded')
    expect(latest?.collabConfigured).toBe(true)
    expect(latest?.teamId).toBeTruthy()
    expect(latest?.syncedBotIds).toEqual(['auto-bot-1', 'auto-bot-2', 'existing-verifier'])
    expect(startAutoCreateBot).toHaveBeenCalledTimes(2)

    // Existing reused bot's global persona MUST remain untouched (applyRoleToExisting defaults to false).
    expect(store.getBot('existing-verifier')?.role).toEqual({
      enabled: true,
      name: '通用助手',
      systemPrompt: '保持客观简洁',
    })

    // Persistent team & group binding exist without fan-out writing raw group.collab.
    const team = store.getCollabTeam(latest!.teamId!)
    expect(team?.name).toBe('Core')
    expect(team?.maxHops).toBe(expectedHops)
    expect(team?.members).toHaveLength(3)
    const verifierMember = team?.members.find((m) => m.botId === 'existing-verifier')
    expect(verifierMember?.roleInheritanceMode).toBe('append')
    expect(verifierMember?.rolePrompt).toContain('workmate peer handoff')

    const binding = store.getCollabTeamBinding('chat_team_demo')
    expect(binding?.teamId).toBe(team?.id)
    expect(binding?.maxHops).toBeUndefined()
    expect(binding?.resolvedPeerOpenIds['auto-bot-1']).toEqual({
      'auto-bot-2': 'ou_in_leader_app_builder',
      'existing-verifier': 'ou_in_leader_app_verifier',
    })

    // Raw groups are NOT fan-out polluted with manual group.collab, while getEffectiveGroup derives full collab.
    expect(store.getGroup('auto-bot-1', 'chat_team_demo')?.collab?.enabled ?? false).toBe(false)
    expect(syncLocalPeerGroupConfigs).not.toHaveBeenCalled()

    store.mergeDiscoveredChats('auto-bot-1', [{ chatId: 'chat_team_demo', name: 'Core 群' }])
    store.mergeDiscoveredChats('auto-bot-2', [{ chatId: 'chat_team_demo', name: 'Core 群' }])
    store.mergeDiscoveredChats('existing-verifier', [{ chatId: 'chat_team_demo', name: 'Core 群' }])
    // Syncing joined chats triggers refreshBindingsForChats -> seeds configured_only members automatically.
    await collabTeamService.refreshBindingsForChats(['chat_team_demo'])
    const effectiveLeader = store.getEffectiveGroup('auto-bot-1', 'chat_team_demo')
    const leaderBot = store.getBot('auto-bot-1')!
    const builderBot = store.getBot('auto-bot-2')!
    const verifierBot = store.getBot('existing-verifier')!
    expect(isGroupEnabled(leaderBot, effectiveLeader)).toBe(true)
    expect(isGroupEnabled(builderBot, store.getEffectiveGroup('auto-bot-2', 'chat_team_demo'))).toBe(
      true,
    )
    expect(
      isGroupEnabled(verifierBot, store.getEffectiveGroup('existing-verifier', 'chat_team_demo')),
    ).toBe(true)
    expect(effectiveLeader?.collab?.enabled).toBe(true)
    expect(effectiveLeader?.collab?.maxHops).toBe(expectedHops)
    expect(
      effectiveLeader?.collab?.peers.map((p) => ({ botId: p.localBotId, openId: p.openId })),
    ).toEqual([
      { botId: 'auto-bot-2', openId: 'ou_in_leader_app_builder' },
      { botId: 'existing-verifier', openId: 'ou_in_leader_app_verifier' },
    ])

    builder.dispose()
    store.close()
  })

  it('degrades to partial_failed when target chat is already bound to another team, and aborts polling immediately on dispose()', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    try {
      store.upsertBot({
        id: 'bot-a',
        name: 'Team · Lead',
        larkAppId: 'app_a',
        larkAppSecret: 'sec_a',
        defaultWorkingDir: workDir,
      })
      store.upsertBot({
        id: 'bot-b',
        name: 'Team · Worker',
        larkAppId: 'app_b',
        larkAppSecret: 'sec_b',
        defaultWorkingDir: workDir,
      })

      const connections = {
        listBotStatuses: () => [
          { botId: 'bot-a', botOpenId: 'ou_a_self', connected: true },
          { botId: 'bot-b', botOpenId: 'ou_b_other_app', connected: true },
        ],
        listGroupMembers: vi.fn(async () => []),
      } as unknown as BotConnectionPool
      const collabTeamService = new CollabTeamService({ store, connections })
      const existingTeam = collabTeamService.createTeam({
        name: '先占小队',
        members: [
          { botId: 'bot-a', roleName: 'Lead' },
          { botId: 'bot-b', roleName: 'Worker' },
        ],
      })
      await collabTeamService.upsertGroupBinding(existingTeam.id, 'oc_conflict', { enabled: true })

      const syncLocalPeerGroupConfigs = vi.fn(async () => [])
      const builder1 = new CollabTeamBuilderService({
        store,
        platform: {
          inspectOpenPlatformSession: vi.fn(async () => ({ authenticated: true })),
          getJob: () => undefined,
        },
        connections,
        peerCollab: { syncLocalPeerGroupConfigs } as unknown as PeerCollabService,
        teamService: collabTeamService,
        syncGroupWorkspace: vi.fn(async () => {}),
      })

      const job1 = await builder1.startCreateTeam({
        teamName: 'New Team',
        maxHops: 29,
        bindChatId: 'oc_conflict',
        members: [
          { roleKey: 'lead', mode: 'existing', existingBotId: 'bot-a', name: 'Team · Lead', roleSummary: '主控', isCoordinator: true },
          { roleKey: 'worker', mode: 'existing', existingBotId: 'bot-b', name: 'Team · Worker', roleSummary: '执行' },
        ],
      })
      let latest1 = builder1.getJob(job1.jobId)
      for (let i = 0; i < 40 && latest1?.status === 'running'; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
        latest1 = builder1.getJob(job1.jobId)
      }
      // Team itself is created, but binding fails with 409 conflict -> partial_failed without touching existing binding.
      expect(latest1?.status).toBe('partial_failed')
      expect(latest1?.teamId).toBeTruthy()
      expect(latest1?.collabConfigured).toBe(false)
      expect(store.getCollabTeam(latest1!.teamId!)?.maxHops).toBe(29)
      expect(store.getCollabTeamBinding('oc_conflict')?.teamId).toBe(existingTeam.id)
      builder1.dispose()

      // Case 2: dispose() aborts long polling sleep immediately without writing DB
      const upsertSpy = vi.spyOn(store, 'upsertGroup')
      const builder2 = new CollabTeamBuilderService({
        store,
        platform: {
          inspectOpenPlatformSession: vi.fn(async () => ({ authenticated: true })),
          getJob: () => ({
            jobId: 'qr_slow',
            status: 'creating_app',
            stepMessage: '等待开放平台响应…',
          }),
        },
        connections: {
          startAutoCreateBot: vi.fn(async () => ({
            jobId: 'qr_slow',
            status: 'creating_app',
            stepMessage: '创建中…',
          })),
          listBotStatuses: () => [],
          listGroupMembers: vi.fn(async () => []),
        } as unknown as BotConnectionPool,
        peerCollab: { syncLocalPeerGroupConfigs } as unknown as PeerCollabService,
        teamService: collabTeamService,
        syncGroupWorkspace: vi.fn(async () => {}),
        pollIntervalMs: 30_000,
        memberTimeoutMs: 60_000,
      })

      const job2 = await builder2.startCreateTeam({
        teamName: 'SlowTeam',
        bindChatId: 'oc_slow',
        members: [
          { roleKey: 'lead', mode: 'auto_create', name: 'Slow · Lead', roleSummary: '主控', isCoordinator: true },
          { roleKey: 'worker', mode: 'existing', existingBotId: 'bot-b', name: 'Slow · Worker', roleSummary: '执行' },
        ],
      })
      await new Promise((r) => setTimeout(r, 20))
      const disposeStart = Date.now()
      builder2.dispose()
      await new Promise((r) => setTimeout(r, 30))
      expect(Date.now() - disposeStart).toBeLessThan(1_000)
      expect(upsertSpy).not.toHaveBeenCalled()
      expect(builder2.getJob(job2.jobId)?.status).toBe('running')
    } finally {
      store.close()
    }
  })

  it('rejects auto-create team when open platform is unauthenticated', async () => {
    const store = new LarkBridgeStore(makeTempDir())
    const builder = new CollabTeamBuilderService({
      store,
      platform: {
        inspectOpenPlatformSession: vi.fn(async () => ({ authenticated: false })),
        getJob: () => undefined,
      },
      connections: {} as unknown as BotConnectionPool,
      peerCollab: {} as PeerCollabService,
      syncGroupWorkspace: vi.fn(async () => {}),
    })

    await expect(
      builder.startCreateTeam({
        templateId: 'dev-review-duo',
        teamName: 'Alpha',
        members: [
          { roleKey: 'developer', mode: 'auto_create', name: 'Alpha · Dev', roleSummary: '开发', isCoordinator: true },
          { roleKey: 'reviewer', mode: 'auto_create', name: 'Alpha · Reviewer', roleSummary: '审查' },
        ],
      }),
    ).rejects.toThrow(/渠道认证/)

    builder.dispose()
    store.close()
  })

  it('preserves adminUsersInitialized as unset when applyRoleToExisting updates a legacy bot and forwards adminCliControlEnabled=false', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    try {
      store.upsertBot({
        id: 'legacy-uninit',
        name: 'Legacy Uninit',
        larkAppId: 'cli_legacy_uninit',
        larkAppSecret: 'sec_legacy',
        defaultWorkingDir: workDir,
        adminUsers: [],
      })
      expect(store.getBot('legacy-uninit')?.adminUsersInitialized).toBeUndefined()

      const qrJobs = new Map<string, LarkQrJobView>()
      const startAutoCreateBot = vi.fn(async (rawBody: Record<string, unknown>) => {
        store.upsertBot({
          id: 'auto-child-1',
          name: String(rawBody.name ?? 'Auto Child'),
          larkAppId: 'cli_auto_child_1',
          larkAppSecret: 'sec_child_1',
          defaultWorkingDir: workDir,
          adminCliControlEnabled: rawBody.adminCliControlEnabled === true,
        })
        const job: LarkQrJobView = {
          jobId: 'qr-child-1',
          status: 'succeeded',
          stepMessage: 'ok',
          createdBotId: 'auto-child-1',
          larkAppId: 'cli_auto_child_1',
        }
        qrJobs.set(job.jobId, job)
        return job
      })

      const connections = {
        startAutoCreateBot,
        listBotStatuses: () => [
          { botId: 'legacy-uninit', botOpenId: 'ou_legacy_bot', connected: true },
          { botId: 'auto-child-1', botOpenId: 'ou_child_bot', connected: true },
        ],
        listGroupMembers: vi.fn(async () => []),
      } as unknown as BotConnectionPool
      const teamService = new CollabTeamService({ store, connections })
      const builder = new CollabTeamBuilderService({
        store,
        platform: {
          inspectOpenPlatformSession: vi.fn(async () => ({ authenticated: true })),
          getJob: (id: string) => qrJobs.get(id),
        },
        connections,
        peerCollab: { syncLocalPeerGroupConfigs: vi.fn(async () => []) } as unknown as PeerCollabService,
        teamService,
        syncGroupWorkspace: vi.fn(async () => {}),
        pollIntervalMs: 5,
      })

      const initial = await builder.startCreateTeam({
        teamName: 'PreserveTeam',
        defaultWorkingDir: workDir,
        adminCliControlEnabled: false,
        members: [
          {
            roleKey: 'lead',
            mode: 'existing',
            existingBotId: 'legacy-uninit',
            name: 'Legacy Lead',
            roleName: 'Team Lead',
            roleSummary: '协调调度',
            systemPrompt: '负责拆解任务',
            applyRoleToExisting: true,
            isCoordinator: true,
          },
          {
            roleKey: 'worker',
            mode: 'auto_create',
            name: 'Auto Worker',
            roleSummary: '执行开发',
          },
        ],
      })

      let latest = builder.getJob(initial.jobId)
      for (let i = 0; i < 40 && latest?.status === 'running'; i += 1) {
        await new Promise((r) => setTimeout(r, 15))
        latest = builder.getJob(initial.jobId)
      }
      expect(latest?.status).toBe('succeeded')

      // Legacy bot's role was updated, yet adminUsersInitialized remains undefined so creator backfill still works
      const updatedLegacy = store.getBot('legacy-uninit')
      expect(updatedLegacy?.role.name).toBe('Team Lead')
      expect(updatedLegacy?.adminUsers).toEqual([])
      expect(updatedLegacy?.adminUsersInitialized).toBeUndefined()

      // Explicit adminCliControlEnabled=false was forwarded into startAutoCreateBot
      expect(startAutoCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({ adminCliControlEnabled: false }),
      )

      builder.dispose()
    } finally {
      store.close()
    }
  })
})
