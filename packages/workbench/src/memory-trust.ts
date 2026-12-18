import {
  isFilesystemRootPath,
  isGroupEnabled,
  matchesTrustedPeerMemoryEntry,
  normalizeMemoryScopeId,
  resolveEffectiveWorkingDir,
  type LarkMemoryEntry,
  type TrustedMemoryPeerScope,
} from '@workmate/channel-lark'
import { findReciprocalPeerEntry } from './peer/helpers.js'
import type { LarkBridgeStore } from './store.js'

export type { TrustedMemoryPeerScope }

/**
 * Resolves the strict `(peerBotId, scope, scopeId)` 3-tuple trust boundaries for `callerBotId`.
 *
 * A local peer bot is trusted ONLY for:
 * - `chatIds`: chats where BOTH bots are enabled, BOTH effective groups are enabled with
 *   `collab.enabled === true`, AND both groups reciprocally whitelist each other in `collab.peers`.
 * - `workspaceDirs`: normalized non-root `workingDir` values jointly bound by BOTH bots in at least
 *   one mutually trusted collaborative chat.
 *
 * `scope === 'bot'` memories are NEVER shared across bots under any circumstances.
 */
export function resolveTrustedMemoryScopes(
  store: LarkBridgeStore,
  callerBotId: string,
): TrustedMemoryPeerScope[] {
  const cleanCallerId = callerBotId.trim()
  if (!cleanCallerId) return []

  const callerBot = store.getBot(cleanCallerId)
  if (!callerBot || !callerBot.enabled) return []

  const enabledPeerBots = store
    .listBots()
    .filter((bot) => bot.enabled && bot.id !== cleanCallerId)
  if (enabledPeerBots.length === 0) return []

  // Collect all candidate chats from explicit group configs, discovered chats, and bound collaboration teams.
  const candidateChatIds = new Set<string>()
  for (const group of store.listGroups(cleanCallerId)) {
    const cid = group.chatId.trim()
    if (cid) candidateChatIds.add(cid)
  }
  const discoveredChats = store.configRepo?.getDiscoveredChats?.()
  if (discoveredChats) {
    for (const disc of discoveredChats.values()) {
      if (disc.botId !== cleanCallerId) continue
      const cid = disc.chatId.trim()
      if (cid) candidateChatIds.add(cid)
    }
  }
  const callerTeamIds = new Set(
    store.listCollabTeamsForBot(cleanCallerId).map((team) => team.id),
  )
  if (callerTeamIds.size > 0) {
    for (const binding of store.listCollabTeamBindings()) {
      if (callerTeamIds.has(binding.teamId) && binding.chatId.trim()) {
        candidateChatIds.add(binding.chatId.trim())
      }
    }
  }
  if (candidateChatIds.size === 0) return []

  const callerOpenId = store.getBotOpenId(cleanCallerId)
  const peerScopesByBotId = new Map<
    string,
    { readonly chatIds: Set<string>; readonly workspaceDirs: Set<string> }
  >()

  for (const chatId of candidateChatIds) {
    const callerGroup = store.getEffectiveGroup(cleanCallerId, chatId)
    if (
      !callerGroup ||
      !isGroupEnabled(callerBot, callerGroup) ||
      !callerGroup.collab?.enabled ||
      callerGroup.collab.peers.length === 0
    ) {
      continue
    }

    const callerWorkingDir = normalizeMemoryScopeId(
      'workspace',
      resolveEffectiveWorkingDir(callerBot, callerGroup),
    )

    for (const peerBot of enabledPeerBots) {
      const peerOpenId = store.getBotOpenId(peerBot.id)
      const callerSeesPeer = findReciprocalPeerEntry(callerGroup.collab.peers, {
        botId: peerBot.id,
        larkAppId: peerBot.larkAppId,
        ...(peerOpenId ? { openId: peerOpenId } : {}),
      })
      if (!callerSeesPeer) continue

      const peerGroup = store.getEffectiveGroup(peerBot.id, chatId)
      if (
        !peerGroup ||
        !isGroupEnabled(peerBot, peerGroup) ||
        !peerGroup.collab?.enabled ||
        peerGroup.collab.peers.length === 0
      ) {
        continue
      }

      const peerSeesCaller = findReciprocalPeerEntry(peerGroup.collab.peers, {
        botId: callerBot.id,
        larkAppId: callerBot.larkAppId,
        ...(callerOpenId ? { openId: callerOpenId } : {}),
      })
      if (!peerSeesCaller) continue

      let bucket = peerScopesByBotId.get(peerBot.id)
      if (!bucket) {
        bucket = { chatIds: new Set<string>(), workspaceDirs: new Set<string>() }
        peerScopesByBotId.set(peerBot.id, bucket)
      }
      bucket.chatIds.add(chatId)

      const peerWorkingDir = normalizeMemoryScopeId(
        'workspace',
        resolveEffectiveWorkingDir(peerBot, peerGroup),
      )
      if (
        callerWorkingDir &&
        peerWorkingDir &&
        callerWorkingDir === peerWorkingDir &&
        !isFilesystemRootPath(callerWorkingDir)
      ) {
        bucket.workspaceDirs.add(callerWorkingDir)
      }
    }
  }

  return Array.from(peerScopesByBotId.entries())
    .map(([botId, bucket]) => ({
      botId,
      chatIds: Array.from(bucket.chatIds).sort(),
      workspaceDirs: Array.from(bucket.workspaceDirs).sort(),
    }))
    .filter((scope) => scope.chatIds.length > 0 || scope.workspaceDirs.length > 0)
    .sort((a, b) => a.botId.localeCompare(b.botId))
}

/**
 * Checks whether `callerBotId` is authorized to read/update/supersede `entry` either as its owner
 * or via a mutually trusted `(entry.botId, entry.scope, entry.scopeId)` 3-tuple.
 */
export function canAccessPeerMemoryEntry(
  store: LarkBridgeStore,
  callerBotId: string,
  entry: Pick<LarkMemoryEntry, 'botId' | 'scope' | 'scopeId'>,
  trustedPeerScopes?: readonly TrustedMemoryPeerScope[],
): boolean {
  const cleanCallerId = callerBotId.trim()
  if (!cleanCallerId) return false
  if (entry.botId === cleanCallerId) return true
  if (entry.scope === 'bot') return false
  const scopes = trustedPeerScopes ?? resolveTrustedMemoryScopes(store, cleanCallerId)
  return matchesTrustedPeerMemoryEntry(entry, scopes)
}

/**
 * Lists all enabled local peer bots (excluding `entry.botId`) that have mutually trusted visibility
 * into `entry` so their `MEMORY.md` mirrors can be refreshed atomically on shared mutations.
 */
export function listTrustedPeerBotIdsForEntry(
  store: LarkBridgeStore,
  entry: Pick<LarkMemoryEntry, 'botId' | 'scope' | 'scopeId'>,
): string[] {
  if (entry.scope === 'bot') return []
  const ownerTrusted = resolveTrustedMemoryScopes(store, entry.botId)
  if (ownerTrusted.length === 0) return []

  const affected: string[] = []
  for (const peerScope of ownerTrusted) {
    // Trust is symmetric for chats and jointly bound workspaces; verify against peer's view explicitly.
    if (canAccessPeerMemoryEntry(store, peerScope.botId, entry)) {
      affected.push(peerScope.botId)
    }
  }
  return affected
}
