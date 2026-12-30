import {
  PeerArtifactRefSchema,
  type CollabPeerEntry,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkChatMember,
  type PeerArtifactRef,
} from '@workmate/channel-lark'
import type { PendingPeerHandoff, PendingPeerHandoffFile } from './types.js'

export const MAX_PEER_ARTIFACTS = 12
/** Upper bound on total inline base64 file payload persisted in `pending_turns.pending_handoff_json`. */
export const MAX_PERSISTED_HANDOFF_FILES_BASE64_CHARS = 256 * 1024

export interface PeerCollabErrorDetails {
  readonly partialAnswer?: string
  readonly softBrakeReason?: string
  readonly toolCalls?: number
}

export class PeerCollabError extends Error {
  readonly code: string
  readonly status: number
  readonly partialAnswer?: string
  readonly softBrakeReason?: string
  readonly toolCalls?: number

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: PeerCollabErrorDetails,
  ) {
    super(message)
    this.name = 'PeerCollabError'
    this.code = code
    this.status = status
    if (details?.partialAnswer) {
      this.partialAnswer = details.partialAnswer
    }
    if (details?.softBrakeReason) {
      this.softBrakeReason = details.softBrakeReason
    }
    if (typeof details?.toolCalls === 'number' && Number.isFinite(details.toolCalls)) {
      this.toolCalls = details.toolCalls
    }
  }
}

export function handoffFailure(error: unknown): 'unconfirmed' | 'failed' {
  return error instanceof PeerCollabError && error.code === 'peer_handoff_unconfirmed' ? 'unconfirmed' : 'failed'
}

export function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return waitForPeerResult(work, { timeoutMs })
}

export async function waitForPeerResult<T>(
  work: Promise<T>,
  { timeoutMs, signal }: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T | undefined> {
  let stop: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancelled = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined)
    if (signal?.aborted) return stop()
    signal?.addEventListener('abort', stop, { once: true })
    if (timeoutMs !== undefined) {
      timer = setTimeout(stop, timeoutMs)
      timer.unref?.()
    }
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    if (timer) clearTimeout(timer)
    if (stop) signal?.removeEventListener('abort', stop)
  }
}

export function normalizePeerArtifacts(
  raw: readonly unknown[] | undefined,
  maxCount = MAX_PEER_ARTIFACTS,
): PeerArtifactRef[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: PeerArtifactRef[] = []
  for (const item of raw) {
    if (out.length >= maxCount) break
    const parsed = PeerArtifactRefSchema.safeParse(item)
    if (!parsed.success) {
      throw new PeerCollabError(
        'invalid_artifact',
        `产物引用格式无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
        400,
      )
    }
    const cleanValue = parsed.data.value.trim()
    if (!cleanValue) continue
    out.push({
      kind: parsed.data.kind,
      value: cleanValue,
      ...(parsed.data.label?.trim() ? { label: parsed.data.label.trim() } : {}),
    })
  }
  return out
}

export function isPlaceholderLocalOpenId(openId: string | undefined): boolean {
  const clean = openId?.trim() ?? ''
  return !clean || clean.startsWith('local:')
}

/**
 * Single source of truth for deriving a concise bot role brief for collaboration
 * rosters, candidate lists, and team adoption.
 */
export function summarizeBotRole(
  bot: Pick<LarkBotConfig, 'role' | 'description'>,
  maxChars = 80,
): string {
  const roleName = bot.role?.enabled ? bot.role.name.trim() : ''
  if (roleName) return roleName.slice(0, maxChars)
  const descLine = bot.description
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (!descLine) return ''
  const compact = descLine.replace(/\s+/g, ' ')
  return compact.length > maxChars ? `${compact.slice(0, Math.max(1, maxChars - 1)).trim()}…` : compact
}

/**
 * Single source of truth for resolving a target bot's Feishu app-scoped `open_id`
 * from a viewer bot's own group member list (never returning `local:*` placeholders).
 */
export function resolveBotOpenIdInViewerMembers(input: {
  readonly target: {
    readonly id?: string
    readonly localBotId?: string
    readonly name: string
    readonly larkAppId?: string
    readonly sourceOpenId?: string
  }
  readonly viewerBotMembers: readonly LarkChatMember[]
  readonly viewerExistingPeers?: readonly CollabPeerEntry[]
  readonly previousCachedOpenId?: string
}): string | undefined {
  const { target, viewerBotMembers, viewerExistingPeers = [], previousCachedOpenId } = input
  const cleanAppId = target.larkAppId?.trim() || ''
  const cleanTargetBotId = target.localBotId?.trim() || target.id?.trim() || ''
  const cleanSourceOpenId = target.sourceOpenId?.trim() || ''

  if (cleanAppId) {
    const byApp = viewerBotMembers.find(
      (m) => m.larkAppId?.trim() === cleanAppId && !isPlaceholderLocalOpenId(m.openId),
    )
    if (byApp) return byApp.openId.trim()
  }

  const cleanName = target.name.trim()
  if (cleanName) {
    const sameName = viewerBotMembers.filter(
      (m) =>
        m.name.trim() === cleanName &&
        !isPlaceholderLocalOpenId(m.openId) &&
        (!cleanAppId || !m.larkAppId?.trim()),
    )
    if (sameName.length === 1) {
      return sameName[0]!.openId.trim()
    }
  }

  if (cleanSourceOpenId && !isPlaceholderLocalOpenId(cleanSourceOpenId)) {
    const byOpenId = viewerBotMembers.find((m) => m.openId.trim() === cleanSourceOpenId)
    if (byOpenId) return byOpenId.openId.trim()
  }

  const fromExistingPeers = viewerExistingPeers.find(
    (p) =>
      !isPlaceholderLocalOpenId(p.openId) &&
      ((cleanTargetBotId && p.localBotId?.trim() === cleanTargetBotId) ||
        (cleanAppId && p.larkAppId?.trim() === cleanAppId) ||
        (cleanSourceOpenId && p.openId.trim() === cleanSourceOpenId)),
  )
  if (fromExistingPeers) return fromExistingPeers.openId.trim()

  if (!isPlaceholderLocalOpenId(previousCachedOpenId)) {
    return previousCachedOpenId!.trim()
  }
  return undefined
}

export function findLocalBotByPeer(
  query: {
    readonly botId?: string
    readonly localBotId?: string
    readonly openId?: string
    readonly larkAppId?: string
  },
  statuses: readonly LarkBotStatus[],
  bots: readonly LarkBotConfig[],
): { readonly bot: LarkBotConfig; readonly status?: LarkBotStatus } | undefined {
  const cleanBotId = query.botId?.trim() || query.localBotId?.trim()
  if (cleanBotId) {
    const bot = bots.find((b) => b.id === cleanBotId)
    if (bot) {
      const status = statuses.find((s) => s.botId === bot.id)
      return { bot, ...(status ? { status } : {}) }
    }
  }
  const cleanOpenId = query.openId?.trim()
  if (cleanOpenId) {
    const status = statuses.find((s) => s.botOpenId && s.botOpenId === cleanOpenId)
    if (status) {
      const bot = bots.find((b) => b.id === status.botId)
      if (bot) return { bot, status }
    }
  }
  const cleanAppId = query.larkAppId?.trim()
  if (cleanAppId) {
    const bot = bots.find((b) => b.larkAppId === cleanAppId)
    if (bot) {
      const status = statuses.find((s) => s.botId === bot.id)
      return { bot, ...(status ? { status } : {}) }
    }
  }
  return undefined
}

export interface CollabPeerLookupTarget {
  readonly openId: string
  readonly name: string
  readonly localBotId?: string
  readonly larkAppId?: string
}

export function resolveTargetCollabPeer<T extends CollabPeerLookupTarget>(
  peers: readonly T[],
  query: string,
): T | undefined {
  const q = query.trim()
  if (!q) return undefined
  const qLower = q.toLowerCase()
  return (
    peers.find((p) => p.openId === q) ??
    peers.find((p) => p.localBotId && p.localBotId === q) ??
    peers.find((p) => p.larkAppId && p.larkAppId === q) ??
    peers.find((p) => p.name === q) ??
    peers.find((p) => p.name.toLowerCase() === qLower)
  )
}

export function findReciprocalPeerEntry(
  peers: readonly CollabPeerEntry[] | undefined,
  source: {
    readonly botId: string
    readonly larkAppId?: string
    readonly openId?: string
  },
): CollabPeerEntry | undefined {
  if (!peers || peers.length === 0) return undefined
  const cleanOpenId = source.openId?.trim() || ''
  const cleanAppId = source.larkAppId?.trim() || ''
  return peers.find(
    (p) =>
      (cleanOpenId && p.openId === cleanOpenId) ||
      (cleanAppId && p.larkAppId === cleanAppId) ||
      (p.localBotId && p.localBotId === source.botId),
  )
}

function sanitizePersistedHandoffArtifacts(raw: unknown): PeerArtifactRef[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: PeerArtifactRef[] = []
  for (const item of raw) {
    if (out.length >= MAX_PEER_ARTIFACTS) break
    const parsed = PeerArtifactRefSchema.safeParse(item)
    if (!parsed.success) continue
    const cleanValue = parsed.data.value.trim()
    if (!cleanValue) continue
    out.push({
      kind: parsed.data.kind,
      value: cleanValue,
      ...(parsed.data.label?.trim() ? { label: parsed.data.label.trim() } : {}),
    })
  }
  return out
}

function sanitizePersistedHandoffFiles(raw: unknown): PendingPeerHandoffFile[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: PendingPeerHandoffFile[] = []
  let totalChars = 0
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as { readonly fileName?: unknown; readonly dataBase64?: unknown }
    const fileName = typeof candidate.fileName === 'string' ? candidate.fileName.trim() : ''
    const dataBase64 = typeof candidate.dataBase64 === 'string' ? candidate.dataBase64.trim() : ''
    if (!fileName || !dataBase64) continue
    if (totalChars + dataBase64.length > MAX_PERSISTED_HANDOFF_FILES_BASE64_CHARS) {
      // Omit oversized inline file payloads from SQLite while keeping handoff metadata & artifacts intact.
      continue
    }
    totalChars += dataBase64.length
    out.push({ fileName, dataBase64 })
  }
  return out
}

/**
 * Normalizes a `PendingPeerHandoff` for SQLite persistence (`pending_turns.pending_handoff_json`),
 * preserving all routing/summary/artifact metadata while stripping oversized inline file blobs.
 */
export function normalizePendingHandoffForPersistence(
  input?: PendingPeerHandoff | null,
): PendingPeerHandoff | undefined {
  if (!input || typeof input !== 'object') return undefined
  const targetOpenId = typeof input.targetOpenId === 'string' ? input.targetOpenId.trim() : ''
  const targetName = typeof input.targetName === 'string' ? input.targetName.trim() : ''
  const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
  const mode = input.mode === 'local' || input.mode === 'feishu' ? input.mode : undefined
  if (!targetOpenId || !targetName || !summary || !mode) return undefined
  const targetLocalBotId =
    typeof input.targetLocalBotId === 'string' ? input.targetLocalBotId.trim() : ''
  const targetAppId = typeof input.targetAppId === 'string' ? input.targetAppId.trim() : ''
  const stagedAtMs =
    typeof input.stagedAtMs === 'number' && Number.isFinite(input.stagedAtMs)
      ? Math.max(0, Math.floor(input.stagedAtMs))
      : Date.now()
  return {
    targetOpenId,
    targetName,
    ...(targetLocalBotId ? { targetLocalBotId } : {}),
    ...(targetAppId ? { targetAppId } : {}),
    mode,
    summary,
    artifacts: sanitizePersistedHandoffArtifacts(input.artifacts),
    files: sanitizePersistedHandoffFiles(input.files),
    stagedAtMs,
  }
}

export function serializePendingHandoffForPersistence(
  input?: PendingPeerHandoff | null,
): string | null {
  const normalized = normalizePendingHandoffForPersistence(input)
  return normalized ? JSON.stringify(normalized) : null
}

export function parsePendingHandoffJson(raw: string | null | undefined): PendingPeerHandoff | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as PendingPeerHandoff
    return normalizePendingHandoffForPersistence(parsed)
  } catch {
    return undefined
  }
}
