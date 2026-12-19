import { randomUUID } from 'node:crypto'
import { registerApp } from '@larksuiteoapi/node-sdk'
import {
  buildOpenPlatformCallbackUrl,
  type LarkCardCallbackStatus,
} from '../card-callback-guide.js'
import {
  inspectConsoleAppCallbackConfig,
  normalizeVisibleSuggest,
  publishConsolePatchVersion,
  syncConsoleAppBaselineEvents,
  type LarkBaselineEventSyncOptions,
  type LarkBaselineEventSyncResult,
  type OpenPlatformConsoleClient,
} from '../open-platform-events.js'
import { generateDefaultBotIconPng, renderQrSvgDataUrl } from '../qr-svg.js'
import type { LarkCookieConsoleClient } from './cookie-console-client.js'
import {
  asRecord,
  pickStr,
  type AutoCreateBotRequest,
  type AutoCreatedBotCredentials,
  type LarkOpenPlatformAppCredentials,
  type LarkOpenPlatformAppSummary,
  type LarkOpenPlatformIdentity,
  type PlatformJobUpdater,
} from './types.js'

const LONG_CONNECTION_EVENT_MODE = 4
const MAX_BOT_AVATAR_BYTES = 5 * 1024 * 1024

const DEFAULT_TENANT_SCOPES = [
  'application:application:self_manage',
  'im:chat:read',
  'im:chat.members:read',
  'im:chat.members:bot_access',
  'im:message',
  'im:message:send_as_bot',
  'im:message:readonly',
  'im:message:update',
  'im:message.group_at_msg:readonly',
  'im:message.group_at_msg.include_bot:readonly',
  'im:message.group_msg',
  'im:message.group_msg.include_bot:read',
  'im:message.p2p_msg:readonly',
  'im:message.reactions:read',
  'im:message.reactions:write_only',
  'im:resource',
  'cardkit:card:read',
  'cardkit:card:write',
  'contact:contact.base:readonly',
  'contact:user.base:readonly',
  'contact:user.email:readonly',
  'contact:user.id:readonly',
  'docx:document:readonly',
  'docx:document:create',
  'docx:document:write_only',
  'drive:drive.metadata:readonly',
  'drive:drive.search:readonly',
  'wiki:wiki:readonly',
  'sheets:spreadsheet:read',
  'bitable:app',
]

const DEFAULT_USER_SCOPES = [
  'contact:contact.base:readonly',
  'contact:user:search',
  'offline_access',
]

const BASELINE_APP_EVENTS = [
  'im.message.receive_v1',
  'im.message.recalled_v1',
  'im.chat.member.bot.added_v1',
  'im.chat.member.bot.deleted_v1',
  'im.message.reaction.created_v1',
  'im.message.reaction.deleted_v1',
]

const BASELINE_CALLBACKS = ['card.action.trigger']

function collectScopeEntries(
  node: unknown,
  bucket: 'tenant' | 'user' | undefined,
  out: Array<{ id: string; name: string; bucket?: 'tenant' | 'user' }>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) collectScopeEntries(item, bucket, out)
    return
  }
  if (!node || typeof node !== 'object') return
  const rec = node as Record<string, unknown>
  const name = pickStr(rec, ['scope_name', 'scopeName', 'name', 'key', 'scopeKey'])
  const id = pickStr(rec, ['id', 'scope_id', 'scopeId', 'scopeID'])
  if (name && id) out.push({ id, name, ...(bucket ? { bucket } : {}) })
  for (const [k, v] of Object.entries(rec)) {
    if (!v || typeof v !== 'object') continue
    const nextBucket = /user/i.test(k) ? 'user' : /app|client|tenant/i.test(k) ? 'tenant' : bucket
    collectScopeEntries(v, nextBucket, out)
  }
}

export function slugifyBotId(name: string, fallbackSuffix?: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii) return ascii
  const cleanSuffix = (fallbackSuffix ?? '')
    .toLowerCase()
    .replace(/^cli_/, '')
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 6)
  return `bot-${cleanSuffix || randomUUID().slice(0, 6)}`
}

export function detectAvatarImageMime(
  bytes: Uint8Array,
): { readonly mime: 'image/png' | 'image/jpeg' | 'image/webp'; readonly ext: string } | undefined {
  if (bytes.byteLength < 12) return undefined
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }
  return undefined
}

function extractLocalizedAppFields(base: Record<string, unknown>): {
  readonly name?: string
  readonly description?: string
  readonly avatarUrl?: string
  readonly abilities: readonly string[]
} {
  const primaryLang = pickStr(base, ['primaryLang']) ?? 'zh_cn'
  const i18n = asRecord(base.i18n)
  const zhBlock = asRecord(i18n.zh_cn)
  const primaryBlock = asRecord(i18n[primaryLang])
  const name =
    pickStr(zhBlock, ['name']) ??
    pickStr(primaryBlock, ['name']) ??
    pickStr(base, ['name'])
  const description =
    pickStr(zhBlock, ['description', 'desc']) ??
    pickStr(primaryBlock, ['description', 'desc']) ??
    pickStr(base, ['desc', 'description'])
  const rawAvatar = pickStr(base, ['avatarUrl', 'avatar_url', 'iconUrl', 'icon_url', 'avatar'])
  const avatarUrl = rawAvatar && /^https?:\/\//i.test(rawAvatar) ? rawAvatar : undefined
  const abilities = Array.isArray(base.ability)
    ? base.ability.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    abilities,
  }
}

function parseOpenPlatformAppSummary(raw: unknown): LarkOpenPlatformAppSummary | undefined {
  const rec = asRecord(raw)
  const appId = pickStr(rec, ['appID', 'clientID', 'clientId', 'appId'])
  if (!appId) return undefined
  const fields = extractLocalizedAppFields(rec)
  const appStatus =
    typeof rec.appStatus === 'number'
      ? rec.appStatus
      : typeof rec.appListStatus === 'number'
        ? rec.appListStatus
        : 0
  const version = pickStr(rec, ['version'])
  const role = typeof rec.role === 'number' ? rec.role : undefined
  const updateTime = typeof rec.updateTime === 'number' ? rec.updateTime : undefined
  return {
    appId,
    name: fields.name || appId,
    description: fields.description ?? '',
    ...(fields.avatarUrl ? { avatarUrl: fields.avatarUrl } : {}),
    hasBotAbility: fields.abilities.includes('bot'),
    abilities: fields.abilities,
    appStatus,
    ...(version ? { version } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(updateTime !== undefined ? { updateTime } : {}),
  }
}

function appPriorityRank(app: LarkOpenPlatformAppSummary): number {
  if (app.hasBotAbility && app.appStatus !== 0 && app.appStatus !== 3) return 0
  if (app.hasBotAbility) return 1
  if (app.appStatus !== 0 && app.appStatus !== 3) return 2
  return 3
}

/**
 * Handles Lark Open Platform application discovery, credential reads, auto-creation
 * (Open Platform console & SDK device flow), profile/avatar sync, and baseline events/callbacks.
 */
export class LarkAppProvisioner {
  constructor(private readonly consoleClient: LarkCookieConsoleClient) {}

  async fetchBotAppProfile(
    larkAppId: string,
  ): Promise<{ readonly name?: string; readonly description?: string; readonly avatarUrl?: string } | undefined> {
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) return undefined
    try {
      const appPayload = await loaded.client.postJson(`/developers/v1/app/${larkAppId}`, {})
      const fields = extractLocalizedAppFields(asRecord(appPayload.data))
      if (!fields.name && !fields.description && !fields.avatarUrl) return undefined
      return {
        ...(fields.name ? { name: fields.name } : {}),
        ...(fields.description ? { description: fields.description } : {}),
        ...(fields.avatarUrl ? { avatarUrl: fields.avatarUrl } : {}),
      }
    } catch {
      return undefined
    }
  }

  async listOpenPlatformApps(): Promise<{
    readonly authenticated: boolean
    readonly identity?: LarkOpenPlatformIdentity
    readonly apps: readonly LarkOpenPlatformAppSummary[]
  }> {
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) {
      return { authenticated: false, apps: [] }
    }
    const payload = await loaded.client.postJson('/developers/v1/app/list', {})
    const data = asRecord(payload.data)
    const rawList = Array.isArray(data.apps)
      ? data.apps
      : Array.isArray(data.list)
        ? data.list
        : Array.isArray(payload.apps)
          ? payload.apps
          : []
    const dedup = new Map<string, LarkOpenPlatformAppSummary>()
    for (const item of rawList) {
      const parsed = parseOpenPlatformAppSummary(item)
      if (parsed && !dedup.has(parsed.appId)) {
        dedup.set(parsed.appId, parsed)
      }
    }
    const apps = [...dedup.values()].sort((a, b) => {
      const rankDiff = appPriorityRank(a) - appPriorityRank(b)
      if (rankDiff !== 0) return rankDiff
      const timeDiff = (b.updateTime ?? 0) - (a.updateTime ?? 0)
      if (timeDiff !== 0) return timeDiff
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return {
      authenticated: true,
      ...(loaded.client.identity ? { identity: loaded.client.identity } : {}),
      apps,
    }
  }

  async fetchOpenPlatformAppCredentials(larkAppId: string): Promise<LarkOpenPlatformAppCredentials> {
    const appId = larkAppId.trim()
    if (!appId) {
      throw new Error('请选择要接入的飞书应用')
    }
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) {
      throw new Error('尚未登录飞书开放平台，请先扫码登录')
    }
    const [appResult, secretResult] = await Promise.allSettled([
      loaded.client.postJson(`/developers/v1/app/${appId}`, {}),
      loaded.client.postJson(`/developers/v1/secret/${appId}`, {}),
    ])
    const base = appResult.status === 'fulfilled' ? asRecord(appResult.value.data) : {}
    const fields = extractLocalizedAppFields(base)
    const secretRestricted = base.secretRestricted === true
    let appSecret: string | undefined
    if (secretResult.status === 'fulfilled') {
      appSecret =
        pickStr(asRecord(secretResult.value.data), ['secret']) ??
        pickStr(secretResult.value, ['secret'])
    }
    if (!appSecret) {
      if (secretRestricted) {
        throw new Error(
          `该应用已开启密钥查看限制，无法自动读取 App Secret，请切换为「手动填写凭证」接入`,
        )
      }
      const reason =
        secretResult.status === 'rejected'
          ? secretResult.reason instanceof Error
            ? secretResult.reason.message
            : String(secretResult.reason)
          : ''
      throw new Error(
        `无法从开放平台读取应用 ${appId} 的 App Secret${reason ? `（${reason}）` : ''}，请确认应用权限或切换为「手动填写凭证」`,
      )
    }
    return {
      appId,
      appSecret,
      name: fields.name || appId,
      description: fields.description ?? '',
      ...(fields.avatarUrl ? { avatarUrl: fields.avatarUrl } : {}),
      hasBotAbility: fields.abilities.includes('bot'),
    }
  }

  /**
   * Synchronizes bot display name, description (signature/intro), and/or avatar URL
   * to Lark Open Platform when a valid Open Platform Web session exists; degrades
   * gracefully when unauthenticated.
   */
  async syncBotBaseInfo(
    larkAppId: string,
    desired: { readonly name?: string; readonly description?: string; readonly avatarUrl?: string },
  ): Promise<{
    readonly synced: boolean
    readonly skipped?: boolean
    readonly avatarUrl?: string
    readonly message?: string
  }> {
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) {
      return { synced: false, message: '未登录飞书开放平台，名称与签名仅保存在本地配置' }
    }
    const { client } = loaded
    try {
      const appPayload = await client.postJson(`/developers/v1/app/${larkAppId}`, {})
      const base = asRecord(appPayload.data)
      const localized = extractLocalizedAppFields(base)
      const primaryLang = pickStr(base, ['primaryLang']) ?? 'zh_cn'
      const rawLangs = Array.isArray(base.langs)
        ? base.langs.filter((l): l is string => typeof l === 'string' && Boolean(l))
        : [primaryLang]
      const langs = rawLangs.length > 0 ? rawLangs : [primaryLang]
      const currentName = pickStr(base, ['name']) ?? localized.name ?? ''
      const currentDesc =
        typeof base.desc === 'string' && base.desc ? base.desc : (localized.description ?? '')
      const currentAvatar = pickStr(base, ['avatar']) ?? ''
      const nextName = desired.name !== undefined ? desired.name.trim() || currentName : currentName
      const nextDesc = desired.description !== undefined ? desired.description.trim() : currentDesc
      const nextAvatar =
        desired.avatarUrl !== undefined ? desired.avatarUrl.trim() || currentAvatar : currentAvatar

      if (!nextName) {
        return { synced: false, message: '开放平台未返回当前应用信息' }
      }
      const nameUnchanged = nextName === currentName
      const descUnchanged = nextDesc === currentDesc || (!nextDesc && !currentDesc)
      const avatarUnchanged = nextAvatar === currentAvatar
      if (nameUnchanged && descUnchanged && avatarUnchanged) {
        return {
          synced: true,
          skipped: true,
          ...(desired.avatarUrl !== undefined && currentAvatar ? { avatarUrl: currentAvatar } : {}),
        }
      }

      const visPayload = await client.postJson(`/developers/v1/visible/online/${larkAppId}`, {})
      const visData = asRecord(visPayload.data)
      const whiteList = normalizeVisibleSuggest(visData.whiteList ?? visData)
      const blackList = normalizeVisibleSuggest(visData.blackList) ?? {
        departments: [],
        members: [],
        groups: [],
        isAll: 0,
      }
      if (!whiteList) {
        return { synced: false, message: '无法读取线上应用可见范围，已跳过平台同步' }
      }

      const i18nCurrent = asRecord(base.i18n)
      const i18nNext: Record<string, unknown> = {}
      for (const lang of langs) {
        const block = asRecord(i18nCurrent[lang])
        i18nNext[lang] = {
          ...block,
          name: nextName,
          ...(nextDesc ? { description: nextDesc } : {}),
        }
      }
      await client.postJson(`/developers/v1/base_info/${larkAppId}`, {
        clientId: larkAppId,
        name: nextName,
        desc: nextDesc || currentDesc,
        languages: langs,
        i18n: i18nNext,
        ...(nextAvatar ? { avatar: nextAvatar } : {}),
      })

      await publishConsolePatchVersion(client, larkAppId, 'Sync bot profile from WorkMate', {
        whiteList,
        blackList,
      })
      return {
        synced: true,
        ...(desired.avatarUrl !== undefined && nextAvatar ? { avatarUrl: nextAvatar } : {}),
      }
    } catch (err) {
      return {
        synced: false,
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Uploads a custom PNG/JPEG/WebP avatar image to Lark Open Platform and publishes
   * the updated bot icon via `syncBotBaseInfo`.
   */
  async uploadAndSyncBotAvatar(
    larkAppId: string,
    imageBytes: Uint8Array,
    fileName?: string,
  ): Promise<{ readonly synced: boolean; readonly avatarUrl?: string; readonly message?: string }> {
    const appId = larkAppId.trim()
    if (!appId) {
      return { synced: false, message: '缺少飞书 App ID' }
    }
    if (!imageBytes || imageBytes.byteLength === 0) {
      return { synced: false, message: '头像文件内容为空' }
    }
    if (imageBytes.byteLength > MAX_BOT_AVATAR_BYTES) {
      return { synced: false, message: '头像图片不能超过 5 MB' }
    }
    const detected = detectAvatarImageMime(imageBytes)
    if (!detected) {
      return { synced: false, message: '仅支持 PNG、JPEG 或 WebP 格式的头像图片' }
    }

    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) {
      return { synced: false, message: '尚未登录飞书开放平台，请先在「渠道认证」中扫码登录开放平台' }
    }
    const { client } = loaded
    try {
      const safeName =
        fileName && /^[a-zA-Z0-9._-]+$/.test(fileName.trim())
          ? fileName.trim()
          : `bot-avatar.${detected.ext}`
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(imageBytes)], { type: detected.mime }), safeName)
      form.append('uploadType', '4')
      form.append('isIsv', 'false')
      form.append('scale', JSON.stringify({ width: 512, height: 512 }))
      const uploaded = await client.postForm('/developers/v1/app/upload/image', form)
      const iconUrl = pickStr(uploaded, ['url']) ?? pickStr(asRecord(uploaded.data), ['url'])
      if (!iconUrl) {
        return { synced: false, message: '上传头像至飞书开放平台失败，未返回图片链接' }
      }
      return await this.syncBotBaseInfo(appId, { avatarUrl: iconUrl })
    } catch (err) {
      return {
        synced: false,
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async inspectAppCallbackConfig(larkAppId: string): Promise<LarkCardCallbackStatus | undefined> {
    const appId = larkAppId.trim()
    if (!appId) return undefined
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) return undefined
    return await inspectConsoleAppCallbackConfig(loaded.client, appId)
  }

  async syncAppBaselineEvents(
    larkAppId: string,
    options: LarkBaselineEventSyncOptions = {},
  ): Promise<LarkBaselineEventSyncResult> {
    const appId = larkAppId.trim()
    const fallbackUrl = buildOpenPlatformCallbackUrl(appId, this.consoleClient.getLastConsoleOrigin())
    if (!appId) {
      return {
        synced: false,
        addedEvents: [],
        addedCallbacks: [],
        callbackReady: false,
        consoleCallbackUrl: fallbackUrl,
        message: '缺少有效的飞书 App ID',
      }
    }
    const loaded = await this.consoleClient.loadValidClient()
    if (!loaded) {
      return {
        synced: false,
        addedEvents: [],
        addedCallbacks: [],
        callbackReady: false,
        consoleCallbackUrl: fallbackUrl,
        message: '未登录飞书开放平台，无法自动补齐事件与卡片回调',
      }
    }
    return await syncConsoleAppBaselineEvents(
      loaded.client,
      appId,
      BASELINE_APP_EVENTS,
      BASELINE_CALLBACKS,
      options,
    )
  }

  async runOpenPlatformCreate(
    jobId: string,
    input: AutoCreateBotRequest,
    onCreated: (created: AutoCreatedBotCredentials) => Promise<void>,
    updateJob: PlatformJobUpdater,
  ): Promise<void> {
    try {
      const name = input.name.trim()
      if (!name) throw new Error('智能体名称不能为空')
      const description = input.description?.trim() || `${name} · WorkMate 数字伙伴`
      const botId = input.id?.trim() || slugifyBotId(name)

      let loaded = await this.consoleClient.loadValidClient()
      if (!loaded) {
        const interactive = await this.consoleClient.performInteractiveQrLogin(jobId, updateJob)
        loaded = { client: interactive.client, cookies: interactive.cookies, source: 'local_cache' }
      }
      const { client } = loaded
      if (!client.identity?.userId) {
        throw new Error('开放平台未返回当前登录用户身份，请重新扫码登录')
      }

      updateJob(jobId, {
        status: 'working',
        stepMessage: `正在以 ${client.identity.userName}（${client.identity.tenantName}）身份创建飞书智能体…`,
        identity: client.identity,
      })

      const iconUrl = await this.uploadDefaultIcon(client)
      const appId = await this.createConsoleAppRecord(client, name, description, iconUrl)

      updateJob(jobId, {
        status: 'working',
        larkAppId: appId,
        stepMessage: '正在开启飞书应用能力、长连接订阅与基础权限…',
      })
      const callbackConfigured = await this.configureAppCapabilitiesAndScopes(client, appId)

      updateJob(jobId, {
        status: 'working',
        stepMessage: '正在发布智能体版本并读取应用凭证…',
      })
      const appSecret = await this.publishInitialAppVersionAndReadSecret(
        client,
        appId,
        client.identity.userId,
      )

      await onCreated({
        id: botId,
        name,
        description,
        larkAppId: appId,
        larkAppSecret: appSecret,
        ...(client.identity.userName ? { creatorName: client.identity.userName } : {}),
        ...(client.identity.email ? { creatorEmail: client.identity.email } : {}),
        callbackConfigured,
      })

      updateJob(jobId, {
        status: 'succeeded',
        createdBotId: botId,
        larkAppId: appId,
        stepMessage: `智能体「${name}」（${appId}）已自动创建并接入长连接`,
      })
    } catch (err) {
      const expired = Boolean((err as { expired?: boolean })?.expired)
      const msg = err instanceof Error ? err.message : String(err)
      updateJob(jobId, {
        status: expired ? 'expired' : 'failed',
        stepMessage: msg,
        error: msg,
      })
    }
  }

  async runSdkDeviceFlowCreate(
    jobId: string,
    input: AutoCreateBotRequest,
    onCreated: (created: AutoCreatedBotCredentials) => Promise<void>,
    updateJob: PlatformJobUpdater,
  ): Promise<void> {
    try {
      const name = input.name.trim()
      if (!name) throw new Error('智能体名称不能为空')
      const description = input.description?.trim() || ''
      const botId = input.id?.trim() || slugifyBotId(name)

      const result = await registerApp({
        source: 'workmate',
        appPreset: {
          name,
          ...(description ? { desc: description } : {}),
        },
        addons: {
          scopes: {
            tenant: [...DEFAULT_TENANT_SCOPES],
            user: [...DEFAULT_USER_SCOPES],
          },
          events: {
            items: {
              tenant: [...BASELINE_APP_EVENTS],
            },
          },
          callbacks: {
            items: [...BASELINE_CALLBACKS],
          },
        },
        onQRCodeReady: (info: { url: string }) => {
          updateJob(jobId, {
            status: 'waiting_scan',
            stepMessage: '请使用手机飞书扫码创建个人智能体应用（已预选基线事件与卡片回调）',
            qrSvgDataUrl: renderQrSvgDataUrl(info.url),
            verificationUrl: info.url,
          })
        },
      })
      if (!result.client_id || !result.client_secret) {
        throw new Error('扫码建应用未返回有效的凭证')
      }

      const rawCreatorOpenId = result.user_info?.open_id?.trim()
      const creatorOpenId = rawCreatorOpenId?.startsWith('ou_') ? rawCreatorOpenId : undefined
      await onCreated({
        id: botId,
        name,
        description,
        larkAppId: result.client_id,
        larkAppSecret: result.client_secret,
        ...(creatorOpenId ? { creatorOpenId } : {}),
      })

      updateJob(jobId, {
        status: 'succeeded',
        createdBotId: botId,
        larkAppId: result.client_id,
        stepMessage: `智能体「${name}」（${result.client_id}）已创建并接入`,
      })
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/[a-zA-Z0-9_-]{30,}/g, '***')
      updateJob(jobId, {
        status: /expired/i.test(msg) ? 'expired' : 'failed',
        stepMessage: msg,
        error: msg,
      })
    }
  }

  private async uploadDefaultIcon(client: OpenPlatformConsoleClient): Promise<string> {
    const iconBytes = generateDefaultBotIconPng()
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(iconBytes)], { type: 'image/png' }), 'bot-icon.png')
    form.append('uploadType', '4')
    form.append('isIsv', 'false')
    form.append('scale', JSON.stringify({ width: 512, height: 512 }))
    const uploaded = await client.postForm('/developers/v1/app/upload/image', form)
    const iconUrl = pickStr(uploaded, ['url']) ?? pickStr(asRecord(uploaded.data), ['url'])
    if (!iconUrl) throw new Error('上传默认智能体图标失败')
    return iconUrl
  }

  private async createConsoleAppRecord(
    client: OpenPlatformConsoleClient,
    name: string,
    description: string,
    iconUrl: string,
  ): Promise<string> {
    let appId: string | undefined
    try {
      const created = await client.postJson('/developers/v1/manifest/upsert_by_template', {
        appManifestTemplateID: 'developer_console',
        createAppUserCustomField: {
          i18n: { zh_cn: { name, description } },
          avatar: iconUrl,
          primaryLang: 'zh_cn',
        },
        cid: randomUUID(),
        HTTPHead: {},
      })
      appId =
        pickStr(created, ['ClientID', 'clientID', 'clientId', 'appId']) ??
        pickStr(asRecord(created.data), ['ClientID', 'clientID', 'clientId', 'appId'])
    } catch {
      appId = undefined
    }
    if (!appId) {
      const created = await client.postJson('/developers/v1/app/create', {
        appSceneType: 0,
        name,
        desc: description,
        avatar: iconUrl,
        i18n: { zh_cn: { name, description } },
        primaryLang: 'zh_cn',
      })
      appId =
        pickStr(created, ['ClientID', 'clientID', 'clientId', 'appId']) ??
        pickStr(asRecord(created.data), ['ClientID', 'clientID', 'clientId', 'appId'])
    }
    if (!appId?.startsWith('cli_')) {
      throw new Error('开放平台未返回有效的 App ID')
    }
    return appId
  }

  private async configureAppCapabilitiesAndScopes(
    client: OpenPlatformConsoleClient,
    appId: string,
  ): Promise<boolean> {
    await client.postJson(`/developers/v1/robot/switch/${appId}`, { clientId: appId, enable: true })
    await client.postJson(`/developers/v1/event/switch/${appId}`, {
      clientId: appId,
      eventMode: LONG_CONNECTION_EVENT_MODE,
    })
    let callbackSwitchOk = false
    try {
      await client.postJson(`/developers/v1/callback/switch/${appId}`, {
        clientId: appId,
        callbackMode: LONG_CONNECTION_EVENT_MODE,
      })
      callbackSwitchOk = true
    } catch {
      // May fail before the first WS connection is live; BotConnectionPool retries after WS start.
    }

    try {
      const scopeCatalogPayload = await client.postJson(`/developers/v1/scope/all/${appId}`, {})
      const catalog: Array<{ id: string; name: string; bucket?: 'tenant' | 'user' }> = []
      collectScopeEntries(scopeCatalogPayload, undefined, catalog)
      const appScopeIDs = DEFAULT_TENANT_SCOPES.map(
        (n) => (catalog.find((c) => c.name === n && c.bucket === 'tenant') ?? catalog.find((c) => c.name === n))?.id,
      ).filter((v): v is string => Boolean(v))
      const userScopeIDs = DEFAULT_USER_SCOPES.map(
        (n) => (catalog.find((c) => c.name === n && c.bucket === 'user') ?? catalog.find((c) => c.name === n))?.id,
      ).filter((v): v is string => Boolean(v))
      if (appScopeIDs.length > 0 || userScopeIDs.length > 0) {
        await client.postJson(`/developers/v1/scope/update/${appId}`, {
          clientId: appId,
          appScopeIDs: [...new Set(appScopeIDs)],
          userScopeIDs: [...new Set(userScopeIDs)],
          scopeIds: [],
          operation: 'add',
          isDeveloperPanel: true,
        })
      }
    } catch {
      // Template app already carries baseline bot scopes.
    }

    await client
      .postJson(`/developers/v1/event/update/${appId}`, {
        clientId: appId,
        operation: 'add',
        events: [],
        appEvents: BASELINE_APP_EVENTS,
        userEvents: [],
        eventMode: LONG_CONNECTION_EVENT_MODE,
      })
      .catch(() => {})
    let callbackUpdateOk = false
    try {
      await client.postJson(`/developers/v1/callback/update/${appId}`, {
        clientId: appId,
        operation: 'add',
        callbacks: BASELINE_CALLBACKS,
        callbackMode: LONG_CONNECTION_EVENT_MODE,
      })
      callbackUpdateOk = true
    } catch {
      // May fail before WS connection is established; retried post-connect.
    }
    return callbackSwitchOk && callbackUpdateOk
  }

  private async publishInitialAppVersionAndReadSecret(
    client: OpenPlatformConsoleClient,
    appId: string,
    creatorUserId: string,
  ): Promise<string> {
    const versionCreated = await client.postJson(`/developers/v1/app_version/create/${appId}`, {
      appVersion: '1.0.0',
      mobileDefaultAbility: 'bot',
      pcDefaultAbility: 'bot',
      changeLog: 'Initial bot release.',
      visibleSuggest: {
        departments: [],
        members: [creatorUserId],
        groups: [],
        isAll: 0,
      },
      blackVisibleSuggest: {
        departments: [],
        members: [],
        groups: [],
        isAll: 0,
      },
    })
    const versionId =
      pickStr(asRecord(versionCreated.data), ['versionId', 'version_id', 'id']) ??
      pickStr(versionCreated, ['versionId', 'version_id', 'id'])
    if (!versionId) {
      throw new Error(`应用 ${appId} 已创建，但未能生成可发布的初始版本`)
    }
    await client.postJson(`/developers/v1/publish/commit/${appId}/${versionId}`, { clientId: appId })

    const secretPayload = await client.postJson(`/developers/v1/secret/${appId}`, {})
    const appSecret =
      pickStr(asRecord(secretPayload.data), ['secret']) ?? pickStr(secretPayload, ['secret'])
    if (!appSecret) {
      throw new Error(`应用 ${appId} 已创建，但读取 App Secret 失败`)
    }
    return appSecret
  }
}
