import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const ACCOUNTS_ORIGIN = 'https://accounts.feishu.cn'
export const ASK_ORIGIN = 'https://ask.feishu.cn'
export const OPEN_ORIGIN = 'https://open.feishu.cn'

export interface StoredWebCookie {
  readonly name: string
  readonly value: string
  readonly domain: string
  readonly path: string
  readonly secure: boolean
  readonly httpOnly: boolean
  readonly hostOnly: boolean
  readonly expiresAt?: number
}

export interface LarkOpenPlatformIdentity {
  readonly userId: string
  readonly userName: string
  readonly email?: string
  readonly tenantId: string
  readonly tenantName: string
}

export interface LarkOpenPlatformStatus {
  readonly authenticated: boolean
  readonly source?: 'local_cache' | 'cli_cache'
  readonly identity?: LarkOpenPlatformIdentity
  readonly message?: string
}

export interface LarkQrJobView {
  readonly jobId: string
  readonly status: 'waiting_scan' | 'scanned' | 'working' | 'succeeded' | 'expired' | 'failed'
  readonly stepMessage: string
  readonly qrSvgDataUrl?: string
  readonly verificationUrl?: string
  readonly identity?: LarkOpenPlatformIdentity
  readonly createdBotId?: string
  readonly larkAppId?: string
  readonly error?: string
}

export interface LarkUserOAuthEntry {
  readonly botId: string
  readonly larkAppId: string
  readonly accessToken: string
  readonly refreshToken?: string
  readonly scope?: string
  readonly expiresAtMs: number
  readonly updatedAtMs: number
}

export interface LarkUserAuthView {
  readonly botId: string
  readonly authorized: boolean
  readonly expiresAtMs?: number
  readonly scope?: string
}

export interface AutoCreateBotRequest {
  readonly mode?: 'open_platform' | 'device_flow'
  readonly id?: string
  readonly name: string
  readonly description?: string
}

export interface AutoCreatedBotCredentials {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly larkAppId: string
  readonly larkAppSecret: string
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly creatorEmail?: string
  readonly callbackConfigured?: boolean
}

export interface LarkOpenPlatformAppSummary {
  readonly appId: string
  readonly name: string
  readonly description: string
  readonly avatarUrl?: string
  readonly hasBotAbility: boolean
  readonly abilities: readonly string[]
  readonly appStatus: number
  readonly version?: string
  readonly role?: number
  readonly updateTime?: number
}

export interface LarkOpenPlatformAppCredentials {
  readonly appId: string
  readonly appSecret: string
  readonly name: string
  readonly description: string
  readonly avatarUrl?: string
  readonly hasBotAbility: boolean
}

export type PlatformJobUpdater = (jobId: string, patch: Partial<LarkQrJobView>) => void

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function pickStr(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

export function writePrivateJson(filePath: string, payload: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Best-effort POSIX permission.
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, filePath)
    chmodSync(filePath, 0o600)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // Ignore cleanup error.
    }
    throw err
  }
}
