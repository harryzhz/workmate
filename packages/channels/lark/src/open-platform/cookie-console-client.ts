import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { OpenPlatformConsoleClient } from '../open-platform-events.js'
import { renderQrSvgDataUrl } from '../qr-svg.js'
import {
  ACCOUNTS_ORIGIN,
  ASK_ORIGIN,
  OPEN_ORIGIN,
  asRecord,
  pickStr,
  writePrivateJson,
  type LarkOpenPlatformIdentity,
  type LarkOpenPlatformStatus,
  type PlatformJobUpdater,
  type StoredWebCookie,
} from './types.js'

const QR_LOGIN_APP_ID = '12'
const OPEN_PLATFORM_STATUS_CACHE_TTL_MS = 60_000
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
const QR_COMMON_HEADERS = {
  'x-api-version': '1.0.28',
  'x-device-info':
    'device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false',
  'x-locale': 'zh-CN',
  'x-terminal-type': '2',
}

export interface LoadedConsoleClient {
  readonly client: OpenPlatformConsoleClient
  readonly cookies: StoredWebCookie[]
  readonly source: 'local_cache' | 'cli_cache'
}

function pruneCookies(cookies: readonly StoredWebCookie[]): StoredWebCookie[] {
  const now = Date.now()
  return cookies.filter((c) => c.name && (c.expiresAt === undefined || c.expiresAt > now))
}

function domainMatches(hostname: string, cookie: StoredWebCookie): boolean {
  const host = hostname.toLowerCase()
  const dom = cookie.domain.toLowerCase().replace(/^\.+/, '')
  if (cookie.hostOnly) return host === dom
  return host === dom || host.endsWith(`.${dom}`)
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  const norm = cookiePath || '/'
  if (reqPath === norm) return true
  if (!reqPath.startsWith(norm)) return false
  return norm.endsWith('/') || reqPath[norm.length] === '/'
}

function splitSetCookie(raw: string | null): string[] {
  if (!raw) return []
  return raw
    .split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/g)
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseSetCookie(urlStr: string, raw: string): StoredWebCookie | undefined {
  const parts = raw
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
  const first = parts.shift()
  if (!first) return undefined
  const eq = first.indexOf('=')
  if (eq <= 0) return undefined
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()
  const url = new URL(urlStr)

  let domain = url.hostname.toLowerCase()
  let hostOnly = true
  let path = '/'
  let secure = false
  let httpOnly = false
  let expiresAt: number | undefined

  for (const attr of parts) {
    const idx = attr.indexOf('=')
    const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase()
    const v = idx >= 0 ? attr.slice(idx + 1).trim() : ''
    if (k === 'domain' && v) {
      domain = v.toLowerCase().replace(/^\.+/, '')
      hostOnly = false
    } else if (k === 'path' && v.startsWith('/')) {
      path = v
    } else if (k === 'secure') {
      secure = true
    } else if (k === 'httponly') {
      httpOnly = true
    } else if (k === 'max-age') {
      const sec = Number(v)
      if (Number.isFinite(sec)) expiresAt = Date.now() + sec * 1000
    } else if (k === 'expires' && expiresAt === undefined) {
      const ms = Date.parse(v)
      if (Number.isFinite(ms)) expiresAt = ms
    }
  }

  return {
    name,
    value,
    domain,
    path,
    secure,
    httpOnly,
    hostOnly,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

class CookieJar {
  private list: StoredWebCookie[]

  constructor(initial: readonly StoredWebCookie[] = []) {
    this.list = pruneCookies(initial)
  }

  toJSON(): StoredWebCookie[] {
    this.list = pruneCookies(this.list)
    return [...this.list]
  }

  headerFor(urlStr: string): string {
    const url = new URL(urlStr)
    return pruneCookies(this.list)
      .filter((c) => {
        if (c.secure && url.protocol !== 'https:') return false
        if (!domainMatches(url.hostname, c)) return false
        return pathMatches(url.pathname || '/', c.path || '/')
      })
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ')
  }

  async fetch(
    urlStr: string,
    init: RequestInit = {},
    fetcher: typeof fetch = fetch,
    maxRedirects = 10,
  ): Promise<{ response: Response; finalUrl: string }> {
    let current = urlStr
    let referer: string | undefined
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const headers = new Headers(init.headers)
      const cookie = this.headerFor(current)
      if (cookie) headers.set('cookie', cookie)
      if (!headers.has('user-agent')) headers.set('user-agent', BROWSER_UA)
      if (referer && !headers.has('referer')) headers.set('referer', referer)

      const res = await fetcher(current, { ...init, headers, redirect: 'manual' })
      this.absorb(current, res.headers)
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) return { response: res, finalUrl: current }
        referer = current
        current = new URL(loc, current).toString()
        continue
      }
      return { response: res, finalUrl: current }
    }
    throw new Error('Too many redirects')
  }

  private absorb(urlStr: string, headers: Headers): void {
    const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie
    const rawList =
      typeof getSetCookie === 'function'
        ? getSetCookie.call(headers)
        : splitSetCookie(headers.get('set-cookie'))
    for (const raw of rawList) {
      const parsed = parseSetCookie(urlStr, raw)
      if (!parsed) continue
      const idx = this.list.findIndex(
        (c) => c.name === parsed.name && c.domain === parsed.domain && c.path === parsed.path,
      )
      if (parsed.expiresAt !== undefined && parsed.expiresAt <= Date.now()) {
        if (idx >= 0) this.list.splice(idx, 1)
        continue
      }
      if (idx >= 0) this.list[idx] = parsed
      else this.list.push(parsed)
    }
  }
}

function extractBalancedJson(source: string, startIndex: number): string | undefined {
  let depth = 0
  let inStr = false
  let esc = false
  let began = false
  let beginIdx = startIndex
  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i]!
    if (!began) {
      if (/\s/.test(ch)) continue
      if (ch !== '{') return undefined
      began = true
      beginIdx = i
      depth = 1
      continue
    }
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(beginIdx, i + 1)
    }
  }
  return undefined
}

function extractCsrfAndIdentity(html: string): {
  csrfToken?: string
  identity?: LarkOpenPlatformIdentity
} {
  const csrfMatch =
    /\bwindow\.csrfToken\s*=\s*(['"])([^'"]+)\1/.exec(html) ??
    /\bcsrfToken\s*:\s*(['"])([^'"]+)\1/.exec(html)
  const csrfToken = csrfMatch?.[2]

  let identity: LarkOpenPlatformIdentity | undefined
  const userMatch = /\bwindow\.user\s*=\s*/.exec(html)
  if (userMatch) {
    const rawJson = extractBalancedJson(html, userMatch.index + userMatch[0].length)
    if (rawJson) {
      try {
        const u = asRecord(JSON.parse(rawJson))
        const userId = pickStr(u, ['id', 'userId', 'user_id'])
        const userName =
          pickStr(u, ['name', 'userName', 'user_name']) ??
          pickStr(asRecord(u.displayName), ['value'])
        const tenantId = pickStr(u, ['tenantId', 'tenant_id'])
        const tenantName =
          pickStr(asRecord(u.tenantDisplayName), ['value']) ??
          pickStr(u, ['tenantName', 'tenant_name'])
        const email = pickStr(u, ['email'])
        if (userId && userName && tenantId && tenantName) {
          identity = {
            userId,
            userName,
            ...(email ? { email } : {}),
            tenantId,
            tenantName,
          }
        }
      } catch {
        // Ignore malformed window.user.
      }
    }
  }

  return {
    ...(csrfToken ? { csrfToken } : {}),
    ...(identity ? { identity } : {}),
  }
}

async function openConsoleClient(
  cookies: readonly StoredWebCookie[],
  fetcher: typeof fetch = fetch,
): Promise<OpenPlatformConsoleClient | undefined> {
  if (cookies.length === 0) return undefined
  const jar = new CookieJar(cookies)
  const { response, finalUrl } = await jar.fetch(`${OPEN_ORIGIN}/app`, { method: 'GET' }, fetcher)
  if (!response.ok) return undefined
  const html = await response.text()
  const { csrfToken, identity } = extractCsrfAndIdentity(html)
  if (!csrfToken) return undefined
  const apiOrigin = new URL(finalUrl).origin

  const call = async (
    path: string,
    body?: NonNullable<RequestInit['body']>,
    contentType?: string,
  ): Promise<Record<string, unknown>> => {
    const { response: r } = await jar.fetch(
      `${apiOrigin}${path}`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json, text/plain, */*',
          origin: apiOrigin,
          referer: finalUrl,
          'x-csrf-token': csrfToken,
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      },
      fetcher,
    )
    const json = asRecord(await r.json().catch(() => ({})))
    if (!r.ok || (typeof json.code === 'number' && json.code !== 0)) {
      const msg = pickStr(json, ['msg', 'message']) ?? `HTTP ${r.status}`
      throw new Error(`${path}: ${msg}`)
    }
    return json
  }

  return {
    apiOrigin,
    ...(identity ? { identity } : {}),
    postJson: (path, body) =>
      call(
        path,
        body === undefined ? undefined : JSON.stringify(body),
        body === undefined ? undefined : 'application/json',
      ),
    postForm: (path, form) => call(path, form),
  }
}

/**
 * Manages Lark Open Platform cookie persistence, console QR login polling,
 * cached session inspection, and CSRF-authenticated console HTTP RPCs.
 */
export class LarkCookieConsoleClient {
  private readonly sessionPath: string
  private readonly cliFallbackSessionPath: string
  private cachedIdentity?: LarkOpenPlatformIdentity
  private lastConsoleOrigin?: string
  private statusCache?: { readonly fetchedAtMs: number; readonly status: LarkOpenPlatformStatus }
  private statusInFlight?: Promise<LarkOpenPlatformStatus>
  private statusCacheEpoch = 0

  constructor(
    dataDir: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.sessionPath = join(dataDir, 'open-platform-session.json')
    this.cliFallbackSessionPath = process.env.LARK_OPEN_PLATFORM_SESSION_FILE?.trim() || ''
  }

  getCachedIdentity(): LarkOpenPlatformIdentity | undefined {
    return this.cachedIdentity
  }

  getLastConsoleOrigin(): string | undefined {
    return this.lastConsoleOrigin
  }

  getConsoleOrigin(): string {
    return this.lastConsoleOrigin || OPEN_ORIGIN
  }

  invalidateSessionCache(): void {
    this.statusCacheEpoch += 1
    this.statusCache = undefined
    this.statusInFlight = undefined
  }

  async inspectSession(options?: { readonly force?: boolean }): Promise<LarkOpenPlatformStatus> {
    const force = Boolean(options?.force)
    if (
      !force &&
      this.statusCache &&
      Date.now() - this.statusCache.fetchedAtMs < OPEN_PLATFORM_STATUS_CACHE_TTL_MS
    ) {
      return this.statusCache.status
    }
    if (!force && this.statusInFlight) {
      return this.statusInFlight
    }
    const epoch = this.statusCacheEpoch
    const task = (async (): Promise<LarkOpenPlatformStatus> => {
      const loaded = await this.loadValidClient()
      const status: LarkOpenPlatformStatus = loaded
        ? {
            authenticated: true,
            source: loaded.source,
            ...(loaded.client.identity ? { identity: loaded.client.identity } : {}),
          }
        : {
            authenticated: false,
            message: '尚未登录飞书开放平台，扫码登录后可一键创建智能体并同步签名信息',
          }
      if (this.statusCacheEpoch === epoch) {
        this.statusCache = { fetchedAtMs: Date.now(), status }
      }
      return status
    })()
    this.statusInFlight = task
    try {
      return await task
    } finally {
      if (this.statusInFlight === task) {
        this.statusInFlight = undefined
      }
    }
  }

  logout(): void {
    this.cachedIdentity = undefined
    this.invalidateSessionCache()
    try {
      if (existsSync(this.sessionPath)) unlinkSync(this.sessionPath)
    } catch {
      // Ignore unlink failure.
    }
  }

  async loadValidClient(): Promise<LoadedConsoleClient | undefined> {
    const localCookies = this.readCookieFile(this.sessionPath)
    if (localCookies.length > 0) {
      const client = await openConsoleClient(localCookies, this.fetcher).catch(() => undefined)
      if (client) {
        this.lastConsoleOrigin = client.apiOrigin
        if (client.identity) this.cachedIdentity = client.identity
        return { client, cookies: localCookies, source: 'local_cache' }
      }
    }
    const cliCookies = this.readCookieFile(this.cliFallbackSessionPath)
    if (cliCookies.length > 0) {
      const client = await openConsoleClient(cliCookies, this.fetcher).catch(() => undefined)
      if (client) {
        this.lastConsoleOrigin = client.apiOrigin
        if (client.identity) this.cachedIdentity = client.identity
        writePrivateJson(this.sessionPath, { cookies: cliCookies })
        return { client, cookies: cliCookies, source: 'cli_cache' }
      }
    }
    return undefined
  }

  async performInteractiveQrLogin(
    jobId: string,
    updateJob: PlatformJobUpdater,
  ): Promise<{
    cookies: StoredWebCookie[]
    client: OpenPlatformConsoleClient
  }> {
    const jar = new CookieJar()
    const redirectUri = `${ASK_ORIGIN}/`
    const initEndpoint = `${ACCOUNTS_ORIGIN}/accounts/qrlogin/init?_r${10000 + Math.floor(Math.random() * 80000)}=${Date.now()}`
    const { response: initRes } = await jar.fetch(
      initEndpoint,
      {
        method: 'POST',
        headers: {
          ...QR_COMMON_HEADERS,
          'x-app-id': QR_LOGIN_APP_ID,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ biz_type: null, redirect_uri: redirectUri }),
      },
      this.fetcher,
    )
    const initData = asRecord(await initRes.json())
    if (initData.code !== 0) {
      throw new Error(pickStr(initData, ['message', 'msg']) ?? '初始化飞书扫码登录失败')
    }
    const token = pickStr(asRecord(asRecord(initData.data).step_info), ['token'])
    const flowKey = initRes.headers.get('x-flow-key') ?? ''
    if (!token || !flowKey) {
      throw new Error('飞书扫码初始化缺少 token 或 flowKey')
    }

    const qrPayload = JSON.stringify({ qrlogin: { token } })
    const qrSvgDataUrl = renderQrSvgDataUrl(qrPayload)
    updateJob(jobId, {
      status: 'waiting_scan',
      stepMessage: '请使用手机飞书 App 扫码登录开放平台',
      qrSvgDataUrl,
    })

    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500))
      const pollUrl = `${ACCOUNTS_ORIGIN}/accounts/qrlogin/polling?_r${10000 + Math.floor(Math.random() * 80000)}=${Date.now()}`
      const { response: pollRes } = await jar.fetch(
        pollUrl,
        {
          method: 'POST',
          headers: {
            ...QR_COMMON_HEADERS,
            'x-app-id': QR_LOGIN_APP_ID,
            'x-flow-key': flowKey,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ biz_type: null }),
        },
        this.fetcher,
      )
      const pollData = asRecord(await pollRes.json())
      if (pollData.code !== 0) {
        throw new Error(pickStr(pollData, ['message', 'msg']) ?? '扫码状态轮询失败')
      }
      const inner = asRecord(pollData.data)
      const stepInfo = asRecord(inner.step_info)
      const nextStep = pickStr(inner, ['next_step'])
      const statusNum = typeof stepInfo.status === 'number' ? stepInfo.status : 0

      if (statusNum === 2) {
        updateJob(jobId, {
          status: 'scanned',
          stepMessage: '已扫码，请在手机飞书上点击确认登录…',
        })
      } else if (statusNum === 5) {
        throw Object.assign(new Error('二维码已过期，请重新获取'), { expired: true })
      }

      if (nextStep === 'enter_app') {
        const crossUri = pickStr(stepInfo, ['cross_login_uri'])
        if (crossUri) {
          await jar.fetch(crossUri, { method: 'GET' }, this.fetcher)
        }
        await jar.fetch(redirectUri, { method: 'GET' }, this.fetcher)
        const cookies = jar.toJSON()
        const client = await openConsoleClient(cookies, this.fetcher)
        if (!client) {
          throw new Error('扫码完成，但未能获取开放平台控制台凭证')
        }
        this.lastConsoleOrigin = client.apiOrigin
        if (client.identity) this.cachedIdentity = client.identity
        writePrivateJson(this.sessionPath, { cookies })
        this.statusCache = {
          fetchedAtMs: Date.now(),
          status: {
            authenticated: true,
            source: 'local_cache',
            ...(client.identity ? { identity: client.identity } : {}),
          },
        }
        return { cookies, client }
      }
    }
    throw Object.assign(new Error('等待扫码超时'), { expired: true })
  }

  private readCookieFile(path: string): StoredWebCookie[] {
    if (!path || !existsSync(path)) return []
    try {
      const parsed = asRecord(JSON.parse(readFileSync(path, 'utf8')))
      if (!Array.isArray(parsed.cookies)) return []
      return pruneCookies(parsed.cookies as StoredWebCookie[])
    } catch {
      return []
    }
  }
}
