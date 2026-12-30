import type {
  ApprovalDecision,
  AskUserAnswerItem,
  AuditEvent,
  AuthStatusPayload,
  AutoCreateBotInput,
  BaselineEventSyncResult,
  BotConfig,
  BotRecord,
  CardCallbackStatus,
  CatalogModelItem,
  ChatMemberItem,
  ChatTopicView,
  CockpitPayload,
  CollabTaskDetail,
  CollabTaskListPayload,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamJobView,
  CollabTeamPreviewResult,
  CollabTeamTemplate,
  CreateCollabTeamInput,
  DirectoryBrowseResult,
  DreamRunState,
  DreamSession,
  ExposedRuntimePreset,
  GeneratePromptRequest,
  GeneratePromptResponse,
  GroupCollabCandidate,
  GroupConfig,
  GroupView,
  IdentityMemberSummary,
  ImportExistingBotInput,
  ListenerTemplate,
  MemoryConfidence,
  MemoryEntry,
  MemoryScope,
  MemoryStatus,
  MemoryType,
  ModelGroup,
  ObservabilityPayload,
  ObservabilityWindow,
  OpenPlatformAppsPayload,
  ManagedPluginId,
  PendingToolApprovalView,
  PendingUserQuestionView,
  PluginUpdateOperation,
  PluginUpdatesOverview,
  QrJobView,
  ReminderItem,
  ResolvedToolApprovalView,
  ResolvedUserQuestionView,
  RuntimeCatalogPayload,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  RuntimeProfileInput,
  RuntimeProfileSummary,
  ScheduleBinding,
  ScheduleHistoryPage,
  ScheduleTimingInput,
  ScheduleView,
  SessionBinding,
  SessionPreviewPayload,
  TaskQuery,
  TasksPayload,
  TopicBoardSyncResponse,
  TopicChatTabSyncResponse,
  TopicStatus,
  TopicsListPayload,
  TriageSession,
  UpsertCollabTeamBindingPayload,
  UpsertCollabTeamPayload,
  UserSearchHit,
} from './types.js'

const API_BASE = '/api/workmate'
const RPC_CHANNEL = '/api'
const RPC_ENDPOINT = 'workmate-rpc'

export interface BridgeConnectionRpcLike {
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly message?: string; readonly code?: string } }
  >
}

let activeConnectionRpc: BridgeConnectionRpcLike | undefined

/**
 * Bind DSH's transport-independent `ctx.connection.rpc` carrier so all UI requests
 * work identically across DSH Web, Electron Desktop (`file://` + `__DSH_TRANSPORT__`),
 * and in-process carriers. Pass `undefined` on plugin dispose to detach.
 */
export function configureBridgeTransport(
  rpc: BridgeConnectionRpcLike | undefined,
  expectedCurrent?: BridgeConnectionRpcLike,
): void {
  if (rpc === undefined && expectedCurrent !== undefined && activeConnectionRpc !== expectedCurrent) {
    return
  }
  activeConnectionRpc = rpc
}

const READ_RETRY_DELAY_MS = 120
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504])
const TRANSIENT_RPC_HTTP_RE = /\bHTTP\s+(502|503|504)\b/i
const TRANSIENT_TRANSPORT_ERROR_RE =
  /failed to fetch|networkerror|load failed|fetch failed|connection reset|econnreset|socket hang up|err_network/i

class TransientTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransientTransportError'
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

function isTransientTransportError(err: unknown): boolean {
  if (err instanceof TransientTransportError) return true
  if (isAbortError(err)) return false
  if (!(err instanceof Error)) return false
  return (
    TRANSIENT_RPC_HTTP_RE.test(err.message) ||
    TRANSIENT_TRANSPORT_ERROR_RE.test(err.message)
  )
}

function waitForRetryDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function sendOnce<T>(
  method: string,
  path: string,
  parsedBody: unknown,
  init?: RequestInit,
): Promise<T> {
  if (activeConnectionRpc) {
    let rpcResult: Awaited<ReturnType<BridgeConnectionRpcLike['call']>>
    try {
      rpcResult = await activeConnectionRpc.call(
        RPC_CHANNEL,
        RPC_ENDPOINT,
        {
          method,
          path,
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
        },
        init?.signal ?? undefined,
      )
    } catch (err) {
      if (isTransientTransportError(err)) {
        throw new TransientTransportError(err instanceof Error ? err.message : String(err))
      }
      throw err
    }
    if (!rpcResult.ok) {
      throw new Error(rpcResult.error?.message || rpcResult.error?.code || 'RPC request failed')
    }
    const data = rpcResult.value as T & { ok?: boolean; error?: string; code?: string }
    if (data && typeof data === 'object' && data.ok === false) {
      const err = new Error(data.error || 'Request failed') as Error & { code?: string }
      if (data.code) err.code = data.code
      throw err
    }
    return data
  }

  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch (err) {
    if (isTransientTransportError(err)) {
      throw new TransientTransportError(err instanceof Error ? err.message : String(err))
    }
    throw err
  }
  if (TRANSIENT_HTTP_STATUSES.has(res.status)) {
    throw new TransientTransportError(`HTTP ${res.status}`)
  }
  let data: (T & { ok?: boolean; error?: string; code?: string }) | undefined
  try {
    data = (await res.json()) as T & { ok?: boolean; error?: string; code?: string }
  } catch (err) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    throw err
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `HTTP ${res.status}`) as Error & { code?: string }
    if (data.code) err.code = data.code
    throw err
  }
  return data
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const parsedBody =
    typeof init?.body === 'string' && init.body.length > 0 ? (JSON.parse(init.body) as unknown) : undefined
  // WorkMate RPC tunnels GET reads over HTTP POST, so reverse proxies will not
  // automatically retry a stale keep-alive reset (HTTP 502). Retry idempotent
  // reads once transparently before surfacing a transient transport error.
  const maxAttempts = method === 'GET' || method === 'HEAD' ? 2 : 1
  const signal = init?.signal ?? undefined

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await sendOnce<T>(method, path, parsedBody, init)
    } catch (err) {
      const canRetry =
        attempt + 1 < maxAttempts &&
        err instanceof TransientTransportError &&
        !signal?.aborted
      if (!canRetry) throw err
      const slept = await waitForRetryDelay(READ_RETRY_DELAY_MS, signal)
      if (!slept) throw err
    }
  }
  throw new Error('Request failed')
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const put = <T>(path: string, body: unknown) => request<T>(path, { method: 'PUT', body: JSON.stringify(body) })
const patch = <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', body: JSON.stringify(body) })
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' })
const seg = encodeURIComponent

/** Typed client for the bridge's authenticated HTTP API. */
export const bridgeApi = {
  cockpit: () => request<CockpitPayload>('/cockpit?includePending=0'),
  approvals: () =>
    request<{ pending: PendingToolApprovalView[]; recent: ResolvedToolApprovalView[] }>('/approvals'),
  decideApproval: (approvalId: string, decision: ApprovalDecision) =>
    post<{ ok: boolean; item?: ResolvedToolApprovalView; pending: PendingToolApprovalView[] }>(
      `/approvals/${seg(approvalId)}/decide`,
      { decision },
    ),
  questions: () =>
    request<{ pending: PendingUserQuestionView[]; recent: ResolvedUserQuestionView[] }>('/questions'),
  answerQuestion: (
    questionId: string,
    payload: { skip?: boolean; answers?: AskUserAnswerItem[] },
  ) =>
    post<{ ok: boolean; item?: ResolvedUserQuestionView; pending: PendingUserQuestionView[] }>(
      `/questions/${seg(questionId)}/answer`,
      payload,
    ),
  bots: async () => (await request<{ bots: BotRecord[] }>('/bots')).bots,
  groups: async () => (await request<{ groups: GroupView[] }>('/groups')).groups,
  bindings: async () => (await request<{ bindings: SessionBinding[] }>('/bindings')).bindings,
  sessionsOverview: async () => {
    const res = await request<{
      bindings: SessionBinding[]
      dreamSessions?: DreamSession[]
      triageSessions?: TriageSession[]
    }>('/bindings')
    return {
      bindings: res.bindings ?? [],
      dreamSessions: res.dreamSessions ?? [],
      triageSessions: res.triageSessions ?? [],
    }
  },
  dreamSessions: async (botId?: string) => {
    const suffix = botId?.trim() ? `?botId=${seg(botId.trim())}` : ''
    return (await request<{ dreamSessions?: DreamSession[] }>(`/dream-sessions${suffix}`)).dreamSessions ?? []
  },
  appsAnswer: (session: string, seq: number, body: object, signal: AbortSignal) =>
    request<import('@workmate/apps').AppsResponse>(`/sessions/${seg(session)}/apps/${seq}`,
      { method: 'POST', body: JSON.stringify(body), signal }),
  appsScope: async (sessionId: string, signal: AbortSignal) =>
    request<import('./apps/access.js').AppsAccess>(`/sessions/${seg(sessionId)}/apps`, { signal }),
  sessionPreview: async (
    sessionId: string,
    opts?: { maxEvents?: number; signal?: AbortSignal },
  ) => {
    const qs = new URLSearchParams()
    if (opts?.maxEvents) qs.set('maxEvents', String(opts.maxEvents))
    const suffix = qs.toString()
    const res = await request<{ preview: SessionPreviewPayload }>(
      `/sessions/${seg(sessionId)}/preview${suffix ? `?${suffix}` : ''}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    )
    return res.preview
  },
  batchSessionPreview: async (
    sessionIds: readonly string[],
    opts?: { maxEvents?: number; signal?: AbortSignal },
  ): Promise<Record<string, SessionPreviewPayload>> => {
    const cleaned = [...new Set(sessionIds.map((s) => s.trim()).filter(Boolean))]
    if (cleaned.length === 0) return {}
    const res = await request<{ previews?: Record<string, SessionPreviewPayload> }>(
      '/sessions/batch-preview',
      {
        method: 'POST',
        body: JSON.stringify({
          sessionIds: cleaned,
          ...(opts?.maxEvents ? { maxEvents: opts.maxEvents } : {}),
        }),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    )
    return res.previews ?? {}
  },
  collabTasks: async (params?: {
    botId?: string
    teamId?: string
    chatId?: string
    status?: 'active' | 'all'
    window?: ObservabilityWindow
    q?: string
    limit?: number
    signal?: AbortSignal
  }): Promise<CollabTaskListPayload> => {
    const qs = new URLSearchParams()
    if (params?.botId?.trim()) qs.set('botId', params.botId.trim())
    if (params?.teamId?.trim()) qs.set('teamId', params.teamId.trim())
    if (params?.chatId?.trim()) qs.set('chatId', params.chatId.trim())
    if (params?.status) qs.set('status', params.status)
    if (params?.window) qs.set('window', params.window)
    if (params?.q?.trim()) qs.set('q', params.q.trim())
    if (params?.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    const res = await request<{ tasks?: CollabTaskListPayload['tasks']; total?: number }>(
      `/collab/tasks${suffix ? `?${suffix}` : ''}`,
      params?.signal ? { signal: params.signal } : undefined,
    )
    const tasks = res.tasks ?? []
    return { tasks, total: res.total ?? tasks.length }
  },
  collabTaskDetail: async (
    taskKey: string,
    opts?: { signal?: AbortSignal },
  ): Promise<CollabTaskDetail> => {
    const res = await request<{ task: CollabTaskDetail }>(
      `/collab/tasks/${seg(taskKey)}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    )
    return res.task
  },
  deleteDreamSession: (sessionId: string) => del(`/dream-sessions/${seg(sessionId)}`),
  deleteTriageSession: (sessionId: string) => del(`/triage-sessions/${seg(sessionId)}`),
  clearTriageSessions: () => del('/triage-sessions'),
  events: async (limit = 120) => (await request<{ events: AuditEvent[] }>(`/events?limit=${limit}`)).events,
  runtimes: async () => (await request<{ runtimes: RuntimeOption[] }>('/runtimes')).runtimes,
  runtimeCatalog: async (): Promise<RuntimeCatalogPayload> => {
    const res = await request<{
      runtimes?: RuntimeOption[]
      exposedPresets?: ExposedRuntimePreset[]
      concurrency?: RuntimeConcurrencyConfig
    }>('/runtimes')
    return {
      runtimes: res.runtimes ?? [],
      exposedPresets: res.exposedPresets ?? [],
      ...(res.concurrency ? { concurrency: res.concurrency } : {}),
    }
  },
  setRuntimeConcurrency: async (input: {
    runtimeId: string
    profileId?: string
    maxConcurrent: number | null
  }) =>
    put<{ runtimeKey: string; concurrency: RuntimeConcurrencyConfig }>('/runtimes/concurrency', {
      runtimeId: input.runtimeId,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      maxConcurrent: input.maxConcurrent,
    }),
  models: async () => (await request<{ groups: ModelGroup[] }>('/models')).groups,
  profileModels: async (runtimeId: string, profileId?: string, refresh = false) => {
    const params = new URLSearchParams({ runtimeId })
    if (profileId) params.set('profileId', profileId)
    if (refresh) params.set('refresh', '1')
    return (await request<{ models?: CatalogModelItem[] }>(`/models?${params.toString()}`)).models ?? []
  },
  runtimeProfiles: async (runtimeId?: string) =>
    (
      await request<{ profiles?: RuntimeProfileSummary[] }>(
        `/runtime-profiles${runtimeId ? `?runtimeId=${seg(runtimeId)}` : ''}`,
      )
    ).profiles ?? [],
  createRuntimeProfile: async (input: RuntimeProfileInput) =>
    (await post<{ profile: RuntimeProfileSummary }>('/runtime-profiles', input)).profile,
  updateRuntimeProfile: async (runtimeId: string, profileId: string, input: RuntimeProfileInput) =>
    (
      await put<{ profile: RuntimeProfileSummary }>(
        `/runtime-profiles/${seg(runtimeId)}/${seg(profileId)}`,
        input,
      )
    ).profile,
  deleteRuntimeProfile: (runtimeId: string, profileId: string) =>
    del(`/runtime-profiles/${seg(runtimeId)}/${seg(profileId)}`),
  probeRuntimeProfile: async (runtimeId: string, profileId?: string) =>
    (
      await post<{ models?: CatalogModelItem[] }>(
        `/runtime-profiles/${seg(runtimeId)}/${seg(profileId || '_default')}/probe`,
      )
    ).models ?? [],
  listenerTemplates: async () => (await request<{ templates: ListenerTemplate[] }>('/listener-templates')).templates,
  resetListenerTemplates: async () => (await post<{ templates: ListenerTemplate[] }>('/listener-templates')).templates,
  generatePrompt: (input: GeneratePromptRequest, signal?: AbortSignal) =>
    request<GeneratePromptResponse>('/generate-prompt', {
      method: 'POST',
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  authStatus: (force = false) =>
    request<AuthStatusPayload>(force ? '/auth/status?refresh=1' : '/auth/status'),
  startOpenPlatformLogin: async () => (await post<{ job: QrJobView }>('/auth/open-platform/login')).job,
  logoutOpenPlatform: () => post('/auth/open-platform/logout'),
  openPlatformApps: () => request<OpenPlatformAppsPayload>('/auth/open-platform/apps'),
  startUserAuthLogin: async (botId: string) => (await post<{ job: QrJobView }>(`/auth/user/${seg(botId)}/login`)).job,
  revokeUserAuth: (botId: string) => del(`/auth/user/${seg(botId)}`),
  pollAuthJob: async (jobId: string) => (await request<{ job: QrJobView }>(`/auth/jobs/${seg(jobId)}`)).job,

  createBot: (bot: BotConfig) => post<{ bot: BotConfig; platformSync?: { synced: boolean; message?: string } }>('/bots', bot),
  autoCreateBot: async (input: AutoCreateBotInput) => (await post<{ job: QrJobView }>('/bots/auto-create', input)).job,
  importExistingBot: (input: ImportExistingBotInput) =>
    post<{ bot: BotConfig; eventSync?: BaselineEventSyncResult }>('/bots/import-existing', input),
  updateBot: (id: string, bot: BotConfig) =>
    put<{ bot: BotConfig; platformSync?: { synced: boolean; message?: string } }>(`/bots/${seg(id)}`, bot),
  toggleBot: (id: string) => post(`/bots/${seg(id)}/toggle`),
  reconnectBot: (id: string) => post(`/bots/${seg(id)}/reconnect`),
  syncBotProfile: (id: string) =>
    post<{
      profile: {
        openId?: string
        name?: string
        avatarUrl?: string
        description?: string
        creatorOpenId?: string
        cardCallback?: CardCallbackStatus
      }
    }>(`/bots/${seg(id)}/sync-profile`),
  syncBotEvents: (id: string, input?: { callbacksOnly?: boolean }) =>
    post<{
      result: BaselineEventSyncResult
      cardCallback?: CardCallbackStatus
      bot: BotRecord
    }>(`/bots/${seg(id)}/sync-events`, input ?? {}),
  uploadBotAvatar: (id: string, input: { dataBase64: string; fileName?: string }) =>
    post<{ avatarUrl: string; bot: BotConfig }>(`/bots/${seg(id)}/avatar`, input),
  deleteBot: (id: string) => del(`/bots/${seg(id)}`),
  syncBotChats: async (id: string) => (await post<{ count: number }>(`/bots/${seg(id)}/sync-chats`)).count,
  runBotDream: async (id: string, force = true, options?: { wait?: boolean }) =>
    (
      await post<{ accepted?: boolean; dreamState: DreamRunState }>(`/bots/${seg(id)}/dream`, {
        force,
        ...(options?.wait ? { wait: true } : {}),
      })
    ).dreamState,
  cancelBotDream: (id: string) =>
    post<{ ok: boolean; cancelled: boolean; dreamState?: DreamRunState }>(
      `/bots/${seg(id)}/dream/cancel`,
    ),
  memories: async (
    params: {
      botId?: string
      scope?: MemoryScope
      scopeId?: string
      status?: MemoryStatus | 'all' | 'history'
      type?: MemoryType
      pinned?: boolean
      tag?: string
      sortBy?: 'priority' | 'recent' | 'recall'
      q?: string
      limit?: number
      offset?: number
      includeSemanticEdges?: boolean
    } = {},
  ) => {
    const qs = new URLSearchParams()
    if (params.botId?.trim()) qs.set('botId', params.botId.trim())
    if (params.scope) qs.set('scope', params.scope)
    if (params.scopeId?.trim()) qs.set('scopeId', params.scopeId.trim())
    if (params.status) qs.set('status', params.status)
    if (params.type) qs.set('type', params.type)
    if (params.pinned !== undefined) qs.set('pinned', params.pinned ? '1' : '0')
    if (params.tag?.trim()) qs.set('tag', params.tag.trim())
    if (params.sortBy) qs.set('sortBy', params.sortBy)
    if (params.q?.trim()) qs.set('q', params.q.trim())
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset && params.offset > 0) qs.set('offset', String(params.offset))
    if (params.includeSemanticEdges) qs.set('includeSemanticEdges', '1')
    const suffix = qs.toString()
    return request<{
      entries: MemoryEntry[]
      semanticEdges?: import('./types.js').MemorySemanticEdge[]
      total?: number
      offset?: number
      limit?: number
      hasMore?: boolean
      markdownPath?: string
    }>(`/memory${suffix ? `?${suffix}` : ''}`)
  },
  memory: async (id: string, options: { includeLineage?: boolean } = {}) => {
    const qs = new URLSearchParams({ recordRecall: '0' })
    if (options.includeLineage) qs.set('includeLineage', '1')
    return request<{
      entry: MemoryEntry
      predecessors?: MemoryEntry[]
      replacementEntry?: MemoryEntry
    }>(`/memory/${seg(id)}?${qs.toString()}`)
  },
  memoryFacets: async (botId?: string) => {
    const qs = new URLSearchParams()
    if (botId?.trim()) qs.set('botId', botId.trim())
    const suffix = qs.toString()
    return request<{ facets: import('./types.js').MemoryFacets; markdownPath?: string }>(
      `/memory/facets${suffix ? `?${suffix}` : ''}`,
    )
  },
  upsertMemory: async (input: {
    id?: string
    botId: string
    scope: MemoryScope
    scopeId?: string
    type: MemoryType
    title: string
    content: string
    tags?: string[]
    confidence?: MemoryConfidence
    pinned?: boolean
  }) => (await post<{ action: 'created' | 'updated'; entry: MemoryEntry }>('/memory', input)).entry,
  updateMemory: async (
    id: string,
    patch: {
      scope?: MemoryScope
      scopeId?: string
      type?: MemoryType
      title?: string
      content?: string
      tags?: string[]
      confidence?: MemoryConfidence
      pinned?: boolean
      status?: MemoryStatus
    },
  ) => (await put<{ entry: MemoryEntry }>(`/memory/${seg(id)}`, patch)).entry,
  supersedeMemory: async (
    id: string,
    input: {
      reason: string
      type?: MemoryType
      scope?: MemoryScope
      scopeId?: string
      title?: string
      content?: string
      tags?: string[]
      confidence?: MemoryConfidence
      pinned?: boolean
    },
  ) =>
    post<{ oldEntry: MemoryEntry; replacementEntry?: MemoryEntry }>(
      `/memory/${seg(id)}/supersede`,
      input,
    ),
  archiveMemory: (id: string, reason?: string) =>
    del(`/memory/${seg(id)}${reason ? `?reason=${seg(reason)}` : ''}`),
  deleteMemory: (id: string) => del(`/memory/${seg(id)}?hard=1`),
  searchUsers: async (botId: string, q: string) =>
    (await request<{ users: UserSearchHit[] }>(`/bots/${seg(botId)}/users/search?q=${seg(q)}`)).users,

  syncAllChats: async () => (await post<{ syncedCount: number }>('/sync-chats')).syncedCount,
  groupMembers: async (botId: string, chatId: string) =>
    (await request<{ members: ChatMemberItem[] }>(`/groups/${seg(botId)}/${seg(chatId)}/members`)).members,
  groupCollabCandidates: async (botId: string, chatId: string) =>
    (
      await request<{ candidates: GroupCollabCandidate[] }>(
        `/groups/${seg(botId)}/${seg(chatId)}/collab/candidates`,
      )
    ).candidates,
  saveGroup: (group: GroupConfig, options?: { syncLocalPeers?: boolean }) =>
    put<{
      group: GroupConfig
      syncedLocalBotIds?: string[]
      listenerTemplates: ListenerTemplate[]
    }>(
      `/groups/${seg(group.botId)}/${seg(group.chatId)}`,
      options?.syncLocalPeers ? { ...group, syncLocalPeers: true } : group,
    ),
  resetGroup: (botId: string, chatId: string) => del(`/groups/${seg(botId)}/${seg(chatId)}`),
  deleteGroup: (botId: string, chatId: string) => del(`/groups/${seg(botId)}/${seg(chatId)}`),

  schedules: () => request<{ available: boolean; schedules: ScheduleView[] }>('/schedules'),
  createSchedule: (input: {
    title: string
    prompt: string
    timing: ScheduleTimingInput
    targetKind?: 'new' | 'new_once'
    cwd?: string
    agentPreset?: string
    binding?: Omit<ScheduleBinding, 'scheduleId'>
  }) => post<{ entry: { id: string } }>('/schedules', input),
  updateScheduleRule: (
    id: string,
    input: {
      title?: string
      prompt?: string
      timing?: ScheduleTimingInput
      targetKind?: 'new' | 'new_once' | 'session'
      sessionId?: string
      cwd?: string
      agentPreset?: string
      active?: boolean
      expectedUpdatedAt?: string | null
    },
  ) => patch<{ entry: { id: string }; ruleSummary: string }>(`/schedules/${seg(id)}/rule`, input),
  deleteScheduleTask: (id: string) => del<{ id: string; deleted: true }>(`/schedules/${seg(id)}/task`),
  clearEndedSchedules: () => post<{ deleted: number }>('/schedules/clear-ended'),
  scheduleHistory: (id: string, opts?: { limit?: number; before?: string }) => {
    const qs = new URLSearchParams()
    if (opts?.limit) qs.set('limit', String(opts.limit))
    if (opts?.before) qs.set('before', opts.before)
    const suffix = qs.toString()
    return request<ScheduleHistoryPage>(`/schedules/${seg(id)}/history${suffix ? `?${suffix}` : ''}`)
  },
  saveSchedule: (id: string, binding: Omit<ScheduleBinding, 'scheduleId'>) => put(`/schedules/${seg(id)}`, binding),
  resetSchedule: (id: string) => del(`/schedules/${seg(id)}`),
  runSchedule: (id: string) => post(`/schedules/${seg(id)}/run`),

  identityConfig: () =>
    request<{ config: { enabled: boolean; allowNonHumanServiceIdentity: boolean; serviceIdentityUnionId?: string } }>(
      '/identity/config',
    ),
  identityMembers: async () =>
    (await request<{ members: IdentityMemberSummary[] }>('/identity/members')).members,

  reminders: async (status: 'active' | 'archived' | 'all' = 'all') =>
    (await request<{ reminders: ReminderItem[] }>(`/reminders?status=${seg(status)}`)).reminders,
  updateReminder: async (
    id: string,
    patch: { title?: string; prompt?: string; reason?: string; at?: string },
  ) => (await put<{ reminder: ReminderItem }>(`/reminders/${seg(id)}`, patch)).reminder,
  approveReminder: async (id: string) =>
    (await post<{ reminder: ReminderItem }>(`/reminders/${seg(id)}/approve`)).reminder,
  cancelReminder: async (id: string) =>
    (await post<{ reminder: ReminderItem }>(`/reminders/${seg(id)}/cancel`)).reminder,
  runReminder: async (id: string) =>
    (await post<{ reminder: ReminderItem }>(`/reminders/${seg(id)}/run`, { async: true })).reminder,
  deleteReminder: (id: string) => del(`/reminders/${seg(id)}`),

  browseDirs: (path?: string) =>
    request<DirectoryBrowseResult>(`/fs/dirs${path ? `?path=${seg(path)}` : ''}`),
  createDir: async (parentPath: string, name: string) =>
    (await post<{ path: string }>('/fs/dirs', { parentPath, name })).path,

  waitDesktopOpenCommand: (timeoutMs = 20_000, signal?: AbortSignal) =>
    request<{ command: { requestId: string; sessionId: string } | null }>(
      `/desktop/open-wait?timeoutMs=${Math.floor(timeoutMs)}`,
      signal ? { signal } : undefined,
    ),
  ackDesktopOpenCommand: (requestId: string, opened: boolean) =>
    post<{ matched: boolean }>('/desktop/open-ack', { requestId, opened }),

  unbind: (routeKey: string) => del(`/bindings/${seg(routeKey)}`),
  taskBadge: (signal: AbortSignal) => request<{ waiting: number }>('/tasks/badge', { signal }),
  tasks: (query: TaskQuery, signal: AbortSignal) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value))
    }
    return request<TasksPayload>(`/tasks?${params}`, { signal })
  },
  topics: (
    params: {
      chatId?: string
      botId?: string
      status?: TopicStatus
      q?: string
      limit?: number
    } = {},
  ) => {
    const qs = new URLSearchParams()
    if (params.chatId?.trim()) qs.set('chatId', params.chatId.trim())
    if (params.botId?.trim()) qs.set('botId', params.botId.trim())
    if (params.status) qs.set('status', params.status)
    if (params.q?.trim()) qs.set('q', params.q.trim())
    if (params.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return request<TopicsListPayload>(`/topics${suffix ? `?${suffix}` : ''}`)
  },
  renameTopic: (input: {
    chatId: string
    topicAnchor: string
    title: string
    botId?: string
  }) => post<{ ok: boolean; topic: ChatTopicView }>('/topics/rename', input),
  setTopicStatus: (input: {
    chatId: string
    topicAnchor: string
    status: 'done' | 'active'
    botId?: string
  }) => post<{ ok: boolean; topic: ChatTopicView }>('/topics/status', input),
  syncGroupTopicBoard: (
    botId: string,
    chatId: string,
    input: { action?: 'sync' | 'unpin'; forceNewCard?: boolean } = {},
  ) =>
    post<TopicBoardSyncResponse>(
      `/groups/${seg(botId)}/${seg(chatId)}/topic-board/sync`,
      input,
    ),
  syncGroupTopicTab: (
    botId: string,
    chatId: string,
    input: { action?: 'sync' | 'remove' } = {},
  ) =>
    post<TopicChatTabSyncResponse>(
      `/groups/${seg(botId)}/${seg(chatId)}/topic-tab/sync`,
      input,
    ),
  rotateViewerSecret: () => post<{ ok: boolean }>('/viewer/rotate-secret'),
  diagnostics: () => request<Record<string, unknown>>('/diagnostics'),
  observability: (params: {
    window?: ObservabilityWindow
    botId?: string
    chatId?: string
    senderId?: string
    refreshStorage?: boolean
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.window) qs.set('window', params.window)
    if (params.botId?.trim()) qs.set('botId', params.botId.trim())
    if (params.chatId?.trim()) qs.set('chatId', params.chatId.trim())
    if (params.senderId?.trim()) qs.set('senderId', params.senderId.trim())
    if (params.refreshStorage) qs.set('refreshStorage', '1')
    const suffix = qs.toString()
    return request<ObservabilityPayload>(`/observability${suffix ? `?${suffix}` : ''}`)
  },
  observabilityActivityMatrix: (params: {
    month?: string
    botId?: string
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.month?.trim()) qs.set('month', params.month.trim())
    if (params.botId?.trim()) qs.set('botId', params.botId.trim())
    const suffix = qs.toString()
    return request<import('./types.js').ObservabilityActivityMatrixPayload>(
      `/observability/activity-matrix${suffix ? `?${suffix}` : ''}`,
    )
  },
  observabilityRuntimeQuotas: (params: {
    refresh?: boolean
    progress?: string
    signal?: AbortSignal
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.refresh) qs.set('refresh', '1')
    if (params.progress) qs.set('progress', params.progress)
    return request<import('./types.js').RuntimeSubscriptionQuotasPayload>(
      `/observability/runtime-quotas${qs.size ? `?${qs}` : ''}`,
      params.signal ? { signal: params.signal } : undefined,
    )
  },
  observabilityPeerCollab: (params: {
    window?: ObservabilityWindow
    botId?: string
    chatId?: string
    limit?: number
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.window) qs.set('window', params.window)
    if (params.botId?.trim()) qs.set('botId', params.botId.trim())
    if (params.chatId?.trim()) qs.set('chatId', params.chatId.trim())
    if (params.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return request<import('./types.js').PeerCollabObservabilityPayload>(
      `/observability/peer-collab${suffix ? `?${suffix}` : ''}`,
    )
  },
  checkpointWal: () =>
    post<{
      ok: boolean
      checkpoint: {
        beforeWalBytes: number
        afterWalBytes: number
        truncated: boolean
      }
    }>('/observability/checkpoint'),
  clearSplitBrainAlert: (botId: string) =>
    post<{ ok: boolean; cleared: boolean }>(`/diagnostics/split-brain/${seg(botId)}/clear`),

  pluginUpdates: (options: { check?: boolean; force?: boolean } = {}) => {
    const qs = new URLSearchParams()
    if (options.check) qs.set('check', '1')
    if (options.force) qs.set('force', '1')
    const suffix = qs.toString()
    return request<PluginUpdatesOverview>(`/plugins/updates${suffix ? `?${suffix}` : ''}`)
  },
  checkPluginUpdates: (force = true) => post<PluginUpdatesOverview>('/plugins/check', { force }),
  startPluginUpdate: async (options: {
    target?: ManagedPluginId | 'all'
    version?: string
    force?: boolean
    allowMigrateLocal?: boolean
  } = {}) => (await post<{ operation: PluginUpdateOperation }>('/plugins/update', options)).operation,
  forcePluginUpdateDrain: async (operationId?: string) =>
    post<{ ok: boolean; forced: boolean; operation?: PluginUpdateOperation }>(
      '/plugins/update/force',
      operationId ? { operationId } : {},
    ),
  pluginUpdateStatus: async (operationId?: string) =>
    (
      await request<{ operation?: PluginUpdateOperation }>(
        `/plugins/update-status${operationId ? `?operationId=${seg(operationId)}` : ''}`,
      )
    ).operation,

  collabTemplates: async () =>
    (await request<{ templates: CollabTeamTemplate[] }>('/collab-templates')).templates,
  createCollabTeam: async (input: CreateCollabTeamInput) =>
    (await post<{ job: CollabTeamJobView }>('/collab-teams/create', input)).job,
  collabTeamJob: async (jobId: string) =>
    (await request<{ job: CollabTeamJobView }>(`/collab-teams/jobs/${seg(jobId)}`)).job,

  listCollabTeams: async () => {
    const res = await request<{
      teams?: CollabTeamConfig[]
      bindings?: CollabTeamGroupBinding[]
    }>('/collab-teams')
    return {
      teams: res.teams ?? [],
      bindings: res.bindings ?? [],
    }
  },
  getCollabTeam: async (teamId: string) => {
    const res = await request<{
      team: CollabTeamConfig
      bindings?: CollabTeamGroupBinding[]
    }>(`/collab-teams/${seg(teamId)}`)
    return { team: res.team, bindings: res.bindings ?? [] }
  },
  createCollabTeamEntity: async (input: UpsertCollabTeamPayload) =>
    (await post<{ team: CollabTeamConfig }>('/collab-teams', input)).team,
  updateCollabTeam: async (teamId: string, input: UpsertCollabTeamPayload) =>
    (await put<{ team: CollabTeamConfig }>(`/collab-teams/${seg(teamId)}`, input)).team,
  deleteCollabTeam: (teamId: string) => del(`/collab-teams/${seg(teamId)}`),
  listCollabTeamBindings: async (opts?: { teamId?: string; chatId?: string }) => {
    const qs = new URLSearchParams()
    if (opts?.teamId?.trim()) qs.set('teamId', opts.teamId.trim())
    if (opts?.chatId?.trim()) qs.set('chatId', opts.chatId.trim())
    const suffix = qs.toString()
    return (
      await request<{ bindings?: CollabTeamGroupBinding[] }>(
        `/collab-team-bindings${suffix ? `?${suffix}` : ''}`,
      )
    ).bindings ?? []
  },
  upsertCollabTeamBinding: async (
    teamId: string,
    chatId: string,
    patch: UpsertCollabTeamBindingPayload,
  ) =>
    (
      await put<{ binding: CollabTeamGroupBinding }>(
        `/collab-teams/${seg(teamId)}/bindings/${seg(chatId)}`,
        patch,
      )
    ).binding,
  deleteCollabTeamBinding: (teamId: string, chatId: string) =>
    del(`/collab-teams/${seg(teamId)}/bindings/${seg(chatId)}`),
  adoptGroupAsCollabTeam: async (input: { botId: string; chatId: string; teamName?: string }) =>
    post<{ team: CollabTeamConfig; binding: CollabTeamGroupBinding }>(
      '/collab-teams/adopt-group',
      input,
    ),
  previewCollabTeamBinding: async (
    teamId: string,
    chatId: string,
    input: {
      memberId?: string
      botId?: string
      draftTeam?: Partial<UpsertCollabTeamPayload>
      draftBinding?: UpsertCollabTeamBindingPayload
    },
    signal?: AbortSignal,
  ) => {
    const res = await request<{ preview: CollabTeamPreviewResult }>(
      `/collab-teams/${seg(teamId)}/bindings/${seg(chatId)}/preview`,
      {
        method: 'POST',
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    )
    return res.preview
  },
}
