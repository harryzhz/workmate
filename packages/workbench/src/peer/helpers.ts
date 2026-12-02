import {
  PeerArtifactRefSchema,
  type CollabPeerEntry,
  type LarkBotConfig,
  type LarkBotStatus,
  type PeerArtifactRef,
} from '@workmate/channel-lark'

export const MAX_PEER_ARTIFACTS = 12

export class PeerCollabError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'PeerCollabError'
    this.code = code
    this.status = status
  }
}

export async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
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
