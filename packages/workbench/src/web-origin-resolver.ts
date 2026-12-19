import { networkInterfaces } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { CliAuthEndpoint } from './cli-support.js'
import {
  DEFAULT_CONSOLE_LOGIN_TTL_MS,
  type ConsoleLoginHandoff,
  type IssuedConsoleLoginLink,
} from './console-login.js'
import type { InstanceLock } from './instance-lock.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import { isLoopbackOrigin, type LoopbackSessionHandoff } from './session-handoff.js'
import type { LarkSessionViewerService } from './session-viewer.js'

export interface LiveConnectionLike {
  readonly authenticatedUrl?: (baseUrl: string) => string
  readonly fetch?: unknown
}

export interface WebOriginResolverHost {
  readonly ctx: Context
  readonly publicBaseUrl: string
  readonly enableInstanceLock?: boolean
  readonly instanceLock: InstanceLock
  readonly cliAuth: CliAuthEndpoint
  readonly runtimes: RuntimeCatalog
  readonly sessionHandoff: LoopbackSessionHandoff
  readonly consoleLogin: ConsoleLoginHandoff
  readonly sessionViewer: LarkSessionViewerService
}

function isAuthenticatedEntryUrl(candidateUrl: string, baseUrl: string): boolean {
  try {
    const candidate = new URL(candidateUrl)
    if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return false
    if (candidate.searchParams.has('token') && candidate.searchParams.get('token')?.trim()) {
      return true
    }
    const base = new URL(baseUrl)
    return candidate.href !== base.href && Boolean(candidate.search)
  } catch {
    return false
  }
}

/**
 * Resolves live/advertised Web origins, DSH authenticated entry URLs, read-only
 * guest session URLs, and one-time Console Login handoff links.
 */
export class WebOriginResolver {
  private liveWebOrigin = ''
  private liveConnection?: LiveConnectionLike
  private liveWebServer?: unknown

  constructor(private readonly host: WebOriginResolverHost) {}

  bindLiveWebOrigin(
    origin: string,
    connection?: LiveConnectionLike,
    webServer?: unknown,
  ): void {
    const clean = origin.trim().replace(/\/+$/, '')
    if (!clean) return
    this.liveWebOrigin = clean
    if (connection) {
      this.liveConnection = connection
    }
    if (webServer !== undefined) {
      this.liveWebServer = webServer
    }
    this.persistCliEndpointIfReady()
  }

  persistCliEndpointIfReady(): void {
    if (this.host.enableInstanceLock !== false && !this.host.instanceLock.status().held) {
      return
    }
    // Prefer the live local listener origin so local `workmate` CLI calls talk
    // directly to this process without detouring through an external reverse proxy.
    const targetBase = this.liveWebOrigin || this.host.publicBaseUrl.trim()
    if (targetBase) {
      this.host.cliAuth.updateBaseUrl(targetBase, {
        ambientSessionEnvKeys: this.host.runtimes.listAmbientSessionEnvKeys(),
      })
    }
  }

  /**
   * Checks whether this host can mint an authenticated entry URL without invoking
   * `connection.authenticatedUrl` prematurely on DSH 0.2.2-rc.5.
   */
  canResolveAuthenticatedEntryUrl(baseUrl: string): boolean {
    const conn =
      this.liveConnection ??
      (this.host.ctx.get('connection' as never) as
        | { authenticatedUrl?: (url: string) => string }
        | undefined)
    if (typeof conn?.authenticatedUrl === 'function') return true
    return Boolean(this.resolveAuthenticatedEntryUrl(baseUrl))
  }

  /**
   * Resolves a DSH authenticated entry URL across both:
   * - DSH 0.2.2-rc.5 (`connection.authenticatedUrl(baseUrl)`)
   * - DSH 0.2.3-alpha.2+ (`ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries)`)
   */
  resolveAuthenticatedEntryUrl(baseUrl: string): string | undefined {
    const cleanBase = baseUrl.trim()
    if (!cleanBase) return undefined

    const conn =
      this.liveConnection ??
      (this.host.ctx.get('connection' as never) as
        | { authenticatedUrl?: (url: string) => string }
        | undefined)
    if (typeof conn?.authenticatedUrl === 'function') {
      try {
        const direct = conn.authenticatedUrl(cleanBase)
        if (typeof direct === 'string' && direct.trim()) {
          return direct.trim()
        }
      } catch {
        // Fall through to event-based lookup.
      }
    }

    const webServer = this.liveWebServer ?? this.host.ctx.get('webServer' as never)
    const emitFn = (this.host.ctx as unknown as { emit?: (...args: unknown[]) => void }).emit
    if (typeof emitFn === 'function') {
      const entries: Array<{
        readonly label?: string
        readonly url?: string
        readonly open?: boolean
      }> = []
      try {
        if (webServer !== undefined) {
          emitFn.call(this.host.ctx, webServer, 'webserver/entry-url', cleanBase, entries)
        } else {
          emitFn.call(this.host.ctx, 'webserver/entry-url', cleanBase, entries)
        }
      } catch {
        // Ignore emitter errors and fail closed below.
      }
      const preferred =
        entries.find(
          (entry) =>
            entry?.open !== false &&
            typeof entry?.url === 'string' &&
            isAuthenticatedEntryUrl(entry.url.trim(), cleanBase),
        ) ??
        entries.find(
          (entry) =>
            typeof entry?.url === 'string' &&
            isAuthenticatedEntryUrl(entry.url.trim(), cleanBase),
        )
      if (preferred?.url) {
        return preferred.url.trim()
      }
    }

    return undefined
  }

  getLiveWebOrigin(): string {
    return this.liveWebOrigin
  }

  getAdvertisedWebOrigin(): string {
    return this.resolveWebBaseUrl()
  }

  sessionWebUrl(
    sessionId: string,
    options: { readonly allowGuestViewer?: boolean } = {},
  ): string {
    const base = this.resolveWebBaseUrl()
    if (this.shouldUseLoopbackSessionHandoff(base)) {
      return this.host.sessionHandoff.buildUrl(base, sessionId)
    }
    if (
      options.allowGuestViewer !== false &&
      !isLoopbackOrigin(base) &&
      this.host.sessionViewer.canViewSession(sessionId)
    ) {
      return this.host.sessionViewer.buildViewerUrl(base, sessionId)
    }
    return `${base}/#session=${encodeURIComponent(sessionId)}`
  }

  issueConsoleLoginLink(input: {
    readonly botId: string
    readonly botName: string
    readonly adminOpenId: string
  }): IssuedConsoleLoginLink | undefined {
    const base = this.resolveWebBaseUrl()
    if (!base) return undefined
    if (!this.canResolveAuthenticatedEntryUrl(`${base}/`)) return undefined
    const ticket = this.host.consoleLogin.issue({
      ...input,
      ttlMs: DEFAULT_CONSOLE_LOGIN_TTL_MS,
    })
    return {
      url: this.host.consoleLogin.buildUrl(base, ticket.code),
      origin: base,
      expiresInSec: Math.round((ticket.expiresAtMs - ticket.createdAtMs) / 1000),
      expiresAtMs: ticket.expiresAtMs,
    }
  }

  private shouldUseLoopbackSessionHandoff(base: string): boolean {
    if (!this.liveWebOrigin || !isLoopbackOrigin(base) || !isLoopbackOrigin(this.liveWebOrigin)) {
      return false
    }
    try {
      if (new URL(base).origin !== new URL(this.liveWebOrigin).origin) return false
    } catch {
      return false
    }
    return this.canResolveAuthenticatedEntryUrl(this.liveWebOrigin)
  }

  private resolveWebBaseUrl(): string {
    const explicit = this.host.publicBaseUrl.trim()
    if (explicit) return explicit.replace(/\/+$/, '')
    const webApp = this.host.ctx.get('webApp' as never) as
      | { getAdvertisedUrl?: () => string }
      | undefined
    const advertised = webApp?.getAdvertisedUrl?.()?.trim()
    if (advertised) return advertised.replace(/\/+$/, '')
    const webServer = this.host.ctx.get('webServer' as never) as
      | { getOrigin?: () => string }
      | undefined
    try {
      const origin = webServer?.getOrigin?.()?.trim()
      if (origin) return origin.replace(/\/+$/, '')
    } catch {
      // Listener may not be bound yet.
    }
    if (this.liveWebOrigin) return this.liveWebOrigin
    for (const list of Object.values(networkInterfaces())) {
      for (const addr of list ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          return `http://${addr.address}:3980`
        }
      }
    }
    return 'http://127.0.0.1:3980'
  }
}
