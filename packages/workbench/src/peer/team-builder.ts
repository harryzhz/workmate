import { randomUUID } from 'node:crypto'
import {
  formatTeamMemberName,
  getCollabTeamTemplate,
  listCollabTeamTemplates,
  type CollabPeerEntry,
  type CollabTeamTemplate,
  type GroupCollabConfig,
  type LarkBotConfig,
  type LarkChatMember,
  type LarkPlatformManager,
  type LarkQrJobView,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { LarkBridgeStore } from '../store.js'
import type { PeerCollabService } from './collab-service.js'
import { withTimeout } from './helpers.js'

const MAX_TEAM_JOBS = 50
const MEMBER_JOB_POLL_INTERVAL_MS = 450
const MEMBER_JOB_TIMEOUT_MS = 3 * 60_000
const GROUP_MEMBERS_FETCH_TIMEOUT_MS = 2_000

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function resolveMemberOpenIdInPrimaryApp(
  bot: Pick<LarkBotConfig, 'id' | 'name' | 'larkAppId'>,
  primaryBotMembers: readonly LarkChatMember[],
  existingPrimaryPeers: readonly CollabPeerEntry[],
): string | undefined {
  const cleanAppId = bot.larkAppId.trim()
  if (cleanAppId) {
    const byApp = primaryBotMembers.find(
      (m) =>
        m.larkAppId?.trim() === cleanAppId &&
        m.openId.trim() &&
        !m.openId.trim().startsWith('local:'),
    )
    if (byApp) return byApp.openId.trim()
  }

  const cleanName = bot.name.trim()
  if (cleanName) {
    const sameNameMembers = primaryBotMembers.filter(
      (m) =>
        m.name.trim() === cleanName &&
        m.openId.trim() &&
        !m.openId.trim().startsWith('local:') &&
        (!cleanAppId || !m.larkAppId?.trim()),
    )
    if (sameNameMembers.length === 1) {
      return sameNameMembers[0]!.openId.trim()
    }
  }

  const existing = existingPrimaryPeers.find(
    (p) =>
      ((p.localBotId?.trim() && p.localBotId.trim() === bot.id) ||
        (cleanAppId && p.larkAppId?.trim() === cleanAppId)) &&
      p.openId.trim() &&
      !p.openId.trim().startsWith('local:'),
  )
  if (existing) {
    return existing.openId.trim()
  }

  return undefined
}

export type CollabTeamMemberMode = 'auto_create' | 'existing'

export interface CreateCollabTeamMemberInput {
  readonly roleKey: string
  readonly mode: CollabTeamMemberMode
  readonly existingBotId?: string
  readonly name: string
  readonly description?: string
  readonly roleName?: string
  readonly roleSummary: string
  readonly systemPrompt?: string
  readonly isCoordinator?: boolean
  readonly applyRoleToExisting?: boolean
  readonly agentPreset?: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface CreateCollabTeamInput {
  readonly templateId?: string
  readonly teamName: string
  readonly defaultWorkingDir?: string
  readonly workspaceName?: string
  readonly agentPreset?: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly maxHops?: number
  readonly multiMentionWaitSec?: number
  readonly bindChatId?: string
  readonly members: readonly CreateCollabTeamMemberInput[]
}

export type CollabTeamMemberJobStatus = 'pending' | 'creating' | 'ready' | 'failed'

export interface CollabTeamMemberJobView {
  readonly roleKey: string
  readonly mode: CollabTeamMemberMode
  readonly name: string
  readonly roleName: string
  readonly roleSummary: string
  readonly isCoordinator: boolean
  readonly status: CollabTeamMemberJobStatus
  readonly stepMessage: string
  readonly botId?: string
  readonly larkAppId?: string
  readonly qrJobId?: string
  readonly error?: string
}

export interface CollabTeamJobView {
  readonly jobId: string
  readonly templateId?: string
  readonly teamName: string
  readonly status: 'running' | 'succeeded' | 'partial_failed' | 'failed'
  readonly stepMessage: string
  readonly bindChatId?: string
  readonly collabConfigured: boolean
  readonly syncedBotIds: readonly string[]
  readonly members: readonly CollabTeamMemberJobView[]
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly error?: string
}

interface InternalTeamJobState {
  readonly jobId: string
  readonly templateId?: string
  readonly teamName: string
  status: 'running' | 'succeeded' | 'partial_failed' | 'failed'
  stepMessage: string
  readonly bindChatId?: string
  collabConfigured: boolean
  syncedBotIds: string[]
  members: CollabTeamMemberJobView[]
  readonly createdAtMs: number
  updatedAtMs: number
  error?: string
}

export interface CollabTeamBuilderHost {
  readonly store: LarkBridgeStore
  readonly platform: Pick<LarkPlatformManager, 'inspectOpenPlatformSession' | 'getJob'>
  readonly connections: BotConnectionPool
  readonly peerCollab: PeerCollabService
  readonly syncGroupWorkspace: (botId: string, chatId: string) => Promise<void>
  readonly pollIntervalMs?: number
  readonly memberTimeoutMs?: number
}

function clampInt(val: number | undefined, min: number, max: number, fallback: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback
  return Math.min(max, Math.max(min, Math.floor(val)))
}

function toPublicView(state: InternalTeamJobState): CollabTeamJobView {
  return {
    jobId: state.jobId,
    ...(state.templateId ? { templateId: state.templateId } : {}),
    teamName: state.teamName,
    status: state.status,
    stepMessage: state.stepMessage,
    ...(state.bindChatId ? { bindChatId: state.bindChatId } : {}),
    collabConfigured: state.collabConfigured,
    syncedBotIds: [...state.syncedBotIds],
    members: state.members.map((m) => ({ ...m })),
    createdAtMs: state.createdAtMs,
    updatedAtMs: state.updatedAtMs,
    ...(state.error ? { error: state.error } : {}),
  }
}

export class CollabTeamBuilderService {
  private readonly jobs = new Map<string, InternalTeamJobState>()
  private readonly disposeController = new AbortController()
  private disposed = false

  constructor(private readonly host: CollabTeamBuilderHost) {}

  listTemplates(): readonly CollabTeamTemplate[] {
    return listCollabTeamTemplates()
  }

  getJob(jobId: string): CollabTeamJobView | undefined {
    const state = this.jobs.get(jobId.trim())
    return state ? toPublicView(state) : undefined
  }

  dispose(): void {
    this.disposed = true
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort()
    }
  }

  async startCreateTeam(input: CreateCollabTeamInput): Promise<CollabTeamJobView> {
    const template = input.templateId ? getCollabTeamTemplate(input.templateId) : undefined
    const teamName = input.teamName.trim() || template?.name || '协作小队'
    if (!Array.isArray(input.members) || input.members.length < 2) {
      throw new Error('协作小队至少需要 2 位成员')
    }
    if (input.members.length > 6) {
      throw new Error('单次一键创建协作小队最多支持 6 位成员')
    }

    const normalizedMembers = this.normalizeMemberInputs(input, template)
    const hasAutoCreate = normalizedMembers.some((m) => m.mode === 'auto_create')
    if (hasAutoCreate) {
      const auth = await this.host.platform.inspectOpenPlatformSession({ force: false })
      if (!auth.authenticated) {
        throw new Error('批量自动创建飞书应用需要先完成「渠道认证（开放平台登录）」，认证一次即可连续创建全队成员')
      }
    }

    const now = Date.now()
    const jobId = `team-${randomUUID()}`
    const bindChatId = input.bindChatId?.trim() || undefined
    const state: InternalTeamJobState = {
      jobId,
      ...(template ? { templateId: template.id } : {}),
      teamName,
      status: 'running',
      stepMessage: `正在初始化「${teamName}」（共 ${normalizedMembers.length} 位成员）…`,
      ...(bindChatId ? { bindChatId } : {}),
      collabConfigured: false,
      syncedBotIds: [],
      members: normalizedMembers.map((m) => ({
        roleKey: m.roleKey,
        mode: m.mode,
        name: m.name,
        roleName: m.roleName ?? m.name,
        roleSummary: m.roleSummary,
        isCoordinator: Boolean(m.isCoordinator),
        status: 'pending',
        stepMessage: m.mode === 'existing' ? '等待复用已有伙伴…' : '等待创建飞书应用…',
        ...(m.existingBotId ? { botId: m.existingBotId } : {}),
      })),
      createdAtMs: now,
      updatedAtMs: now,
    }
    this.putJob(state)

    void this.runTeamCreation(state, input, normalizedMembers, template)
    return toPublicView(state)
  }

  private putJob(state: InternalTeamJobState): void {
    this.jobs.set(state.jobId, state)
    while (this.jobs.size > MAX_TEAM_JOBS) {
      const oldest = this.jobs.keys().next().value
      if (!oldest) break
      this.jobs.delete(oldest)
    }
  }

  private normalizeMemberInputs(
    input: CreateCollabTeamInput,
    template: CollabTeamTemplate | undefined,
  ): CreateCollabTeamMemberInput[] {
    const seenExistingIds = new Set<string>()
    let hasCoordinator = false
    const result = input.members.map((raw, idx) => {
      const tplRole = template?.roles.find((r) => r.key === raw.roleKey) ?? template?.roles[idx]
      const mode: CollabTeamMemberMode = raw.mode === 'existing' ? 'existing' : 'auto_create'
      const existingBotId = mode === 'existing' ? raw.existingBotId?.trim() || '' : ''
      if (mode === 'existing') {
        if (!existingBotId) {
          throw new Error(`第 ${idx + 1} 位成员选择了「复用已有伙伴」，但未指定伙伴 ID`)
        }
        if (seenExistingIds.has(existingBotId)) {
          throw new Error(`已有伙伴 "${existingBotId}" 不能在同一小队中重复指派多个角色`)
        }
        const existingBot = this.host.store.getBot(existingBotId)
        if (!existingBot) {
          throw new Error(`未找到已有伙伴 "${existingBotId}"`)
        }
        seenExistingIds.add(existingBotId)
      }

      const existingBot = existingBotId ? this.host.store.getBot(existingBotId) : undefined
      const fallbackName = tplRole
        ? formatTeamMemberName(input.teamName, tplRole.nameSuffix)
        : `${input.teamName.trim() || 'Team'} · 成员 ${idx + 1}`
      const name = raw.name?.trim() || existingBot?.name || fallbackName
      const isCoordinator = raw.isCoordinator === true && !hasCoordinator
      if (isCoordinator) hasCoordinator = true

      return {
        roleKey: raw.roleKey?.trim() || tplRole?.key || `role_${idx + 1}`,
        mode,
        ...(existingBotId ? { existingBotId } : {}),
        name,
        description: (raw.description ?? tplRole?.description ?? '').trim(),
        roleName: (raw.roleName ?? tplRole?.roleName ?? name).trim(),
        roleSummary: (raw.roleSummary ?? tplRole?.roleSummary ?? '').trim().slice(0, 120),
        systemPrompt: (raw.systemPrompt ?? tplRole?.systemPrompt ?? '').trim(),
        isCoordinator,
        applyRoleToExisting: raw.applyRoleToExisting !== false,
        ...(raw.agentPreset?.trim() ? { agentPreset: raw.agentPreset.trim() } : {}),
        ...(raw.runtimeProfileId?.trim() ? { runtimeProfileId: raw.runtimeProfileId.trim() } : {}),
        ...(raw.model?.trim() ? { model: raw.model.trim() } : {}),
        ...(raw.reasoningEffort?.trim() ? { reasoningEffort: raw.reasoningEffort.trim() } : {}),
      }
    })

    if (!hasCoordinator && result.length > 0) {
      result[0] = { ...result[0]!, isCoordinator: true }
    }
    return result
  }

  private updateMember(
    state: InternalTeamJobState,
    index: number,
    patch: Partial<CollabTeamMemberJobView>,
  ): void {
    const prev = state.members[index]
    if (!prev) return
    state.members[index] = { ...prev, ...patch }
    state.updatedAtMs = Date.now()
  }

  private async runTeamCreation(
    state: InternalTeamJobState,
    input: CreateCollabTeamInput,
    members: readonly CreateCollabTeamMemberInput[],
    template: CollabTeamTemplate | undefined,
  ): Promise<void> {
    const readyBotIds: string[] = []
    const memberByBotId = new Map<string, CreateCollabTeamMemberInput>()

    for (let i = 0; i < members.length; i += 1) {
      if (this.disposed) return
      const m = members[i]!
      state.stepMessage = `正在配置成员 ${i + 1}/${members.length}：${m.name}…`
      state.updatedAtMs = Date.now()

      if (m.mode === 'existing' && m.existingBotId) {
        try {
          this.updateMember(state, i, { status: 'creating', stepMessage: '正在复用并更新角色设定…' })
          const existing = this.host.store.getBot(m.existingBotId)
          if (!existing) {
            throw new Error(`未找到已有伙伴 "${m.existingBotId}"`)
          }
          if (this.disposed) return
          if (m.applyRoleToExisting !== false && (m.roleName || m.systemPrompt)) {
            this.host.store.upsertBot({
              ...existing,
              role: {
                enabled: true,
                name: m.roleName || existing.role.name || m.name,
                systemPrompt: m.systemPrompt || existing.role.systemPrompt,
              },
            })
          }
          this.updateMember(state, i, {
            status: 'ready',
            stepMessage: '已复用现有伙伴',
            botId: existing.id,
            larkAppId: existing.larkAppId,
          })
          readyBotIds.push(existing.id)
          memberByBotId.set(existing.id, m)
        } catch (err) {
          if (this.disposed) return
          this.updateMember(state, i, {
            status: 'failed',
            stepMessage: '复用失败',
            error: err instanceof Error ? err.message : String(err),
          })
        }
        continue
      }

      try {
        this.updateMember(state, i, { status: 'creating', stepMessage: '正在创建飞书应用与权限…' })
        const created = await this.autoCreateSingleMember(state, i, input, m)
        if (this.disposed || !created) return
        this.updateMember(state, i, {
          status: 'ready',
          stepMessage: '已创建并启动连接',
          ...(created.createdBotId ? { botId: created.createdBotId } : {}),
          ...(created.larkAppId ? { larkAppId: created.larkAppId } : {}),
        })
        if (created.createdBotId) {
          readyBotIds.push(created.createdBotId)
          memberByBotId.set(created.createdBotId, m)
        }
      } catch (err) {
        if (this.disposed) return
        this.updateMember(state, i, {
          status: 'failed',
          stepMessage: '创建失败',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (this.disposed) return

    const failedCount = state.members.filter((m) => m.status === 'failed').length
    const readyCount = state.members.filter((m) => m.status === 'ready').length

    // Optionally bind mutual collab configuration on an existing group chat when requested.
    if (state.bindChatId && readyBotIds.length >= 2) {
      try {
        state.stepMessage = '正在写入小队互信协作配置…'
        state.updatedAtMs = Date.now()
        const synced = await this.applyTeamCollabToChat(
          state.bindChatId,
          readyBotIds,
          memberByBotId,
          clampInt(input.maxHops, 1, 10, template?.defaultMaxHops ?? 4),
          clampInt(input.multiMentionWaitSec, 3, 20, template?.defaultMultiMentionWaitSec ?? 8),
        )
        if (this.disposed) return
        state.collabConfigured = synced.length > 0
        state.syncedBotIds = synced
      } catch (err) {
        if (this.disposed) return
        state.error = `成员已创建，但写入群协作配置失败：${err instanceof Error ? err.message : String(err)}`
      }
    }

    if (this.disposed) return

    if (failedCount === 0 && !state.error) {
      state.status = 'succeeded'
      state.stepMessage = state.collabConfigured
        ? `全部 ${readyCount} 位小队成员已就绪，并已写入本群多智能体协作配置`
        : `全部 ${readyCount} 位小队成员已就绪，拉入同一飞书群并同步后即可启用协作`
    } else if (readyCount > 0) {
      state.status = 'partial_failed'
      state.stepMessage =
        failedCount > 0
          ? `已完成 ${readyCount}/${members.length} 位成员，${failedCount} 位创建失败`
          : `全部 ${readyCount} 位小队成员已创建，但群协作配置绑定失败`
    } else {
      state.status = 'failed'
      state.stepMessage = '小队创建失败，请检查开放平台认证状态后重试'
      state.error = state.error || state.members[0]?.error || '所有成员均创建失败'
    }
    state.updatedAtMs = Date.now()
  }

  private async autoCreateSingleMember(
    state: InternalTeamJobState,
    index: number,
    input: CreateCollabTeamInput,
    member: CreateCollabTeamMemberInput,
  ): Promise<LarkQrJobView | undefined> {
    if (this.disposed) return undefined
    const rawBody: Record<string, unknown> = {
      mode: 'open_platform',
      name: member.name,
      description: member.description || member.roleSummary,
      ...(input.defaultWorkingDir?.trim()
        ? { defaultWorkingDir: input.defaultWorkingDir.trim() }
        : {}),
      ...(input.workspaceName?.trim() ? { workspaceName: input.workspaceName.trim() } : {}),
      ...(member.agentPreset || input.agentPreset
        ? { agentPreset: member.agentPreset || input.agentPreset }
        : {}),
      ...(member.runtimeProfileId || input.runtimeProfileId
        ? { runtimeProfileId: member.runtimeProfileId || input.runtimeProfileId }
        : {}),
      ...(member.model || input.model ? { model: member.model || input.model } : {}),
      ...(member.reasoningEffort || input.reasoningEffort
        ? { reasoningEffort: member.reasoningEffort || input.reasoningEffort }
        : {}),
      ...(member.roleName || member.systemPrompt
        ? {
            role: {
              enabled: true,
              name: member.roleName || member.name,
              systemPrompt: member.systemPrompt || '',
            },
          }
        : {}),
    }

    const job = await this.host.connections.startAutoCreateBot(rawBody)
    if (this.disposed) return undefined
    this.updateMember(state, index, {
      qrJobId: job.jobId,
      stepMessage: job.stepMessage || '正在自动创建飞书应用…',
    })

    const pollMs = this.host.pollIntervalMs ?? MEMBER_JOB_POLL_INTERVAL_MS
    const deadline = Date.now() + (this.host.memberTimeoutMs ?? MEMBER_JOB_TIMEOUT_MS)

    while (!this.disposed && Date.now() < deadline) {
      const latest = this.host.platform.getJob(job.jobId)
      if (!latest) {
        throw new Error('创建任务状态丢失')
      }
      if (latest.stepMessage) {
        this.updateMember(state, index, { stepMessage: latest.stepMessage })
      }
      if (latest.status === 'succeeded') {
        return latest
      }
      if (latest.status === 'failed' || latest.status === 'expired') {
        throw new Error(latest.error || latest.stepMessage || '飞书应用创建失败')
      }
      if (latest.status === 'waiting_scan') {
        throw new Error('飞书开放平台登录已失效，请重新完成「渠道认证」后再试')
      }
      await sleepWithSignal(pollMs, this.disposeController.signal)
    }

    if (this.disposed) return undefined
    throw new Error('创建单个飞书应用超时')
  }

  private async applyTeamCollabToChat(
    chatId: string,
    botIds: readonly string[],
    memberByBotId: ReadonlyMap<string, CreateCollabTeamMemberInput>,
    maxHops: number,
    multiMentionWaitSec: number,
  ): Promise<string[]> {
    if (this.disposed) return []
    const statuses = new Map(this.host.connections.listBotStatuses().map((s) => [s.botId, s]))
    const coordinatorBotId =
      botIds.find((id) => memberByBotId.get(id)?.isCoordinator) ?? botIds[0]!
    const primaryBotId = coordinatorBotId
    const primaryBot = this.host.store.getBot(primaryBotId)
    if (!primaryBot) return []

    const primaryStatus = statuses.get(primaryBotId)
    const primaryOpenId = primaryStatus?.botOpenId?.trim() || ''

    const primaryExistingGroup = this.host.store.getGroup(primaryBotId, chatId)
    const primaryExistingPeers = primaryExistingGroup?.collab?.peers ?? []
    const primaryMembers =
      typeof this.host.connections.listGroupMembers === 'function'
        ? (await withTimeout(
            this.host.connections
              .listGroupMembers(primaryBotId, chatId, { includeAvatars: false })
              .catch(() => []),
            GROUP_MEMBERS_FETCH_TIMEOUT_MS,
          )) ?? []
        : []
    if (this.disposed) return []
    const primaryBotMembers = primaryMembers.filter((m) => m.memberType === 'bot')

    const peers: CollabPeerEntry[] = []
    const unresolvedNames: string[] = []
    for (const botId of botIds) {
      if (botId === primaryBotId) continue
      const bot = this.host.store.getBot(botId)
      if (!bot) continue
      const member = memberByBotId.get(botId)
      const resolvedOpenId = resolveMemberOpenIdInPrimaryApp(
        bot,
        primaryBotMembers,
        primaryExistingPeers,
      )
      if (!resolvedOpenId) {
        unresolvedNames.push(bot.name)
        continue
      }
      peers.push({
        openId: resolvedOpenId,
        name: bot.name,
        larkAppId: bot.larkAppId,
        localBotId: bot.id,
        roleSummary: member?.roleSummary ?? '',
        allowHandoff: true,
        allowAsk: true,
      })
    }

    if (unresolvedNames.length > 0) {
      throw new Error(
        `无法在主控应用视角下解析群成员 open_id（${unresolvedNames.join('、')}），请先将全部小队成员拉入目标飞书群后再同步协作`,
      )
    }
    if (this.disposed) return []

    const primaryCollab: GroupCollabConfig = {
      enabled: true,
      coordinatorOpenId: primaryOpenId,
      maxHops,
      multiMentionWaitSec,
      peers,
    }
    this.host.store.upsertGroup({
      ...(primaryExistingGroup ?? {}),
      botId: primaryBotId,
      chatId,
      enabled: primaryExistingGroup?.enabled ?? true,
      collab: primaryCollab,
    })
    await this.host.syncGroupWorkspace(primaryBotId, chatId).catch(() => {})
    if (this.disposed) return []

    const syncedPeers = await this.host.peerCollab.syncLocalPeerGroupConfigs(
      primaryBotId,
      chatId,
      primaryCollab,
    )
    if (this.disposed) return []
    for (const peerBotId of syncedPeers) {
      if (this.disposed) return []
      await this.host.syncGroupWorkspace(peerBotId, chatId).catch(() => {})
    }
    return [primaryBotId, ...syncedPeers]
  }
}
