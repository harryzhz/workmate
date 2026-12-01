import type { SessionPreviewToolCall } from '../types.js'

export const DRAWER_WIDTH_STORAGE_KEY = 'workmate.session-preview-drawer.width'
export const MIN_DRAWER_WIDTH = 460
export const MAX_DRAWER_WIDTH = 1320
export const VIEWPORT_EDGE_MARGIN = 48
export const DEFAULT_DRAWER_RATIO = 0.6
export const DEFAULT_DRAWER_MIN = 680
export const DEFAULT_DRAWER_MAX = 980

export function clampDrawerWidth(width: number, viewportWidth: number): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440
  const maxAllowed = Math.max(320, Math.min(MAX_DRAWER_WIDTH, Math.floor(safeViewport - VIEWPORT_EDGE_MARGIN)))
  const minAllowed = Math.min(MIN_DRAWER_WIDTH, maxAllowed)
  if (!Number.isFinite(width)) return minAllowed
  return Math.round(Math.max(minAllowed, Math.min(maxAllowed, width)))
}

export function computeDefaultDrawerWidth(viewportWidth: number): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440
  const preferred = Math.min(DEFAULT_DRAWER_MAX, Math.max(DEFAULT_DRAWER_MIN, Math.round(safeViewport * DEFAULT_DRAWER_RATIO)))
  return clampDrawerWidth(preferred, safeViewport)
}

export function readPersistedDrawerWidth(
  viewportWidth: number,
  storage?: Pick<Storage, 'getItem'>,
): number | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = store?.getItem(DRAWER_WIDTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return clampDrawerWidth(parsed, viewportWidth)
  } catch {
    return null
  }
}

export function writePersistedDrawerWidth(
  width: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    if (!store) return
    if (width === null) {
      store.removeItem(DRAWER_WIDTH_STORAGE_KEY)
      return
    }
    if (Number.isFinite(width) && width > 0) {
      store.setItem(DRAWER_WIDTH_STORAGE_KEY, String(Math.round(width)))
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

/**
 * Extracts a clean single-line excerpt for collapsed input / thinking disclosures
 * without leaking raw XML wrapper tags or Markdown formatting syntax.
 */
export function extractCleanInputExcerpt(text: string, maxLen = 96): string {
  const clean = text
    .split('\n')
    .map((line) =>
      line
        .replace(/<\/?[a-zA-Z][\w:-]*(?:\s[^>]*)?>/g, '')
        .replace(/^#+\s+/, '')
        .replace(/^[-*•]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .find((line) => line.length > 0)
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}…` : clean
}

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'sh',
  'zsh',
  'run_command',
  'exec',
  'execute',
  'execute_command',
  'terminal',
  'command',
])

export interface ParsedShellCommand {
  readonly command: string
  readonly cwd?: string
}

/**
 * Recognizes shell execution tools and parses their command string for native TerminalBlock rendering.
 */
export function extractShellCommandFromTool(tool: SessionPreviewToolCall): ParsedShellCommand | null {
  const normalizedName = tool.name.trim().toLowerCase()
  const looksLikeShell =
    SHELL_TOOL_NAMES.has(normalizedName) ||
    normalizedName.endsWith(':bash') ||
    normalizedName.endsWith('.bash') ||
    normalizedName.endsWith(':shell') ||
    normalizedName.endsWith(':run_command')
  if (!looksLikeShell) return null

  const raw = tool.arguments.trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const command =
      (typeof rec.command === 'string' && rec.command.trim()) ||
      (typeof rec.CommandLine === 'string' && rec.CommandLine.trim()) ||
      (typeof rec.cmd === 'string' && rec.cmd.trim()) ||
      ''
    if (!command) return null
    const cwd =
      (typeof rec.cwd === 'string' && rec.cwd.trim()) ||
      (typeof rec.workdir === 'string' && rec.workdir.trim()) ||
      (typeof rec.workingDirectory === 'string' && rec.workingDirectory.trim()) ||
      undefined
    return cwd ? { command, cwd } : { command }
  } catch {
    return null
  }
}

/**
 * Unwraps JSON-encoded shell tool results (e.g. `{"output":"..."}` or `{"stdout":"...","stderr":"..."}`)
 * so native TerminalBlock displays real multi-line output instead of escaped `\n` strings.
 */
export function unwrapShellToolOutput(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (!trimmed.startsWith('{')) return trimmed
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return trimmed
    const rec = parsed as Record<string, unknown>
    if (typeof rec.output === 'string') return rec.output.trim() || undefined
    const parts = [
      typeof rec.stdout === 'string' && rec.stdout.trim() ? rec.stdout.trimEnd() : null,
      typeof rec.stderr === 'string' && rec.stderr.trim() ? rec.stderr.trimEnd() : null,
    ].filter(Boolean)
    if (parts.length > 0) return parts.join('\n')
  } catch {
    // Non-JSON or truncated JSON payload: display verbatim.
  }
  return trimmed
}
