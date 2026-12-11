import { createHash } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type {
  RuntimeQuotaWindow,
  RuntimeQuotaWindowKind,
} from './types.js'

const WINDOW_KIND_RANK: Readonly<Record<RuntimeQuotaWindowKind, number>> = {
  five_hour: 0,
  weekly: 1,
  daily: 2,
  monthly: 3,
  other: 4,
}

const KNOWN_PLAN_NAMES: Readonly<Record<string, string>> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  ultra: 'Ultra',
  edu: 'Edu',
  go: 'Go',
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const HOST_PATH_RE = /(?:\/Users\/|\/home\/|\/private\/var\/|C:\\Users\\)[^\s'"`,;)]+/gi
const TOKEN_LIKE_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  const clamped = Math.max(0, Math.min(100, value))
  return Math.round(clamped * 10) / 10
}

/**
 * One-way truncated fingerprint for server-side cross-profile deduplication.
 * Raw account IDs and emails never leave the probe layer.
 */
export function computeAccountFingerprint(runtimeId: string, rawAccountId: string): string {
  return createHash('sha256')
    .update(`${runtimeId}|${rawAccountId.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 12)
}

export function stripPiiText(raw: string): string {
  return raw
    .replace(EMAIL_RE, '[redacted]')
    .replace(TOKEN_LIKE_RE, '[redacted]')
    .replace(HOST_PATH_RE, '[path]')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizePlanName(raw: unknown): string | undefined {
  const str = asNonEmptyString(raw)
  if (!str) return undefined
  if (EMAIL_RE.test(str)) {
    EMAIL_RE.lastIndex = 0
    return undefined
  }
  EMAIL_RE.lastIndex = 0
  const cleaned = str
    .replace(/^(?:claude|chatgpt|openai|gemini|antigravity|trae)[_\s-]+/i, '')
    .replace(/[_\s-]+(?:plan|tier|subscription)$/i, '')
    .trim()
  if (!cleaned) return undefined
  const lower = cleaned.toLowerCase()
  if (lower === 'unknown' || lower === 'none' || lower === 'default' || lower === 'null') {
    return undefined
  }
  const known = KNOWN_PLAN_NAMES[lower]
  if (known) return known
  const sanitized = stripPiiText(cleaned)
  if (!sanitized || sanitized.includes('[redacted]') || sanitized.length > 32) return undefined
  return sanitized.charAt(0).toUpperCase() + sanitized.slice(1)
}

export function formatCreditBalance(raw: unknown): string | undefined {
  const num = asFiniteNumber(raw)
  if (num !== undefined) {
    if (num < 0) return undefined
    const rounded = Math.round(num * 100) / 100
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '')
  }
  const str = asNonEmptyString(raw)
  if (!str) return undefined
  const clean = stripPiiText(str)
  if (!clean || clean.includes('[redacted]') || clean.length > 24) return undefined
  return clean
}

export function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isFinite(n) && n > 0) {
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
      }
      return undefined
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

export function classifyWindowByDurationMins(
  mins: number | undefined,
  fallbackLabel = '额度窗口',
): { readonly kind: RuntimeQuotaWindowKind; readonly label: string } {
  if (mins === undefined || !Number.isFinite(mins) || mins <= 0) {
    return { kind: 'other', label: fallbackLabel }
  }
  if (mins >= 240 && mins <= 360) {
    return { kind: 'five_hour', label: '5 小时窗口' }
  }
  if (mins >= 9_000 && mins <= 11_520) {
    return { kind: 'weekly', label: '周额度' }
  }
  if (mins >= 1_200 && mins <= 1_680) {
    return { kind: 'daily', label: '日额度' }
  }
  if (mins >= 40_000 && mins <= 46_000) {
    return { kind: 'monthly', label: '月额度' }
  }
  if (mins >= 60 && mins % 60 === 0) {
    return { kind: 'other', label: `${Math.round(mins / 60)}h 窗口` }
  }
  return { kind: 'other', label: `${Math.round(mins)}m 窗口` }
}

export function classifyWindowByHint(
  hints: readonly (string | undefined)[],
  fallbackLabel = '额度窗口',
): { readonly kind: RuntimeQuotaWindowKind; readonly label: string } {
  const joined = hints
    .filter((h): h is string => Boolean(h && h.trim()))
    .join(' ')
    .toLowerCase()

  if (/(?:5\s*h|5\s*-?\s*hour|five[_\s-]*hour|5小时|五小时|short[_\s-]*window)/i.test(joined)) {
    return { kind: 'five_hour', label: '5 小时窗口' }
  }
  if (/(?:7\s*d|7\s*-?\s*day|seven[_\s-]*day|week|weekly|周额度|每周)/i.test(joined)) {
    return { kind: 'weekly', label: '周额度' }
  }
  if (/(?:24\s*h|1\s*d|daily|per[_\s-]*day|日额度|每日)/i.test(joined)) {
    return { kind: 'daily', label: '日额度' }
  }
  if (/(?:30\s*d|month|monthly|月额度|每月)/i.test(joined)) {
    return { kind: 'monthly', label: '月额度' }
  }
  const cleanFallback = stripPiiText(fallbackLabel)
  return { kind: 'other', label: cleanFallback || '额度窗口' }
}

export function sortQuotaWindows(
  windows: readonly RuntimeQuotaWindow[],
): readonly RuntimeQuotaWindow[] {
  return [...windows].sort((a, b) => WINDOW_KIND_RANK[a.kind] - WINDOW_KIND_RANK[b.kind])
}

export function sanitizeQuotaError(rawError: unknown): string {
  const raw =
    rawError instanceof Error
      ? rawError.message
      : typeof rawError === 'string'
        ? rawError
        : '订阅额度查询失败'
  const lower = raw.toLowerCase()
  if (lower.includes('not currently available in your location') || lower.includes('eligibility check failed')) {
    return '当前网络地区暂不支持查询额度，请检查网络环境后重试'
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return '额度查询超时，请稍后刷新重试'
  }
  if (lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('fetch failed') || lower.includes('network')) {
    return '网络连接异常，暂时无法获取订阅额度'
  }
  if (lower.includes('429') || lower.includes('rate limit')) {
    return '上游限流，请稍后再试'
  }
  const cleaned = stripPiiText(raw)
    .replace(/^Error:\s*/i, '')
    .slice(0, 120)
    .trim()
  return cleaned || '暂时无法获取订阅额度'
}

function isRunnableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function candidateFilenames(candidate: string, env: NodeJS.ProcessEnv): readonly string[] {
  if (process.platform !== 'win32') return [candidate]
  if (/\.[a-z0-9]+$/i.test(candidate)) return [candidate]
  const rawExts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
  const exts = rawExts.length > 0 ? rawExts : ['.exe', '.cmd', '.bat']
  return [
    candidate,
    ...exts.map((ext) => `${candidate}${ext.toLowerCase()}`),
    ...exts.map((ext) => `${candidate}${ext}`),
  ]
}

/** Return the full executable path if `command` exists and is runnable on `env.PATH`, else `undefined`. */
export function findRunnableBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const variants = candidateFilenames(trimmed, env)
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    for (const variant of variants) {
      if (isRunnableFile(variant)) return variant
    }
    return undefined
  }
  const searchDirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  for (const dir of searchDirs) {
    for (const variant of variants) {
      const fullPath = join(dir, variant)
      if (isRunnableFile(fullPath)) return fullPath
    }
  }
  return undefined
}
