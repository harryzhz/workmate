import { randomUUID } from 'node:crypto'
import {
  CollabTeamConfigSchema,
  formatTeamMemberName,
  getCollabTeamTemplate,
  listCollabTeamTemplates,
  type CollabTeamTemplate,
  type LarkPlatformManager,
  type LarkQrJobView,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { LarkBridgeStore } from '../store.js'
import type { PeerCollabService } from './collab-service.js'
import { CollabTeamService } from './team-service.js'

const MAX_TEAM_JOBS = 50
const MEMBER_JOB_POLL_INTERVAL_MS = 450
const MEMBER_JOB_TIMEOUT_MS = 3 * 60_000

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
  readonly adminCliControlEnabled?: boolean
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
  readonly teamId?: string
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
  teamId?: string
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
  readonly teamService?: CollabTeamService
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
    ...(state.teamId ? { teamId: state.teamId } : {}),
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

    // Reject invalid limits before creating applications or changing any existing member.
    const maxHops = CollabTeamConfigSchema.shape.maxHops.parse(
      input.maxHops === undefined ? template?.defaultMaxHops : input.maxHops,
    )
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

    void this.runTeamCreation(state, { ...input, maxHops }, normalizedMembers, template)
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
        applyRoleToExisting: raw.applyRoleToExisting === true,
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
          this.updateMember(state, i, { status: 'creating', stepMessage: '正在复用已有伙伴…' })
          const existing = this.host.store.getBot(m.existingBotId)
          if (!existing) {
            throw new Error(`未找到已有伙伴 "${m.existingBotId}"`)
          }
          if (this.disposed) return
          // Never overwrite existing bot's global `bot.role` unless explicitly requested.
          if (m.applyRoleToExisting === true && (m.roleName || m.systemPrompt)) {
            this.host.store.upsertBot(
              {
                ...existing,
                role: {
                  enabled: true,
                  name: m.roleName || existing.role.name || m.name,
                  systemPrompt: m.systemPrompt || existing.role.systemPrompt,
                },
              },
              { preserveUninitializedAdmins: true },
            )
          }
          this.updateMember(state, i, {
            status: 'ready',
            stepMessage: '已复用现有伙伴（保留全局人设）',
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

    // Persist the collaboration team entity (SSOT) once >= 2 members are ready.
    const teamService =
      this.host.teamService ??
      new CollabTeamService({
        store: this.host.store,
        connections: this.host.connections,
        syncGroupWorkspace: this.host.syncGroupWorkspace,
      })

    if (readyBotIds.length >= 2) {
      try {
        state.stepMessage = '正在保存持久化协作小队…'
        state.updatedAtMs = Date.now()
        const multiMentionWaitSec = clampInt(
          input.multiMentionWaitSec,
          3,
          20,
          template?.defaultMultiMentionWaitSec ?? 8,
        )
        const coordinatorBotId =
          readyBotIds.find((id) => memberByBotId.get(id)?.isCoordinator) ?? readyBotIds[0]!
        let coordinatorMemberId = ''
        const teamMembers = readyBotIds.map((botId, idx) => {
          const m = memberByBotId.get(botId)
          const bot = this.host.store.getBot(botId)
          const memberId = `tm_${(m?.roleKey || `m${idx + 1}`).replace(/[^a-zA-Z0-9_-]+/g, '_')}_${idx + 1}`
          if (botId === coordinatorBotId) coordinatorMemberId = memberId
          const hasRuntimeOverride = Boolean(
            m?.agentPreset || m?.runtimeProfileId || m?.model || m?.reasoningEffort,
          )
          return {
            memberId,
            botId,
            roleName: m?.roleName?.trim() || bot?.name || botId,
            roleSummary: m?.roleSummary?.trim() ?? '',
            // Auto-created bots already receive the template prompt on `bot.role`; use `override`
            // in the team slot so the prompt appears once cleanly under Team Role while remaining
            // editable in the team control plane. Reused bots keep their global `bot.role` via `append`.
            roleInheritanceMode: m?.mode === 'existing' ? ('append' as const) : ('override' as const),
            rolePrompt: m?.systemPrompt ?? '',
            runtimeOverride: hasRuntimeOverride
              ? {
                  ...(m?.agentPreset ? { agentPreset: m.agentPreset } : {}),
                  ...(m?.runtimeProfileId ? { runtimeProfileId: m.runtimeProfileId } : {}),
                  ...(m?.model ? { model: m.model } : {}),
                  ...(m?.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
                }
              : null,
            allowHandoff: true,
            allowAsk: true,
          }
        })

        const createdTeam = teamService.createTeam({
          name: state.teamName,
          description: template?.summary ?? '',
          defaultWorkingDir: input.defaultWorkingDir?.trim() ?? '',
          defaultWorkspaceName: input.workspaceName?.trim() ?? '',
          sharedPrompt: '',
          coordinatorMemberId,
          maxHops: input.maxHops,
          multiMentionWaitSec,
          members: teamMembers,
        })
        if (this.disposed) return
        state.teamId = createdTeam.id

        if (state.bindChatId) {
          state.stepMessage = '正在将协作小队绑定到目标群聊…'
          state.updatedAtMs = Date.now()
          await teamService.upsertGroupBinding(createdTeam.id, state.bindChatId, {
            enabled: true,
            multiMentionWaitSec,
          })
          if (this.disposed) return
          state.collabConfigured = true
          state.syncedBotIds = [...readyBotIds]
        }
      } catch (err) {
        if (this.disposed) return
        state.error = `成员已就绪，但保存或绑定协作小队失败：${err instanceof Error ? err.message : String(err)}`
      }
    }

    if (this.disposed) return

    if (failedCount === 0 && !state.error) {
      state.status = 'succeeded'
      state.stepMessage = state.collabConfigured
        ? `全部 ${readyCount} 位小队成员已就绪，已创建持久化协作小队并绑定本群`
        : `全部 ${readyCount} 位小队成员已就绪并已保存为持久化协作小队，可随时绑定到任意群聊`
    } else if (readyCount > 0) {
      state.status = 'partial_failed'
      state.stepMessage =
        failedCount > 0
          ? `已完成 ${readyCount}/${members.length} 位成员，${failedCount} 位创建失败`
          : `全部 ${readyCount} 位小队成员已就绪，但小队保存或群绑定失败`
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
      ...(typeof input.adminCliControlEnabled === 'boolean'
        ? { adminCliControlEnabled: input.adminCliControlEnabled }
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
}
