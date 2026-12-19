import type { TelemetrySenderProfileRecord } from '../../observability-types.js'
import type { ConfigRepo } from '../config-repo.js'
import type { RawUsageEventRow } from './window-totals.js'

const RAW_FEISHU_ID_RE = /^(?:ou|on|cli)_[a-zA-Z0-9_-]+$/

export function isReadableSenderName(name: string | undefined, rawId?: string): boolean {
  const clean = name?.trim() ?? ''
  if (!clean) return false
  if (rawId && clean === rawId.trim()) return false
  return !RAW_FEISHU_ID_RE.test(clean)
}

export function normalizeSenderNameKey(name: string): string {
  return name.trim().toLowerCase()
}

export function formatFallbackSenderName(rawId: string): string {
  const clean = rawId.trim()
  if (!clean) return '未知触发人'
  if (clean.length > 14 && RAW_FEISHU_ID_RE.test(clean)) {
    return `${clean.slice(0, 6)}…${clean.slice(-4)}`
  }
  return clean
}

export interface ResolvedSenderIdentity {
  readonly senderId: string
  readonly senderName: string
  readonly hasReadableName: boolean
  readonly senderType: 'user' | 'bot'
  readonly avatarUrl: string
  readonly rawOpenId: string
}

export type SenderRowSeed = Pick<
  RawUsageEventRow,
  'bot_id' | 'sender_id' | 'sender_name' | 'sender_type'
>

export interface SenderIdentityResolver {
  readonly resolve: (row: SenderRowSeed) => ResolvedSenderIdentity | null
  readonly resolveKnownById: (senderId: string) => ResolvedSenderIdentity | null
}

interface SenderOpenInfo {
  unionId: string
  name: string
  avatarUrl: string
  senderType: 'user' | 'bot'
}

interface SenderUnionInfo {
  name: string
  avatarUrl: string
  senderType: 'user' | 'bot'
}

function collectSenderMaps(
  profiles: readonly TelemetrySenderProfileRecord[],
  bots: ReturnType<ConfigRepo['listBots']>,
  rows: readonly SenderRowSeed[],
): {
  readonly byBotOpen: Map<string, SenderOpenInfo>
  readonly byBareOpen: Map<string, SenderOpenInfo>
  readonly byUnion: Map<string, SenderUnionInfo>
} {
  const byBotOpen = new Map<string, SenderOpenInfo>()
  const byBareOpen = new Map<string, SenderOpenInfo>()
  const byUnion = new Map<string, SenderUnionInfo>()

  const mergeOpen = (
    botId: string,
    openId: string,
    patch: { unionId?: string; name?: string; avatarUrl?: string; senderType?: 'user' | 'bot' },
  ) => {
    const cleanOpen = openId.trim()
    if (!cleanOpen) return
    const apply = (map: Map<string, SenderOpenInfo>, key: string) => {
      const prev = map.get(key) ?? { unionId: '', name: '', avatarUrl: '', senderType: 'user' }
      map.set(key, {
        unionId: patch.unionId?.trim() || prev.unionId,
        name: isReadableSenderName(patch.name, cleanOpen) ? patch.name!.trim() : prev.name,
        avatarUrl: patch.avatarUrl?.trim() || prev.avatarUrl,
        senderType: patch.senderType === 'bot' ? 'bot' : prev.senderType,
      })
    }
    apply(byBotOpen, `${botId}:${cleanOpen}`)
    apply(byBareOpen, cleanOpen)
  }

  const mergeUnion = (
    unionId: string,
    patch: { name?: string; avatarUrl?: string; senderType?: 'user' | 'bot' },
  ) => {
    const clean = unionId.trim()
    if (!clean) return
    const prev = byUnion.get(clean) ?? { name: '', avatarUrl: '', senderType: 'user' }
    byUnion.set(clean, {
      name: isReadableSenderName(patch.name, clean) ? patch.name!.trim() : prev.name,
      avatarUrl: patch.avatarUrl?.trim() || prev.avatarUrl,
      senderType: patch.senderType === 'bot' ? 'bot' : prev.senderType,
    })
  }

  for (const bot of bots) {
    for (const p of [
      ...bot.allowedUserProfiles,
      ...bot.adminUserProfiles,
      ...bot.substituteMode.targets,
      ...bot.substituteMode.senderProfiles,
    ]) {
      if (!p.openId) continue
      mergeOpen(bot.id, p.openId, {
        ...(p.name ? { name: p.name } : {}),
        ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
        senderType: 'user',
      })
    }
  }
  for (const p of profiles) {
    mergeOpen(p.botId, p.openId, {
      ...(p.unionId ? { unionId: p.unionId } : {}),
      ...(p.name ? { name: p.name } : {}),
      ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
      ...(p.senderType ? { senderType: p.senderType } : {}),
    })
    if (p.unionId) {
      mergeUnion(p.unionId, {
        ...(p.name ? { name: p.name } : {}),
        ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
        ...(p.senderType ? { senderType: p.senderType } : {}),
      })
    }
  }
  for (const row of rows) {
    const rawId = row.sender_id.trim()
    const rawName = row.sender_name.trim()
    if (!rawId) continue
    const st: 'user' | 'bot' = row.sender_type === 'bot' ? 'bot' : 'user'
    if (rawId.startsWith('on_')) {
      mergeUnion(rawId, { ...(rawName ? { name: rawName } : {}), senderType: st })
    } else {
      mergeOpen(row.bot_id, rawId, { ...(rawName ? { name: rawName } : {}), senderType: st })
    }
  }
  for (const info of byBotOpen.values()) {
    if (info.unionId) {
      mergeUnion(info.unionId, {
        ...(info.name ? { name: info.name } : {}),
        ...(info.avatarUrl ? { avatarUrl: info.avatarUrl } : {}),
        senderType: info.senderType,
      })
    }
  }
  return { byBotOpen, byBareOpen, byUnion }
}

function buildSenderNameIndexes(
  byBotOpen: ReadonlyMap<string, SenderOpenInfo>,
  byUnion: ReadonlyMap<string, SenderUnionInfo>,
): {
  readonly ambiguousNames: Set<string>
  readonly uniqueNameToUnion: Map<string, string>
  readonly nameMeta: Map<string, SenderUnionInfo>
} {
  const entitiesByBotName = new Map<string, Set<string>>()
  const unionsByName = new Map<string, Set<string>>()
  const nameMeta = new Map<string, SenderUnionInfo>()

  const trackMeta = (name: string, avatarUrl: string, senderType: 'user' | 'bot') => {
    const norm = normalizeSenderNameKey(name)
    const prev = nameMeta.get(norm)
    nameMeta.set(norm, {
      name: prev?.name || name.trim(),
      avatarUrl: prev?.avatarUrl || avatarUrl,
      senderType: prev?.senderType === 'bot' || senderType === 'bot' ? 'bot' : 'user',
    })
  }

  for (const [botOpenKey, info] of byBotOpen.entries()) {
    if (!isReadableSenderName(info.name)) continue
    const sep = botOpenKey.indexOf(':')
    const botId = sep >= 0 ? botOpenKey.slice(0, sep) : ''
    const openId = sep >= 0 ? botOpenKey.slice(sep + 1) : botOpenKey
    const norm = normalizeSenderNameKey(info.name)
    const botNameKey = `${botId}:${norm}`
    const set = entitiesByBotName.get(botNameKey) ?? new Set<string>()
    set.add(info.unionId || openId)
    entitiesByBotName.set(botNameKey, set)
    if (info.unionId) {
      const uSet = unionsByName.get(norm) ?? new Set<string>()
      uSet.add(info.unionId)
      unionsByName.set(norm, uSet)
    }
    trackMeta(info.name, info.avatarUrl, info.senderType)
  }

  for (const [unionId, info] of byUnion.entries()) {
    if (!isReadableSenderName(info.name)) continue
    const norm = normalizeSenderNameKey(info.name)
    const uSet = unionsByName.get(norm) ?? new Set<string>()
    uSet.add(unionId)
    unionsByName.set(norm, uSet)
    trackMeta(info.name, info.avatarUrl, info.senderType)
  }

  const ambiguousNames = new Set<string>()
  for (const [botNameKey, entities] of entitiesByBotName.entries()) {
    if (entities.size > 1) {
      const sep = botNameKey.indexOf(':')
      if (sep >= 0) ambiguousNames.add(botNameKey.slice(sep + 1))
    }
  }
  for (const [norm, unions] of unionsByName.entries()) {
    if (unions.size > 1) ambiguousNames.add(norm)
  }

  const uniqueNameToUnion = new Map<string, string>()
  for (const [norm, unions] of unionsByName.entries()) {
    if (!ambiguousNames.has(norm) && unions.size === 1) {
      uniqueNameToUnion.set(norm, [...unions][0]!)
    }
  }

  return { ambiguousNames, uniqueNameToUnion, nameMeta }
}

export function createSenderIdentityResolver(
  profiles: readonly TelemetrySenderProfileRecord[],
  bots: ReturnType<ConfigRepo['listBots']>,
  rows: readonly SenderRowSeed[],
): SenderIdentityResolver {
  const { byBotOpen, byBareOpen, byUnion } = collectSenderMaps(profiles, bots, rows)
  const { ambiguousNames, uniqueNameToUnion, nameMeta } = buildSenderNameIndexes(byBotOpen, byUnion)
  // Memoize resolution by composite key `(bot_id, sender_id, sender_name, sender_type)` across passes!
  const memo = new Map<string, ResolvedSenderIdentity | null>()

  const resolve = (row: SenderRowSeed): ResolvedSenderIdentity | null => {
    const rawId = row.sender_id.trim()
    const rawName = row.sender_name.trim()
    const rawType = row.sender_type.trim()
    if (!rawId && !rawName) return null

    const cacheKey = `${row.bot_id}\u0000${rawId}\u0000${rawName}\u0000${rawType}`
    if (memo.has(cacheKey)) {
      return memo.get(cacheKey)!
    }

    const botOpenInfo =
      rawId && !rawId.startsWith('on_')
        ? (byBotOpen.get(`${row.bot_id}:${rawId}`) ?? byBareOpen.get(rawId))
        : undefined
    const unionId = rawId.startsWith('on_') ? rawId : (botOpenInfo?.unionId ?? '')
    const unionInfo = unionId ? byUnion.get(unionId) : undefined

    const readableName =
      (isReadableSenderName(unionInfo?.name, unionId) ? unionInfo!.name : '') ||
      (isReadableSenderName(botOpenInfo?.name, rawId) ? botOpenInfo!.name : '') ||
      (isReadableSenderName(rawName, rawId) ? rawName : '')

    const normName = readableName ? normalizeSenderNameKey(readableName) : ''
    const isAmbiguous = normName ? ambiguousNames.has(normName) : false
    const matchedUnionByName =
      !unionId && normName && !isAmbiguous ? (uniqueNameToUnion.get(normName) ?? '') : ''
    const effectiveUnionId = unionId || matchedUnionByName
    const effectiveUnionInfo = effectiveUnionId ? byUnion.get(effectiveUnionId) : undefined

    const canonicalId = effectiveUnionId
      ? effectiveUnionId
      : normName && !isAmbiguous
        ? `name:${normName}`
        : rawId || `name:${normName}`

    const senderType: 'user' | 'bot' =
      rawType === 'bot' ||
      botOpenInfo?.senderType === 'bot' ||
      effectiveUnionInfo?.senderType === 'bot'
        ? 'bot'
        : 'user'

    const metaByName = normName && !isAmbiguous ? nameMeta.get(normName) : undefined
    const resolvedReadableName =
      effectiveUnionInfo?.name ||
      readableName ||
      metaByName?.name ||
      ''
    const hasReadableName = isReadableSenderName(resolvedReadableName, rawId || canonicalId)
    const senderName = hasReadableName
      ? resolvedReadableName
      : formatFallbackSenderName(rawId || canonicalId)

    const avatarUrl =
      botOpenInfo?.avatarUrl || effectiveUnionInfo?.avatarUrl || metaByName?.avatarUrl || ''

    const resolved: ResolvedSenderIdentity = {
      senderId: canonicalId,
      senderName,
      hasReadableName,
      senderType,
      avatarUrl,
      rawOpenId: rawId && !rawId.startsWith('on_') ? rawId : '',
    }
    memo.set(cacheKey, resolved)
    return resolved
  }

  const resolveKnownById = (senderId: string): ResolvedSenderIdentity | null => {
    const clean = senderId.trim()
    if (!clean) return null
    if (clean.startsWith('name:')) {
      const norm = clean.slice(5)
      const meta = nameMeta.get(norm)
      const resolvedName = meta?.name || norm
      return {
        senderId: clean,
        senderName: resolvedName,
        hasReadableName: isReadableSenderName(resolvedName),
        senderType: meta?.senderType ?? 'user',
        avatarUrl: meta?.avatarUrl ?? '',
        rawOpenId: '',
      }
    }
    const unionInfo = byUnion.get(clean)
    if (unionInfo) {
      const hasReadable = isReadableSenderName(unionInfo.name, clean)
      return {
        senderId: clean,
        senderName: hasReadable ? unionInfo.name : formatFallbackSenderName(clean),
        hasReadableName: hasReadable,
        senderType: unionInfo.senderType,
        avatarUrl: unionInfo.avatarUrl,
        rawOpenId: '',
      }
    }
    const bare = byBareOpen.get(clean)
    if (bare) {
      const hasReadable = isReadableSenderName(bare.name, clean)
      return {
        senderId: clean,
        senderName: hasReadable ? bare.name : formatFallbackSenderName(clean),
        hasReadableName: hasReadable,
        senderType: bare.senderType,
        avatarUrl: bare.avatarUrl,
        rawOpenId: clean,
      }
    }
    return {
      senderId: clean,
      senderName: formatFallbackSenderName(clean),
      hasReadableName: false,
      senderType: 'user',
      avatarUrl: '',
      rawOpenId: clean.startsWith('ou_') ? clean : '',
    }
  }

  return { resolve, resolveKnownById }
}

/**
 * Collects all known sender identifiers belonging to locally managed WorkMate bots
 * (`bot.id`, `bot.larkAppId`, live `botOpenId`, plus any `unionId` mapped from those
 * IDs in `telemetry_sender_profiles`). External alert/webhook bots are intentionally
 * NOT included so alert triggers remain visible in `senderRanking`.
 */
export function collectManagedBotSenderIds(
  bots: ReturnType<ConfigRepo['listBots']>,
  profiles: readonly TelemetrySenderProfileRecord[],
  extraOpenIds?: Iterable<string>,
): Set<string> {
  const ids = new Set<string>()
  for (const bot of bots) {
    const id = bot.id.trim()
    const appId = bot.larkAppId.trim()
    if (id) ids.add(id)
    if (appId) ids.add(appId)
  }
  if (extraOpenIds) {
    for (const raw of extraOpenIds) {
      const clean = raw?.trim()
      if (clean) ids.add(clean)
    }
  }
  for (const p of profiles) {
    const openId = p.openId.trim()
    const unionId = p.unionId?.trim()
    if (openId && unionId && ids.has(openId)) {
      ids.add(unionId)
    }
  }
  return ids
}

/**
 * Returns true when an event originates from local peer-to-peer bot collaboration
 * (`trigger === 'peer-collab'`) or directly from a locally managed bot's app/open/union ID.
 */
export function isManagedPeerBotSender(
  row: { readonly trigger?: string; readonly sender_id?: string },
  resolved: Pick<ResolvedSenderIdentity, 'senderId' | 'rawOpenId'> | null,
  managedBotIds: ReadonlySet<string>,
): boolean {
  if (row.trigger?.trim() === 'peer-collab') return true
  const rawId = row.sender_id?.trim() ?? ''
  if (rawId && managedBotIds.has(rawId)) return true
  if (resolved) {
    if (resolved.rawOpenId && managedBotIds.has(resolved.rawOpenId)) return true
    if (resolved.senderId && managedBotIds.has(resolved.senderId)) return true
  }
  return false
}
