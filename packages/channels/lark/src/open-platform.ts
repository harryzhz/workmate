import { randomUUID } from 'node:crypto'
import {
  buildOpenPlatformCallbackUrl,
  type LarkCardCallbackStatus,
} from './card-callback-guide.js'
import {
  normalizeVisibleSuggest,
  type LarkBaselineEventSyncOptions,
  type LarkBaselineEventSyncResult,
  type OpenPlatformVisibleSuggest,
} from './open-platform-events.js'
import {
  LarkAppProvisioner,
  detectAvatarImageMime,
  slugifyBotId,
} from './open-platform/app-provisioner.js'
import { LarkCookieConsoleClient } from './open-platform/cookie-console-client.js'
import type {
  AutoCreateBotRequest,
  AutoCreatedBotCredentials,
  LarkOpenPlatformAppCredentials,
  LarkOpenPlatformAppSummary,
  LarkOpenPlatformIdentity,
  LarkOpenPlatformStatus,
  LarkQrJobView,
  LarkUserAuthView,
} from './open-platform/types.js'
import { LarkUserOAuthManager } from './open-platform/user-oauth-manager.js'

export {
  detectAvatarImageMime,
  normalizeVisibleSuggest,
  slugifyBotId,
  type LarkBaselineEventSyncOptions,
  type LarkBaselineEventSyncResult,
  type OpenPlatformVisibleSuggest,
}
export type {
  AutoCreateBotRequest,
  AutoCreatedBotCredentials,
  LarkOpenPlatformAppCredentials,
  LarkOpenPlatformAppSummary,
  LarkOpenPlatformIdentity,
  LarkOpenPlatformStatus,
  LarkQrJobView,
  LarkUserAuthView,
  LarkUserOAuthEntry,
  StoredWebCookie,
} from './open-platform/types.js'

const PLATFORM_JOB_TERMINAL_TTL_MS = 30 * 60_000
const PLATFORM_JOB_STALE_ACTIVE_TTL_MS = 2 * 60 * 60_000
const MAX_PLATFORM_JOBS = 64

function isTerminalJobStatus(status: LarkQrJobView['status']): boolean {
  return status === 'succeeded' || status === 'expired' || status === 'failed'
}

/**
 * Thin facade coordinating Lark Open Platform protocol submodules:
 * - `LarkCookieConsoleClient`: cookie jar persistence, console QR login & CSRF RPCs
 * - `LarkUserOAuthManager`: user OAuth device flow, token persistence & refresh
 * - `LarkAppProvisioner`: app listing/credentials, auto-creation, profile/avatar & event sync
 */
export class LarkPlatformManager {
  private readonly jobs = new Map<string, LarkQrJobView>()
  private readonly jobUpdatedAt = new Map<string, number>()
  private readonly consoleClient: LarkCookieConsoleClient
  private readonly oauthManager: LarkUserOAuthManager
  private readonly provisioner: LarkAppProvisioner

  constructor(dataDir: string, fetcher: typeof fetch = fetch) {
    this.consoleClient = new LarkCookieConsoleClient(dataDir, fetcher)
    this.oauthManager = new LarkUserOAuthManager(dataDir, fetcher)
    this.provisioner = new LarkAppProvisioner(this.consoleClient)
  }

  getJob(jobId: string): LarkQrJobView | undefined {
    return this.jobs.get(jobId)
  }

  getCachedIdentity(): LarkOpenPlatformIdentity | undefined {
    return this.consoleClient.getCachedIdentity()
  }

  getConsoleOrigin(): string {
    return this.consoleClient.getConsoleOrigin()
  }

  buildCallbackConfigUrl(larkAppId: string): string {
    return buildOpenPlatformCallbackUrl(larkAppId, this.consoleClient.getLastConsoleOrigin())
  }

  listUserAuthStatuses(botIds: readonly string[]): LarkUserAuthView[] {
    return this.oauthManager.listStatuses(botIds)
  }

  revokeUserOAuth(botId: string): boolean {
    return this.oauthManager.revoke(botId)
  }

  invalidateOpenPlatformSessionCache(): void {
    this.consoleClient.invalidateSessionCache()
  }

  inspectOpenPlatformSession(options?: { readonly force?: boolean }): Promise<LarkOpenPlatformStatus> {
    return this.consoleClient.inspectSession(options)
  }

  logoutOpenPlatform(): void {
    this.consoleClient.logout()
  }

  startOpenPlatformQrLogin(): LarkQrJobView {
    const jobId = `qr-${randomUUID()}`
    const initial = this.registerJob({
      jobId,
      status: 'waiting_scan',
      stepMessage: '正在生成飞书扫码二维码…',
    })
    void this.runOpenPlatformQrFlow(jobId)
    return this.jobs.get(jobId) ?? initial
  }

  startUserOAuthLogin(botId: string, larkAppId: string, larkAppSecret: string): LarkQrJobView {
    const jobId = `oauth-${randomUUID()}`
    const initial = this.registerJob({
      jobId,
      status: 'waiting_scan',
      stepMessage: '正在生成企业通讯录搜索授权码…',
    })
    void this.oauthManager.runDeviceFlow(
      jobId,
      botId,
      larkAppId,
      larkAppSecret,
      this.updateJobBound,
    )
    return this.jobs.get(jobId) ?? initial
  }

  getValidUserAccessToken(
    botId: string,
    larkAppId: string,
    larkAppSecret: string,
  ): Promise<string | undefined> {
    return this.oauthManager.getValidAccessToken(botId, larkAppId, larkAppSecret)
  }

  getAnyValidUserAccessToken(
    bots: readonly { readonly id: string; readonly larkAppId: string; readonly larkAppSecret: string }[],
    preferredBotId?: string,
  ): Promise<{ readonly botId: string; readonly accessToken: string } | undefined> {
    return this.oauthManager.getAnyValidAccessToken(bots, preferredBotId)
  }

  fetchBotAppProfile(
    larkAppId: string,
  ): Promise<{ readonly name?: string; readonly description?: string; readonly avatarUrl?: string } | undefined> {
    return this.provisioner.fetchBotAppProfile(larkAppId)
  }

  listOpenPlatformApps(): Promise<{
    readonly authenticated: boolean
    readonly identity?: LarkOpenPlatformIdentity
    readonly apps: readonly LarkOpenPlatformAppSummary[]
  }> {
    return this.provisioner.listOpenPlatformApps()
  }

  fetchOpenPlatformAppCredentials(larkAppId: string): Promise<LarkOpenPlatformAppCredentials> {
    return this.provisioner.fetchOpenPlatformAppCredentials(larkAppId)
  }

  startAutoCreateBot(
    input: AutoCreateBotRequest,
    onCreated: (created: AutoCreatedBotCredentials) => Promise<void>,
  ): LarkQrJobView {
    const jobId = `bot-${randomUUID()}`
    const initial = this.registerJob({
      jobId,
      status: 'working',
      stepMessage: '正在检查飞书登录态…',
    })
    if (input.mode === 'device_flow') {
      void this.provisioner.runSdkDeviceFlowCreate(jobId, input, onCreated, this.updateJobBound)
    } else {
      void this.provisioner.runOpenPlatformCreate(jobId, input, onCreated, this.updateJobBound)
    }
    return this.jobs.get(jobId) ?? initial
  }

  syncBotBaseInfo(
    larkAppId: string,
    desired: { readonly name?: string; readonly description?: string; readonly avatarUrl?: string },
  ): Promise<{
    readonly synced: boolean
    readonly skipped?: boolean
    readonly avatarUrl?: string
    readonly message?: string
  }> {
    return this.provisioner.syncBotBaseInfo(larkAppId, desired)
  }

  uploadAndSyncBotAvatar(
    larkAppId: string,
    imageBytes: Uint8Array,
    fileName?: string,
  ): Promise<{ readonly synced: boolean; readonly avatarUrl?: string; readonly message?: string }> {
    return this.provisioner.uploadAndSyncBotAvatar(larkAppId, imageBytes, fileName)
  }

  inspectAppCallbackConfig(larkAppId: string): Promise<LarkCardCallbackStatus | undefined> {
    return this.provisioner.inspectAppCallbackConfig(larkAppId)
  }

  syncAppBaselineEvents(
    larkAppId: string,
    options: LarkBaselineEventSyncOptions = {},
  ): Promise<LarkBaselineEventSyncResult> {
    return this.provisioner.syncAppBaselineEvents(larkAppId, options)
  }

  private readonly updateJobBound = (jobId: string, patch: Partial<LarkQrJobView>): void => {
    this.updateJob(jobId, patch)
  }

  private registerJob(initial: LarkQrJobView, now = Date.now()): LarkQrJobView {
    this.pruneJobs(now)
    this.jobs.set(initial.jobId, initial)
    this.jobUpdatedAt.set(initial.jobId, now)
    this.pruneJobs(now)
    return initial
  }

  private updateJob(jobId: string, patch: Partial<LarkQrJobView>): void {
    const cur = this.jobs.get(jobId)
    if (!cur) return
    const now = Date.now()
    this.jobs.set(jobId, { ...cur, ...patch })
    this.jobUpdatedAt.set(jobId, now)
    if (patch.status && isTerminalJobStatus(patch.status)) {
      this.pruneJobs(now)
    }
  }

  private pruneJobs(now = Date.now()): void {
    for (const [id, job] of this.jobs) {
      const updatedAt = this.jobUpdatedAt.get(id) ?? now
      const ttl = isTerminalJobStatus(job.status)
        ? PLATFORM_JOB_TERMINAL_TTL_MS
        : PLATFORM_JOB_STALE_ACTIVE_TTL_MS
      if (now - updatedAt >= ttl) {
        this.jobs.delete(id)
        this.jobUpdatedAt.delete(id)
      }
    }
    while (this.jobs.size > MAX_PLATFORM_JOBS) {
      let evictId: string | undefined
      for (const [id, job] of this.jobs) {
        if (isTerminalJobStatus(job.status)) {
          evictId = id
          break
        }
      }
      if (!evictId) break
      this.jobs.delete(evictId)
      this.jobUpdatedAt.delete(evictId)
    }
  }

  private async runOpenPlatformQrFlow(jobId: string): Promise<void> {
    try {
      const { client } = await this.consoleClient.performInteractiveQrLogin(
        jobId,
        this.updateJobBound,
      )
      this.updateJob(jobId, {
        status: 'succeeded',
        stepMessage: client.identity
          ? `已登录：${client.identity.userName}（${client.identity.tenantName}）`
          : '飞书开放平台登录成功',
        ...(client.identity ? { identity: client.identity } : {}),
      })
    } catch (err) {
      const expired = Boolean((err as { expired?: boolean })?.expired)
      this.updateJob(jobId, {
        status: expired ? 'expired' : 'failed',
        stepMessage: err instanceof Error ? err.message : String(err),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
