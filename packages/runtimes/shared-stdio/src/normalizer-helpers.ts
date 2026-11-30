export type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as JsonRecord
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return '{}'
  }
}

export function firstLine(text: string, maxLen?: number): string {
  const trimmed = text.trim()
  const nl = trimmed.indexOf('\n')
  const line = (nl === -1 ? trimmed : trimmed.slice(0, nl)).replace(/\r$/, '')
  return maxLen !== undefined && line.length > maxLen ? line.slice(0, maxLen) : line
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

/**
 * Unwraps shell wrapper invocations such as `["/bin/zsh", "-lc", "git status"]`
 * or `"/bin/zsh -lc 'git status'"` so terminal cards display the clean command.
 */
export function unwrapShellCommand(raw: unknown): string {
  if (Array.isArray(raw)) {
    const parts = raw.filter((v): v is string => typeof v === 'string')
    if (parts.length >= 3 && /^-(?:l?c|cl)$/.test(parts[1] ?? '')) {
      return parts[2] ?? ''
    }
    return parts.join(' ')
  }
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  const match =
    /^(?:\/usr\/bin\/env\s+)?(?:\S*\/)?(?:zsh|bash|sh)\s+-(?:l?c|cl)\s+([\s\S]+)$/.exec(
      trimmed,
    )
  if (!match?.[1]) return trimmed
  const inner = match[1].trim()
  if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
    const body = inner.slice(1, -1)
    if (!body.replace(/'\\''/g, '').includes("'")) return body.replace(/'\\''/g, "'")
  }
  if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) {
    const body = inner.slice(1, -1)
    if (!/(?<!\\)"/.test(body)) return body.replace(/\\(["\\$`])/g, '$1')
  }
  return inner
}
