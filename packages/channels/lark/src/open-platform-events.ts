import {
  buildOpenPlatformCallbackUrl,
  evaluateCardCallbackFromConsole,
  type LarkCardCallbackStatus,
} from './card-callback-guide.js'

const LONG_CONNECTION_EVENT_MODE = 4

export interface OpenPlatformConsoleIdentity {
  readonly userId: string
  readonly userName: string
  readonly email?: string
  readonly tenantId: string
  readonly tenantName: string
}

export interface OpenPlatformConsoleClient {
  readonly apiOrigin: string
  readonly identity?: OpenPlatformConsoleIdentity
  postJson(path: string, body?: unknown): Promise<Record<string, unknown>>
  postForm(path: string, form: FormData): Promise<Record<string, unknown>>
}

export interface OpenPlatformVisibleSuggest {
  readonly departments: readonly string[]
  readonly members: readonly string[]
  readonly groups: readonly string[]
  readonly isAll: number
}

export interface LarkBaselineEventSyncOptions {
  readonly callbacksOnly?: boolean
  readonly skipCustomWebhookOverwrite?: boolean
}

export interface LarkBaselineEventSyncResult {
  readonly synced: boolean
  readonly skipped?: boolean
  readonly addedEvents: readonly string[]
  readonly addedCallbacks: readonly string[]
  readonly callbackReady?: boolean
  readonly callbackModeSwitched?: boolean
  readonly callbackError?: string
  readonly consoleCallbackUrl?: string
  readonly version?: string
  readonly message?: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pickStr(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function extractVisibleIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    let id: string | undefined
    if (typeof entry === 'string') {
      id = entry.trim() || undefined
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      id = pickStr(entry as Record<string, unknown>, [
        'id',
        'memberId',
        'userId',
        'departmentId',
        'groupId',
      ])
    }
    if (id && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

/**
 * Normalizes a visibility scope block returned by `/developers/v1/visible/online/*`
 * (where `members`/`departments`/`groups` are rich objects `{ id, name, avatar, ... }`)
 * into the string-ID array shape required by `/developers/v1/app_version/create/*`.
 */
export function normalizeVisibleSuggest(raw: unknown): OpenPlatformVisibleSuggest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (!('departments' in rec || 'members' in rec || 'groups' in rec || 'isAll' in rec)) {
    return undefined
  }
  const isAll = typeof rec.isAll === 'number' ? rec.isAll : rec.isAll === true ? 1 : 0
  return {
    departments: extractVisibleIds(rec.departments),
    members: extractVisibleIds(rec.members),
    groups: extractVisibleIds(rec.groups),
    isAll,
  }
}

export function nextSemanticVersion(versionListPayload: Record<string, unknown>): string {
  const data = asRecord(versionListPayload.data)
  const versions = Array.isArray(data.versions) ? data.versions : []
  const triples = versions
    .map((v) => pickStr(asRecord(v), ['appVersion']))
    .filter((v): v is string => Boolean(v))
    .map((v) => v.split('.').map((n) => Number.parseInt(n, 10)))
    .filter((parts) => parts.length === 3 && parts.every((n) => Number.isFinite(n)))
  if (triples.length === 0) return '1.0.0'
  const max = triples.reduce((a, b) => {
    for (let i = 0; i < 3; i += 1) {
      if (b[i]! !== a[i]!) return b[i]! > a[i]! ? b : a
    }
    return a
  })
  return `${max[0]}.${max[1]}.${max[2]! + 1}`
}

function collectStringItems(lists: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
        seen.add(item.trim())
        out.push(item.trim())
      }
    }
  }
  return out
}

export async function inspectConsoleAppCallbackConfig(
  client: OpenPlatformConsoleClient,
  appId: string,
): Promise<LarkCardCallbackStatus | undefined> {
  try {
    const callbackPayload = await client.postJson(`/developers/v1/callback/${appId}`, {})
    const callbackData = asRecord(callbackPayload.data)
    const callbackMode =
      typeof callbackData.callbackMode === 'number' ? callbackData.callbackMode : undefined
    const verificationUrl = pickStr(callbackData, ['verificationUrl', 'requestUrl', 'callbackUrl'])
    const callbacks = collectStringItems([callbackData.callbacks, callbackData.appCallbacks])
    return evaluateCardCallbackFromConsole({
      larkAppId: appId,
      consoleOrigin: client.apiOrigin,
      ...(callbackMode !== undefined ? { callbackMode } : {}),
      callbacks,
      ...(verificationUrl ? { verificationUrl } : {}),
    })
  } catch {
    return undefined
  }
}

export async function publishConsolePatchVersion(
  client: OpenPlatformConsoleClient,
  appId: string,
  changeLog: string,
  visibilityOverride?: {
    readonly whiteList: OpenPlatformVisibleSuggest
    readonly blackList: OpenPlatformVisibleSuggest
  },
): Promise<{ readonly versionId?: string; readonly appVersion?: string }> {
  let whiteList = visibilityOverride?.whiteList
  let blackList = visibilityOverride?.blackList
  if (!whiteList || !blackList) {
    const visPayload = await client.postJson(`/developers/v1/visible/online/${appId}`, {})
    const visData = asRecord(visPayload.data)
    whiteList =
      whiteList ??
      normalizeVisibleSuggest(visData.whiteList ?? visData) ?? {
        departments: [],
        members: client.identity?.userId ? [client.identity.userId] : [],
        groups: [],
        isAll: 0,
      }
    blackList =
      blackList ??
      normalizeVisibleSuggest(visData.blackList) ?? {
        departments: [],
        members: [],
        groups: [],
        isAll: 0,
      }
  }

  const versionsPayload = await client.postJson(`/developers/v1/app_version/list/${appId}`, {})
  const versions = Array.isArray(asRecord(versionsPayload.data).versions)
    ? (asRecord(versionsPayload.data).versions as unknown[])
    : []
  const draftVersion = versions
    .map(asRecord)
    .find((v) => v.versionStatus === 0 && pickStr(v, ['versionId', 'version_id', 'id']))
  let versionId = draftVersion ? pickStr(draftVersion, ['versionId', 'version_id', 'id']) : undefined
  let appVersion = draftVersion ? pickStr(draftVersion, ['appVersion']) : undefined

  if (!versionId) {
    appVersion = nextSemanticVersion(versionsPayload)
    const created = await client.postJson(`/developers/v1/app_version/create/${appId}`, {
      appVersion,
      mobileDefaultAbility: 'bot',
      pcDefaultAbility: 'bot',
      changeLog,
      remark: changeLog,
      visibleSuggest: whiteList,
      blackVisibleSuggest: blackList,
    })
    versionId =
      pickStr(asRecord(created.data), ['versionId', 'version_id', 'id']) ??
      pickStr(created, ['versionId'])
  }

  if (versionId) {
    await client.postJson(`/developers/v1/publish/commit/${appId}/${versionId}`, {
      clientId: appId,
    })
  }
  return {
    ...(versionId ? { versionId } : {}),
    ...(appVersion ? { appVersion } : {}),
  }
}

async function inspectEventGap(
  client: OpenPlatformConsoleClient,
  appId: string,
  baselineEvents: readonly string[],
): Promise<{ readonly missingEvents: string[]; readonly needsEventModeSwitch: boolean }> {
  const eventPayload = await client.postJson(`/developers/v1/event/${appId}`, {})
  const eventData = asRecord(eventPayload.data)
  const currentEventMode =
    typeof eventData.eventMode === 'number' ? eventData.eventMode : undefined
  const existingEvents = new Set(collectStringItems([eventData.events, eventData.appEvents]))
  return {
    missingEvents: baselineEvents.filter((ev) => !existingEvents.has(ev)),
    needsEventModeSwitch: currentEventMode !== LONG_CONNECTION_EVENT_MODE,
  }
}

async function inspectCallbackGap(
  client: OpenPlatformConsoleClient,
  appId: string,
  baselineCallbacks: readonly string[],
): Promise<{
  readonly missingCallbacks: string[]
  readonly needsCallbackModeSwitch: boolean
  readonly hasCustomWebhook: boolean
  readonly error?: string
}> {
  try {
    const callbackPayload = await client.postJson(`/developers/v1/callback/${appId}`, {})
    const callbackData = asRecord(callbackPayload.data)
    const currentCallbackMode =
      typeof callbackData.callbackMode === 'number' ? callbackData.callbackMode : undefined
    const verificationUrl =
      pickStr(callbackData, ['verificationUrl', 'requestUrl', 'callbackUrl']) ?? ''
    const existing = collectStringItems([callbackData.callbacks, callbackData.appCallbacks])
    const existingSet = new Set(existing)
    return {
      missingCallbacks: baselineCallbacks.filter((cb) => !existingSet.has(cb)),
      needsCallbackModeSwitch: currentCallbackMode !== LONG_CONNECTION_EVENT_MODE,
      hasCustomWebhook: currentCallbackMode === 1 && (Boolean(verificationUrl) || existing.length > 0),
    }
  } catch (err) {
    return {
      missingCallbacks: [],
      needsCallbackModeSwitch: false,
      hasCustomWebhook: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function syncConsoleAppBaselineEvents(
  client: OpenPlatformConsoleClient,
  appId: string,
  baselineEvents: readonly string[],
  baselineCallbacks: readonly string[],
  options: LarkBaselineEventSyncOptions = {},
): Promise<LarkBaselineEventSyncResult> {
  const callbacksOnly = Boolean(options.callbacksOnly)
  const consoleCallbackUrl = buildOpenPlatformCallbackUrl(appId, client.apiOrigin)
  const addedEvents: string[] = []
  const addedCallbacks: string[] = []
  let callbackModeSwitched = false
  let callbackError: string | undefined

  try {
    const evGap = callbacksOnly
      ? { missingEvents: [] as string[], needsEventModeSwitch: false }
      : await inspectEventGap(client, appId, baselineEvents)
    const cbGap = await inspectCallbackGap(client, appId, baselineCallbacks)
    callbackError = cbGap.error

    if (
      !callbackError &&
      evGap.missingEvents.length === 0 &&
      !evGap.needsEventModeSwitch &&
      cbGap.missingCallbacks.length === 0 &&
      !cbGap.needsCallbackModeSwitch
    ) {
      return {
        synced: true,
        skipped: true,
        addedEvents: [],
        addedCallbacks: [],
        callbackReady: true,
        consoleCallbackUrl,
      }
    }

    if (callbacksOnly && callbackError) {
      return {
        synced: false,
        addedEvents: [],
        addedCallbacks: [],
        callbackReady: false,
        callbackError,
        consoleCallbackUrl,
        message: `读取应用卡片回调配置失败：${callbackError}`,
      }
    }

    if (
      options.skipCustomWebhookOverwrite &&
      cbGap.needsCallbackModeSwitch &&
      cbGap.hasCustomWebhook
    ) {
      callbackError = '当前应用已配置自定义 Webhook 回调，未自动覆盖，请确认后手动切为长连接接收回调'
      if (callbacksOnly || (evGap.missingEvents.length === 0 && !evGap.needsEventModeSwitch)) {
        return {
          synced: false,
          addedEvents: [],
          addedCallbacks: [],
          callbackReady: false,
          callbackError,
          consoleCallbackUrl,
          message: callbackError,
        }
      }
    }

    if (!callbacksOnly && (evGap.missingEvents.length > 0 || evGap.needsEventModeSwitch)) {
      if (evGap.needsEventModeSwitch) {
        await client.postJson(`/developers/v1/event/switch/${appId}`, {
          clientId: appId,
          eventMode: LONG_CONNECTION_EVENT_MODE,
        })
      }
      if (evGap.missingEvents.length > 0) {
        await client.postJson(`/developers/v1/event/update/${appId}`, {
          clientId: appId,
          operation: 'add',
          events: [],
          appEvents: evGap.missingEvents,
          userEvents: [],
          eventMode: LONG_CONNECTION_EVENT_MODE,
        })
        addedEvents.push(...evGap.missingEvents)
      }
    }

    if (!callbackError && (cbGap.missingCallbacks.length > 0 || cbGap.needsCallbackModeSwitch)) {
      try {
        if (cbGap.needsCallbackModeSwitch) {
          await client.postJson(`/developers/v1/callback/switch/${appId}`, {
            clientId: appId,
            callbackMode: LONG_CONNECTION_EVENT_MODE,
          })
          callbackModeSwitched = true
        }
        if (cbGap.missingCallbacks.length > 0) {
          await client.postJson(`/developers/v1/callback/update/${appId}`, {
            clientId: appId,
            operation: 'add',
            callbacks: cbGap.missingCallbacks,
            callbackMode: LONG_CONNECTION_EVENT_MODE,
          })
          addedCallbacks.push(...cbGap.missingCallbacks)
        }
      } catch (err) {
        callbackError = err instanceof Error ? err.message : String(err)
      }
    }

    const mutatedEvents = addedEvents.length > 0 || (!callbacksOnly && evGap.needsEventModeSwitch)
    const mutatedCallbacks = callbackModeSwitched || addedCallbacks.length > 0
    if (!mutatedEvents && !mutatedCallbacks) {
      return {
        synced: false,
        addedEvents,
        addedCallbacks,
        callbackReady: false,
        ...(callbackError ? { callbackError } : {}),
        consoleCallbackUrl,
        message: callbackError || '未能更新卡片回调配置，请前往开放平台手动配置',
      }
    }

    const published = await publishConsolePatchVersion(
      client,
      appId,
      callbacksOnly ? 'Enable card callback from WorkMate' : 'Sync baseline events from WorkMate',
    )
    if (!published.versionId) {
      return {
        synced: false,
        addedEvents,
        addedCallbacks,
        callbackReady: false,
        ...(callbackModeSwitched ? { callbackModeSwitched: true } : {}),
        ...(callbackError ? { callbackError } : {}),
        consoleCallbackUrl,
        message: '已更新事件/回调配置，但未能创建可发布的应用版本，请在开放平台手动发布',
      }
    }

    return {
      synced: true,
      addedEvents,
      addedCallbacks,
      callbackReady: !callbackError,
      ...(callbackModeSwitched ? { callbackModeSwitched: true } : {}),
      ...(callbackError ? { callbackError } : {}),
      consoleCallbackUrl,
      ...(published.appVersion ? { version: published.appVersion } : {}),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      synced: false,
      addedEvents,
      addedCallbacks,
      callbackReady: false,
      callbackError: callbackError ?? msg,
      consoleCallbackUrl,
      message: msg,
    }
  }
}
