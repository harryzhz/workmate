import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { isGroupEnabled } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotConnectionPool } from '../src/bot-connection-pool.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, dispatchLarkApiRequest } from '../src/http-api.js'
import { CollabTeamService } from '../src/peer/team-service.js'
import { LarkBridgeStore } from '../src/store.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'wm-collab-teams-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function seedThreeBots(store: LarkBridgeStore, workDir: string) {
  store.upsertBot({
    id: 'bot_nova',
    name: 'Nova',
    larkAppId: 'app_nova',
    larkAppSecret: 'test-secret',
    defaultWorkingDir: workDir,
    groupAccessMode: 'configured_only',
    role: {
      enabled: true,
      name: '通用助手',
      systemPrompt: 'Nova 全局基础人设',
    },
  })
  store.upsertBot({
    id: 'bot_forge',
    name: 'Forge',
    larkAppId: 'app_forge',
    larkAppSecret: 'test-secret',
    defaultWorkingDir: workDir,
    groupAccessMode: 'configured_only',
    role: {
      enabled: true,
      name: '通用开发',
      systemPrompt: 'Forge 全局基础人设',
    },
  })
  store.upsertBot({
    id: 'bot_iris',
    name: 'Iris',
    larkAppId: 'app_iris',
    larkAppSecret: 'test-secret',
    defaultWorkingDir: workDir,
    groupAccessMode: 'configured_only',
  })
  store.attachBotOpenIdProvider((botId) => `ou_self_${botId}`)
}

describe('CollabTeamRepo, CollabTeamService, routes & workmate team CLI', () => {
  it('previews, inherits and clears overrides without migrating old teams or standalone groups', async () => {
    const store = new LarkBridgeStore(makeTempDir())
    try {
      seedThreeBots(store, makeTempDir())
      const service = new CollabTeamService({ store })
      const chatId = 'chat_hops'
      const botId = 'bot_nova'
      const draftTeam = { name: 'Demo', members: [{ botId }, { botId: 'bot_forge' }] }
      for (const id of [botId, 'bot_forge']) {
        store.mergeDiscoveredChats(id, [{ chatId, name: 'Demo' }])
      }
      store.upsertGroup({ botId, chatId, enabled: true })
      const effective = () => store.getEffectiveGroup(botId, chatId)?.collab?.maxHops
      expect(effective()).toBe(4)
      expect(service.previewEffectiveMember({ draftTeam, chatId, botId }).inspection.maxHops).toBe(30)
      const team = service.createTeam(draftTeam)
      expect(team.maxHops).toBe(30)
      const teamId = team.id
      const bind = (maxHops?: number | null) => service.upsertGroupBinding(teamId, chatId, { maxHops })
      await bind()
      expect(effective()).toBe(30)
      await service.updateTeam(teamId, { ...team, maxHops: 10 })
      expect(effective()).toBe(10)
      await bind(7)
      await service.updateTeam(teamId, { ...draftTeam, name: 'Renamed', members: team.members })
      expect(store.getCollabTeam(teamId)?.maxHops).toBe(10)
      await bind()
      expect(effective()).toBe(7)
      const preview = service.previewEffectiveMember({
        teamId, chatId, botId, draftTeam: { maxHops: 29 }, draftBinding: { maxHops: null },
      })
      expect(preview.inspection.maxHops).toBe(29)
      expect(effective()).toBe(7)
      await bind(200)
      expect(effective()).toBe(200)
      await bind(0)
      expect(effective()).toBe(10)
      await bind(1)
      await service.updateTeam(teamId, team)
      expect(effective()).toBe(1)
      await bind(null)
      expect(effective()).toBe(30)
      expect(service.deleteGroupBinding(teamId, chatId)).toBe(true)
      expect(effective()).toBe(4)
    } finally {
      store.close()
    }
  })

  it('supports multi-team bot reuse, multi-group bindings, read/write separation, chat_id PK conflict, and unbind restoration', async () => {
    const dataDir = makeTempDir('wm-ct-data-')
    const repoA = makeTempDir('wm-ct-repo-a-')
    const repoB = makeTempDir('wm-ct-repo-b-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedThreeBots(store, repoA)
      for (const botId of ['bot_nova', 'bot_forge', 'bot_iris']) {
        store.mergeDiscoveredChats(botId, [
          { chatId: 'chat_a', name: '项目 A 群' },
          { chatId: 'chat_b', name: '项目 B 群' },
        ])
      }

      // Existing raw group config for forge in chat_a that must NEVER be mutated by team binding.
      store.upsertGroup({
        botId: 'bot_forge',
        chatId: 'chat_a',
        chatName: '项目 A 群',
        enabled: true,
        role: { mode: 'inherit', name: '', systemPrompt: '' },
        collab: { enabled: false, maxHops: 4, multiMentionWaitSec: 8, peers: [] },
      })

      const connections = {
        listBotStatuses: () => [
          { botId: 'bot_nova', botOpenId: 'ou_self_bot_nova', connected: true },
          { botId: 'bot_forge', botOpenId: 'ou_self_bot_forge', connected: true },
          { botId: 'bot_iris', botOpenId: 'ou_self_bot_iris', connected: true },
        ],
        listGroupMembers: vi.fn(async (viewerBotId: string) => [
          { openId: `ou_nova_in_${viewerBotId}`, name: 'Nova', memberType: 'bot', larkAppId: 'app_nova' },
          { openId: `ou_forge_in_${viewerBotId}`, name: 'Forge', memberType: 'bot', larkAppId: 'app_forge' },
          { openId: `ou_iris_in_${viewerBotId}`, name: 'Iris', memberType: 'bot', larkAppId: 'app_iris' },
        ]),
      } as unknown as BotConnectionPool

      const service = new CollabTeamService({ store, connections })

      // Same bots join 2 distinct teams cleanly.
      const team1 = service.createTeam({
        name: '交付小队',
        sharedPrompt: '小队 1 章程',
        maxHops: 6,
        members: [
          { memberId: 'm_lead', botId: 'bot_nova', roleName: 'Leader', roleSummary: '主控', rolePrompt: '主导拆解' },
          { memberId: 'm_dev', botId: 'bot_forge', roleName: 'Builder', roleSummary: '开发', rolePrompt: '负责编码' },
          { memberId: 'm_qa', botId: 'bot_iris', roleName: 'Verifier', roleSummary: '验收', rolePrompt: '独立验证' },
        ],
        coordinatorMemberId: 'm_lead',
      })
      const team2 = service.createTeam({
        name: '巡检小队',
        sharedPrompt: '小队 2 章程',
        maxHops: 4,
        members: [
          { memberId: 'm2_a', botId: 'bot_nova', roleName: 'OnCall', roleSummary: '值班主控' },
          { memberId: 'm2_b', botId: 'bot_iris', roleName: 'Analyst', roleSummary: '根因分析' },
        ],
        coordinatorMemberId: 'm2_a',
      })

      expect(store.listCollabTeamsForBot('bot_nova').map((t) => t.id)).toHaveLength(2)

      // Bind team1 to two chats with independent overrides.
      await service.upsertGroupBinding(team1.id, 'chat_a', {
        workingDir: repoA,
        sharedPrompt: '项目 A 规范',
        coordinatorMemberId: 'm_lead',
        maxHops: 8,
      })
      await service.upsertGroupBinding(team1.id, 'chat_b', {
        workingDir: repoB,
        sharedPrompt: '项目 B 规范',
        coordinatorMemberId: 'm_qa',
        maxHops: 5,
        memberOverrides: {
          m_dev: { enabled: false, roleMode: 'inherit', rolePrompt: '' },
        },
      })

      // Hard PK constraint: binding team2 to chat_a without forceReplace throws 409.
      await expect(
        service.upsertGroupBinding(team2.id, 'chat_a', { enabled: true }),
      ).rejects.toMatchObject({ code: 'chat_already_bound_to_team', status: 409 })

      // Read/write separation: raw getGroup stays unpolluted; getEffectiveGroup derives independent per-chat configs.
      expect(store.getGroup('bot_forge', 'chat_a')?.collab?.enabled).toBe(false)
      expect(store.getGroup('bot_forge', 'chat_a')?.workingDir).toBe('')
      expect(store.getBot('bot_nova')?.role.systemPrompt).toBe('Nova 全局基础人设')

      const effForgeA = store.getEffectiveGroup('bot_forge', 'chat_a')
      expect(effForgeA?.workingDir).toBe(repoA)
      expect(effForgeA?.collab?.enabled).toBe(true)
      expect(effForgeA?.collab?.maxHops).toBe(8)
      expect(effForgeA?.collab?.coordinatorOpenId).toBe('ou_nova_in_bot_forge')
      expect(effForgeA?.role.systemPrompt).toContain('小队 1 章程')
      expect(effForgeA?.role.systemPrompt).toContain('项目 A 规范')

      // In chat_b, m_dev (bot_forge) is disabled in binding -> unmanaged; iris is coordinator with maxHops 5.
      const effForgeB = store.inspectEffectiveGroup('bot_forge', 'chat_b')
      expect(effForgeB?.managed).toBe(false)
      expect(effForgeB?.unmanagedReason).toBe('member_disabled_in_group')

      const effIrisB = store.getEffectiveGroup('bot_iris', 'chat_b')
      expect(effIrisB?.workingDir).toBe(repoB)
      expect(effIrisB?.collab?.maxHops).toBe(5)
      expect(effIrisB?.collab?.coordinatorOpenId).toBe('ou_self_bot_iris')
      expect(effIrisB?.collab?.peers.map((p) => p.localBotId)).toEqual(['bot_nova'])

      // Preview supports unsaved draftTeam & draftBinding cleanly without mutating DB.
      const preview = service.previewEffectiveMember({
        teamId: team1.id,
        chatId: 'chat_a',
        memberId: 'm_dev',
        draftTeam: { sharedPrompt: '草稿章程预览' },
        draftBinding: { sharedPrompt: '草稿群规范预览', maxHops: 10 },
      })
      expect(preview.inspection.maxHops).toBe(10)
      expect(preview.inspection.layers.some((l) => l.text.includes('草稿章程预览'))).toBe(true)
      expect(preview.inspection.layers.some((l) => l.text.includes('草稿群规范预览'))).toBe(true)
      expect(store.getCollabTeam(team1.id)?.sharedPrompt).toBe('小队 1 章程')

      // forceReplace switches chat_a to team2 atomically.
      const replaced = await service.upsertGroupBinding(
        team2.id,
        'chat_a',
        { enabled: true },
        { forceReplace: true },
      )
      expect(replaced.teamId).toBe(team2.id)
      expect(store.getCollabTeamBinding('chat_a')?.teamId).toBe(team2.id)

      // Unbind restores forge's raw config cleanly.
      expect(service.deleteGroupBinding(team2.id, 'chat_a')).toBe(true)
      expect(store.getEffectiveGroup('bot_forge', 'chat_a')?.collab?.enabled).toBe(false)

      // Config snapshot backup includes collabTeams & collabTeamBindings.
      store.flushConfigSnapshot()
      const snapshot = JSON.parse(readFileSync(join(dataDir, 'config.snapshot.json'), 'utf8')) as {
        collabTeams?: unknown[]
        collabTeamBindings?: unknown[]
      }
      expect(snapshot.collabTeams).toHaveLength(2)
      expect(snapshot.collabTeamBindings).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('cascades deleteBot without deleting teams, reassigns coordinator, and supports adoptGroupAsTeam non-destructively', async () => {
    const dataDir = makeTempDir('wm-ct-cascade-')
    const workDir = makeTempDir('wm-ct-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedThreeBots(store, workDir)
      store.mergeDiscoveredChats('bot_nova', [{ chatId: 'chat_manual', name: '手动协作群' }])
      store.mergeDiscoveredChats('bot_forge', [{ chatId: 'chat_manual', name: '手动协作群' }])

      // Seed a manual group.collab setup.
      store.upsertGroup({
        botId: 'bot_nova',
        chatId: 'chat_manual',
        chatName: '手动协作群',
        enabled: true,
        workingDir: workDir,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_self_bot_nova',
          maxHops: 7,
          multiMentionWaitSec: 10,
          peers: [
            {
              openId: 'ou_forge_in_nova',
              name: 'Forge',
              larkAppId: 'app_forge',
              localBotId: 'bot_forge',
              roleSummary: '后端实现',
              allowHandoff: true,
              allowAsk: true,
            },
          ],
        },
      })

      const service = new CollabTeamService({ store })

      // Adopt manual group.collab into a persistent team without modifying bot.role.
      const adopted = await service.adoptGroupAsTeam({
        botId: 'bot_nova',
        chatId: 'chat_manual',
        teamName: '转存协作小队',
      })
      expect(adopted.team.name).toBe('转存协作小队')
      expect(adopted.team.maxHops).toBe(7)
      expect(adopted.binding.maxHops).toBeUndefined()
      expect(adopted.team.members.map((m) => m.botId)).toEqual(['bot_nova', 'bot_forge'])
      expect(adopted.binding.chatId).toBe('chat_manual')
      expect(store.getBot('bot_nova')?.role.systemPrompt).toBe('Nova 全局基础人设')
      expect(store.getBot('bot_forge')?.role.systemPrompt).toBe('Forge 全局基础人设')

      // Calling adoptGroupAsTeam again on an already-bound chat returns 409.
      await expect(
        service.adoptGroupAsTeam({ botId: 'bot_nova', chatId: 'chat_manual' }),
      ).rejects.toMatchObject({ code: 'chat_already_bound_to_team', status: 409 })

      // Delete bot_nova (coordinator of the 2-member team):
      // Team MUST survive with 1 member (bot_forge), coordinator reassigned, overrides/openIds scrubbed, and runtime auto-pauses.
      store.deleteBot('bot_nova')
      const afterDeleteTeam = store.getCollabTeam(adopted.team.id)
      expect(afterDeleteTeam).toBeDefined()
      expect(afterDeleteTeam?.members).toHaveLength(1)
      expect(afterDeleteTeam?.members[0]?.botId).toBe('bot_forge')
      expect(afterDeleteTeam?.coordinatorMemberId).toBe(afterDeleteTeam?.members[0]?.memberId)
      const afterBinding = store.getCollabTeamBinding('chat_manual')
      expect(afterBinding?.resolvedPeerOpenIds['bot_nova']).toBeUndefined()
      const forgeInspection = store.inspectEffectiveGroup('bot_forge', 'chat_manual')
      expect(forgeInspection?.managed).toBe(false)
      expect(forgeInspection?.unmanagedReason).toBe('team_insufficient_members')
    } finally {
      store.close()
    }
  })

  it('serves /collab-teams routes and workmate team CLI end-to-end', async () => {
    const homeDir = makeTempDir('wm-ct-cli-home-')
    const dataDir = join(homeDir, 'workmate')
    const workDir = makeTempDir('wm-ct-cli-ws-')
    const store = new LarkBridgeStore(dataDir)
    seedThreeBots(store, workDir)
    store.mergeDiscoveredChats('bot_nova', [{ chatId: 'chat_cli', name: 'CLI 测试群' }])
    store.mergeDiscoveredChats('bot_forge', [{ chatId: 'chat_cli', name: 'CLI 测试群' }])
    const collabTeamService = new CollabTeamService({ store })

    // Direct dispatch route sanity check (owner + console_admin).
    const managerStub = {
      store,
      collabTeamService,
      cliAuth: ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:0'),
      operatorAuth: ensureOperatorAuth(dataDir),
      recordApiTiming: vi.fn(),
    } as unknown as LarkBridgeManager
    const ctx = {} as Context

    const createdRes = await dispatchLarkApiRequest(ctx, managerStub, {
      method: 'POST',
      path: '/collab-teams',
      principalKind: 'owner',
      body: {
        name: '路由测试队',
        defaultWorkingDir: workDir,
        members: [
          { botId: 'bot_nova', roleName: 'Leader', roleSummary: '主持' },
          { botId: 'bot_forge', roleName: 'Builder', roleSummary: '执行' },
        ],
      },
    })
    expect(createdRes.status).toBe(201)
    const createdTeamId = (createdRes.payload as { team: { id: string } }).team.id
    expect(createdRes.payload).toMatchObject({ team: { maxHops: 30 } })
    const bindingPath = `/collab-teams/${createdTeamId}/bindings/chat_cli`
    for (const maxHops of [201, 1.5, '200']) {
      const rejected = await dispatchLarkApiRequest(ctx, managerStub, {
        method: 'PUT', path: bindingPath, principalKind: 'owner', body: { maxHops },
      })
      expect(rejected.status).toBe(400)
    }
    expect(store.getCollabTeamBinding('chat_cli')).toBeUndefined()
    const draft = await dispatchLarkApiRequest(ctx, managerStub, {
      method: 'POST', path: `${bindingPath}/preview`, principalKind: 'owner',
      body: { draftTeam: { maxHops: 200 }, draftBinding: { maxHops: 0 } },
    })
    expect(draft.payload).toMatchObject({ preview: { inspection: { maxHops: 200 } } })

    // Spin up real loopback HTTP server to exercise `workmate team` CLI commands against live routes!
    const connection = { admit: () => ({ rejection: 401 as const }) }
    const httpHandler = createLarkHttpHandler(ctx, connection, managerStub)
    const server = createServer(async (req, res) => {
      await httpHandler(req, res)
      if (!res.writableEnded) {
        res.writeHead(404)
        res.end('not found')
      }
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    ;(managerStub as { cliAuth: ReturnType<typeof ensureCliAuthEndpoint> }).cliAuth =
      ensureCliAuthEndpoint(dataDir, baseUrl)

    const env = loopbackCliEnv({ WORKMATE_HOME: homeDir, WORKMATE_DATA_DIR: dataDir })
    try {
      const listOut = await execFileAsync(process.execPath, [cliEntryPath, 'team', 'list', '--json'], { env })
      const listed = JSON.parse(listOut.stdout) as { teams: Array<{ id: string; name: string }> }
      expect(listed.teams.some((t) => t.id === createdTeamId && t.name === '路由测试队')).toBe(true)

      const getOut = await execFileAsync(
        process.execPath,
        [cliEntryPath, 'team', 'get', createdTeamId, '--json'],
        { env },
      )
      const got = JSON.parse(getOut.stdout) as { team: { id: string } }
      expect(got.team.id).toBe(createdTeamId)

      const runTeam = async (...args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, 'team', ...args, '--json'], { env })
        return JSON.parse(stdout)
      }
      expect(await runTeam('create', '--name', 'Demo', '--dry-run')).toMatchObject({ payload: { maxHops: 30 } })
      expect(await runTeam('update', createdTeamId, '--max-hops', '200', '--dry-run'))
        .toMatchObject({ payload: { maxHops: 200 } })
      expect(await runTeam('bind', createdTeamId, 'chat_cli', '--max-hops', '200'))
        .toMatchObject({ binding: { maxHops: 200 } })
      expect(store.getEffectiveGroup('bot_nova', 'chat_cli')?.collab?.maxHops).toBe(200)
      expect(await runTeam('bind', createdTeamId, 'chat_cli', '--max-hops', '0', '--dry-run'))
        .toMatchObject({ payload: { maxHops: null } })
      await runTeam('bind', createdTeamId, 'chat_cli', '--max-hops', 'inherit')
      expect(store.getCollabTeamBinding('chat_cli')?.maxHops).toBeUndefined()
      await expect(runTeam('create', '--name', 'Demo', '--max-hops', '201', '--dry-run'))
        .rejects.toThrow(/不能大于 200/)

      const previewOut = await execFileAsync(
        process.execPath,
        [
          cliEntryPath,
          'team',
          'preview',
          createdTeamId,
          'chat_cli',
          '--member',
          'bot_nova',
          '--json',
        ],
        { env },
      )
      const previewed = JSON.parse(previewOut.stdout) as {
        preview: { botId: string; inspection: { workingDir: string } }
      }
      expect(previewed.preview.botId).toBe('bot_nova')
      expect(previewed.preview.inspection).toMatchObject({ maxHops: 30 })
      expect(previewed.preview.inspection.workingDir).toBe(workDir)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    }
  })

  it('auto-seeds configured_only members across late join sync, updateTeam member additions, and binding re-enable without overwriting explicit enabled:false', async () => {
    const dataDir = makeTempDir('wm-ct-seed-')
    const workDir = makeTempDir('wm-ct-seed-ws-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedThreeBots(store, workDir)
      const connections = {
        listBotStatuses: () => [
          { botId: 'bot_nova', botOpenId: 'ou_self_bot_nova', connected: true },
          { botId: 'bot_forge', botOpenId: 'ou_self_bot_forge', connected: true },
          { botId: 'bot_iris', botOpenId: 'ou_self_bot_iris', connected: true },
        ],
        listGroupMembers: vi.fn(async (viewerBotId: string) => [
          { openId: `ou_nova_in_${viewerBotId}`, name: 'Nova', memberType: 'bot', larkAppId: 'app_nova' },
          { openId: `ou_forge_in_${viewerBotId}`, name: 'Forge', memberType: 'bot', larkAppId: 'app_forge' },
          { openId: `ou_iris_in_${viewerBotId}`, name: 'Iris', memberType: 'bot', larkAppId: 'app_iris' },
        ]),
      } as unknown as BotConnectionPool
      const service = new CollabTeamService({ store, connections })

      // 1. Bind team BEFORE bots join chat_late (so discoveredChats has no entry yet).
      const team = service.createTeam({
        name: '渐进编队',
        members: [
          { memberId: 'm_nova', botId: 'bot_nova', roleName: 'Leader' },
          { memberId: 'm_forge', botId: 'bot_forge', roleName: 'Builder' },
        ],
        coordinatorMemberId: 'm_nova',
      })
      await service.upsertGroupBinding(team.id, 'chat_late', { enabled: true })

      // Explicitly disable bot_forge in chat_late (must NEVER be overwritten by later seeding).
      store.upsertGroup({
        botId: 'bot_forge',
        chatId: 'chat_late',
        chatName: '后入群测试',
        enabled: false,
      })

      // 2. Bots join chat_late and sync completes -> refreshBindingsForChats auto-seeds bot_nova,
      //    while preserving bot_forge's explicit enabled:false.
      store.mergeDiscoveredChats('bot_nova', [{ chatId: 'chat_late', name: '后入群测试' }])
      store.mergeDiscoveredChats('bot_forge', [{ chatId: 'chat_late', name: '后入群测试' }])
      store.mergeDiscoveredChats('bot_iris', [{ chatId: 'chat_late', name: '后入群测试' }])
      await service.refreshBindingsForChats(['chat_late'])

      expect(
        isGroupEnabled(store.getBot('bot_nova')!, store.getEffectiveGroup('bot_nova', 'chat_late')),
      ).toBe(true)
      expect(
        isGroupEnabled(
          store.getBot('bot_forge')!,
          store.getEffectiveGroup('bot_forge', 'chat_late'),
        ),
      ).toBe(false)
      expect(store.getCollabTeamBinding('chat_late')?.resolvedPeerOpenIds['bot_nova']).toMatchObject(
        { bot_forge: 'ou_forge_in_bot_nova' },
      )

      // 3. updateTeam adds configured_only bot_iris to the already-bound team ->
      //    auto-seeds bot_iris AND refreshes resolvedPeerOpenIds for all members!
      await service.updateTeam(team.id, {
        name: team.name,
        coordinatorMemberId: 'm_nova',
        members: [
          ...team.members,
          { memberId: 'm_iris', botId: 'bot_iris', roleName: 'Verifier' },
        ],
      })
      expect(
        isGroupEnabled(store.getBot('bot_iris')!, store.getEffectiveGroup('bot_iris', 'chat_late')),
      ).toBe(true)
      expect(store.getCollabTeamBinding('chat_late')?.resolvedPeerOpenIds['bot_nova']).toMatchObject(
        {
          bot_forge: 'ou_forge_in_bot_nova',
          bot_iris: 'ou_iris_in_bot_nova',
        },
      )
      expect(store.getCollabTeamBinding('chat_late')?.resolvedPeerOpenIds['bot_iris']).toMatchObject(
        {
          bot_nova: 'ou_nova_in_bot_iris',
          bot_forge: 'ou_forge_in_bot_iris',
        },
      )
      // Explicit enabled:false on bot_forge still preserved after updateTeam & same-team re-upsert.
      await service.upsertGroupBinding(team.id, 'chat_late', { enabled: true })
      expect(store.getGroup('bot_forge', 'chat_late')?.enabled).toBe(false)

      // 4. Cold-start GroupView.inChat matches store.isBotInChat before syncJoinedChats completes.
      const coldStore = new LarkBridgeStore(makeTempDir('wm-ct-cold-'))
      try {
        seedThreeBots(coldStore, workDir)
        coldStore.upsertGroup({
          botId: 'bot_nova',
          chatId: 'chat_cold',
          chatName: '冷启动群',
          enabled: true,
        })
        expect(coldStore.isBotInChat('bot_nova', 'chat_cold')).toBe(true)
        const coldViews = coldStore.listGroupViews()
        expect(coldViews.find((v) => v.botId === 'bot_nova' && v.chatId === 'chat_cold')?.inChat).toBe(
          true,
        )
        // Once sync runs and reports bot_nova is not in chat_cold, both drop to false consistently.
        coldStore.mergeDiscoveredChats('bot_nova', [])
        expect(coldStore.isBotInChat('bot_nova', 'chat_cold')).toBe(false)
        const syncedViews = coldStore.listGroupViews()
        expect(
          syncedViews.find((v) => v.botId === 'bot_nova' && v.chatId === 'chat_cold')?.inChat,
        ).toBe(false)
      } finally {
        coldStore.close()
      }
    } finally {
      store.close()
    }
  })
})
