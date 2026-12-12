import type { PeerCollabOriginHuman } from '../peer/types.js'

export interface BatchOriginHumanResolution {
  readonly originHuman?: PeerCollabOriginHuman
  readonly conflict: boolean
}

export function normalizeOriginHuman(
  input?: PeerCollabOriginHuman | null,
): PeerCollabOriginHuman | undefined {
  if (!input || typeof input !== 'object') return undefined
  const openId = typeof input.openId === 'string' ? input.openId.trim() : ''
  const unionId = typeof input.unionId === 'string' ? input.unionId.trim() : ''
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!openId && !unionId) return undefined
  return {
    ...(openId ? { openId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(name ? { name } : {}),
    ...(input.delegatedFromSchedule === true ? { delegatedFromSchedule: true } : {}),
  }
}

export function parseOriginHumanJson(raw: string | null | undefined): PeerCollabOriginHuman | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as PeerCollabOriginHuman
    return normalizeOriginHuman(parsed)
  } catch {
    return undefined
  }
}

export function mergeOriginHuman(
  primary?: PeerCollabOriginHuman,
  fallback?: PeerCollabOriginHuman,
): PeerCollabOriginHuman | undefined {
  const delegatedFromSchedule =
    primary?.delegatedFromSchedule === true || fallback?.delegatedFromSchedule === true
  return normalizeOriginHuman({
    openId: primary?.openId?.trim() || fallback?.openId?.trim(),
    unionId: primary?.unionId?.trim() || fallback?.unionId?.trim(),
    name: primary?.name?.trim() || fallback?.name?.trim(),
    ...(delegatedFromSchedule ? { delegatedFromSchedule: true } : {}),
  })
}

export function resolveOriginHumanKey(
  origin: PeerCollabOriginHuman | undefined,
  resolveCanonical?: (origin: PeerCollabOriginHuman) => string | undefined,
): string | undefined {
  const normalized = normalizeOriginHuman(origin)
  if (!normalized) return undefined
  if (normalized.unionId) return normalized.unionId
  const canonical = resolveCanonical?.(normalized)?.trim()
  if (canonical) return canonical
  return normalized.openId ? `open:${normalized.openId}` : undefined
}

/**
 * Aggregates `originHuman` metadata across coalesced batch items.
 * Fail-closed: if any item in a batch carries an `originHuman` while another
 * item lacks one or resolves to a different canonical human actor, returns
 * `{ conflict: true }` so identity resolution denies execution as ambiguous.
 */
export function resolveBatchOriginHuman(
  items: readonly (PeerCollabOriginHuman | undefined)[],
  resolveCanonical?: (origin: PeerCollabOriginHuman) => string | undefined,
): BatchOriginHumanResolution {
  const normalized = items.map((entry) => normalizeOriginHuman(entry))
  const present = normalized.filter((entry): entry is PeerCollabOriginHuman => Boolean(entry))
  if (present.length === 0) {
    return { conflict: false }
  }
  if (present.length !== normalized.length) {
    return { conflict: true }
  }

  let canonicalKey: string | undefined
  let merged: PeerCollabOriginHuman | undefined
  for (const entry of present) {
    const key = resolveOriginHumanKey(entry, resolveCanonical)
    if (!key) return { conflict: true }
    if (canonicalKey && canonicalKey !== key) {
      return { conflict: true }
    }
    canonicalKey = key
    merged = mergeOriginHuman(merged, entry)
  }

  return merged ? { originHuman: merged, conflict: false } : { conflict: false }
}
