import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkQrJobView } from '@workmate/channel-lark'
import type { BotConnectionPool } from '../src/bot-connection-pool.js'
import type { PeerCollabService } from '../src/peer/collab-service.js'
import { CollabTeamBuilderService } from '../src/peer/team-builder.js'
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
  it('creates a mixed team (auto-created + existing bot), applies template roles, and syncs mutual collab config', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'existing-verifier',
      name: 'Existing Verifier',
      larkAppId: 'app_existing_ver',
      larkAppSecret: 'sec_ver',
      defaultWorkingDir: workDir,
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

    const connections = {
      startAutoCreateBot,
      listBotStatuses: () => [
        { botId: 'auto-bot-1', botOpenId: 'user_open_leader', connected: true },
        { botId: 'auto-bot-2', botOpenId: 'user_open_builder', connected: true },
        { botId: 'existing-verifier', botOpenId: 'user_open_verifier', connected: true },
      ],
    } as unknown as BotConnectionPool

    const syncLocalPeerGroupConfigs = vi.fn(async () => ['auto-bot-2', 'existing-verifier'])
    const peerCollab = {
      syncLocalPeerGroupConfigs,
    } as unknown as PeerCollabService

    const builder = new CollabTeamBuilderService({
      store,
      platform,
      connections,
      peerCollab,
      syncGroupWorkspace: vi.fn(async () => {}),
      pollIntervalMs: 5,
    })

    const initial = await builder.startCreateTeam({
      templateId: 'dev-trio',
      teamName: 'Core',
      defaultWorkingDir: workDir,
      agentPreset: 'codex',
      bindChatId: 'chat_team_demo',
      members: [
        { roleKey: 'leader', mode: 'auto_create', name: 'Core · Leader', roleSummary: '主持架构与调度', isCoordinator: true },
        { roleKey: 'builder', mode: 'auto_create', name: 'Core · Builder', roleSummary: '编码实现与单测' },
        { roleKey: 'verifier', mode: 'existing', existingBotId: 'existing-verifier', name: 'Core · Verifier', roleSummary: '独立验收把关' },
      ],
    })

    // Wait for async creation loop to finish.
    let latest = builder.getJob(initial.jobId)
    for (let i = 0; i < 40 && latest?.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
      latest = builder.getJob(initial.jobId)
    }

    expect(latest?.status).toBe('succeeded')
    expect(latest?.collabConfigured).toBe(true)
    expect(latest?.syncedBotIds).toEqual(['auto-bot-1', 'auto-bot-2', 'existing-verifier'])
    expect(startAutoCreateBot).toHaveBeenCalledTimes(2)
    expect(store.getBot('auto-bot-1')?.role.enabled).toBe(true)
    expect(store.getBot('auto-bot-1')?.role.systemPrompt).toContain('workmate peer handoff')
    expect(store.getBot('existing-verifier')?.role.enabled).toBe(true)
    expect(store.getGroup('auto-bot-1', 'chat_team_demo')?.collab?.enabled).toBe(true)
    expect(store.getGroup('auto-bot-1', 'chat_team_demo')?.collab?.maxHops).toBe(6)
    expect(syncLocalPeerGroupConfigs).toHaveBeenCalledTimes(1)

    builder.dispose()
    store.close()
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
})
