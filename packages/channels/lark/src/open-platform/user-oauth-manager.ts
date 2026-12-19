import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderQrSvgDataUrl } from '../qr-svg.js'
import {
  ACCOUNTS_ORIGIN,
  OPEN_ORIGIN,
  asRecord,
  pickStr,
  writePrivateJson,
  type LarkUserAuthView,
  type LarkUserOAuthEntry,
  type PlatformJobUpdater,
} from './types.js'

/**
 * Manages per-bot Lark user OAuth device-flow authorization, token persistence,
 * and automatic refresh-token renewal.
 */
export class LarkUserOAuthManager {
  private readonly oauthPath: string
  private readonly oauthTokens = new Map<string, LarkUserOAuthEntry>()

  constructor(
    dataDir: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.oauthPath = join(dataDir, 'user-oauth-tokens.json')
    this.loadOAuthTokens()
  }

  listStatuses(botIds: readonly string[]): LarkUserAuthView[] {
    return botIds.map((botId) => {
      const token = this.oauthTokens.get(botId)
      if (!token) return { botId, authorized: false }
      const valid = Boolean(token.refreshToken || token.expiresAtMs > Date.now() + 30_000)
      return {
        botId,
        authorized: valid,
        expiresAtMs: token.expiresAtMs,
        ...(token.scope ? { scope: token.scope } : {}),
      }
    })
  }

  revoke(botId: string): boolean {
    const deleted = this.oauthTokens.delete(botId)
    if (deleted) this.persistOAuthTokens()
    return deleted
  }

  async getValidAccessToken(
    botId: string,
    larkAppId: string,
    larkAppSecret: string,
  ): Promise<string | undefined> {
    const entry = this.oauthTokens.get(botId)
    if (!entry) return undefined
    if (entry.expiresAtMs > Date.now() + 60_000) {
      return entry.accessToken
    }
    if (!entry.refreshToken) return undefined

    try {
      const res = await this.fetcher(`${OPEN_ORIGIN}/open-apis/authen/v2/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: larkAppId,
          client_secret: larkAppSecret,
          refresh_token: entry.refreshToken,
        }),
      })
      const data = asRecord(await res.json().catch(() => ({})))
      const accessToken = pickStr(data, ['access_token'])
      if (!res.ok || !accessToken) return undefined
      const refreshToken = pickStr(data, ['refresh_token']) ?? entry.refreshToken
      const expiresIn = Number(data.expires_in) || 7200
      const updated: LarkUserOAuthEntry = {
        ...entry,
        accessToken,
        refreshToken,
        expiresAtMs: Date.now() + expiresIn * 1000,
        updatedAtMs: Date.now(),
      }
      this.oauthTokens.set(botId, updated)
      this.persistOAuthTokens()
      return accessToken
    } catch {
      return undefined
    }
  }

  async getAnyValidAccessToken(
    bots: readonly { readonly id: string; readonly larkAppId: string; readonly larkAppSecret: string }[],
    preferredBotId?: string,
  ): Promise<{ readonly botId: string; readonly accessToken: string } | undefined> {
    const ordered = preferredBotId
      ? [
          ...bots.filter((b) => b.id === preferredBotId),
          ...bots.filter((b) => b.id !== preferredBotId),
        ]
      : [...bots]
    for (const bot of ordered) {
      const token = await this.getValidAccessToken(bot.id, bot.larkAppId, bot.larkAppSecret)
      if (token) return { botId: bot.id, accessToken: token }
    }
    return undefined
  }

  async runDeviceFlow(
    jobId: string,
    botId: string,
    larkAppId: string,
    larkAppSecret: string,
    updateJob: PlatformJobUpdater,
  ): Promise<void> {
    try {
      const basic = Buffer.from(`${larkAppId}:${larkAppSecret}`).toString('base64')
      const scope = 'contact:user:search contact:contact.base:readonly offline_access'
      const body = new URLSearchParams({ client_id: larkAppId, scope })
      const res = await this.fetcher(`${ACCOUNTS_ORIGIN}/oauth/v1/device_authorization`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      })
      const data = asRecord(await res.json().catch(() => ({})))
      const deviceCode = pickStr(data, ['device_code'])
      const verifyUrl = pickStr(data, ['verification_uri_complete', 'verification_uri'])
      if (!res.ok || !deviceCode || !verifyUrl) {
        const desc = pickStr(data, ['error_description', 'error', 'msg']) ?? `HTTP ${res.status}`
        throw new Error(`发起用户授权失败：${desc}`)
      }

      const expiresIn = Number(data.expires_in) || 240
      let intervalSec = Math.max(2, Number(data.interval) || 3)
      updateJob(jobId, {
        status: 'waiting_scan',
        stepMessage: '请使用手机飞书扫码授权企业通讯录成员搜索',
        qrSvgDataUrl: renderQrSvgDataUrl(verifyUrl),
        verificationUrl: verifyUrl,
      })

      const deadline = Date.now() + expiresIn * 1000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, intervalSec * 1000))
        const tokenBody = new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
          client_id: larkAppId,
          client_secret: larkAppSecret,
        })
        const pollRes = await this.fetcher(`${OPEN_ORIGIN}/open-apis/authen/v2/oauth/token`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: tokenBody.toString(),
        })
        const pollData = asRecord(await pollRes.json().catch(() => ({})))
        const accessToken = pickStr(pollData, ['access_token'])
        if (accessToken) {
          const refreshToken = pickStr(pollData, ['refresh_token'])
          const tokenExpires = Number(pollData.expires_in) || 7200
          const grantedScope = pickStr(pollData, ['scope'])
          this.oauthTokens.set(botId, {
            botId,
            larkAppId,
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            ...(grantedScope ? { scope: grantedScope } : {}),
            expiresAtMs: Date.now() + tokenExpires * 1000,
            updatedAtMs: Date.now(),
          })
          this.persistOAuthTokens()
          updateJob(jobId, {
            status: 'succeeded',
            stepMessage: '企业通讯录搜索授权成功',
          })
          return
        }
        const errCode = pickStr(pollData, ['error'])
        if (errCode === 'authorization_pending') continue
        if (errCode === 'slow_down') {
          intervalSec += 2
          continue
        }
        if (errCode === 'expired_token') {
          throw Object.assign(new Error('授权二维码已过期'), { expired: true })
        }
        if (errCode) {
          throw new Error(pickStr(pollData, ['error_description']) ?? errCode)
        }
      }
      throw Object.assign(new Error('等待用户扫码授权超时'), { expired: true })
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

  private loadOAuthTokens(): void {
    if (!existsSync(this.oauthPath)) return
    try {
      const raw = asRecord(JSON.parse(readFileSync(this.oauthPath, 'utf8')))
      const list = Array.isArray(raw.tokens) ? raw.tokens : []
      for (const item of list) {
        const rec = asRecord(item)
        const botId = pickStr(rec, ['botId'])
        const larkAppId = pickStr(rec, ['larkAppId'])
        const accessToken = pickStr(rec, ['accessToken'])
        if (!botId || !larkAppId || !accessToken) continue
        this.oauthTokens.set(botId, {
          botId,
          larkAppId,
          accessToken,
          ...(pickStr(rec, ['refreshToken']) ? { refreshToken: pickStr(rec, ['refreshToken'])! } : {}),
          ...(pickStr(rec, ['scope']) ? { scope: pickStr(rec, ['scope'])! } : {}),
          expiresAtMs: Number(rec.expiresAtMs) || 0,
          updatedAtMs: Number(rec.updatedAtMs) || Date.now(),
        })
      }
    } catch {
      // Ignore unreadable oauth file.
    }
  }

  private persistOAuthTokens(): void {
    writePrivateJson(this.oauthPath, {
      tokens: [...this.oauthTokens.values()],
    })
  }
}
