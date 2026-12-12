import { normalizeOriginHuman } from '../inbound/origin-human.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import type { MemberIdentityStatus } from './types.js'

export interface DelegatedIdentityMemberSummary {
  readonly unionId: string
  readonly displayName?: string
  readonly status: MemberIdentityStatus
}

export interface ResolveScheduledDelegatedOriginInput {
  readonly delegateCreatorIdentity?: boolean
  readonly runAsUnionId?: string
  readonly creatorUnionId?: string
  readonly creatorName?: string
  readonly findMember?: (unionIdOrSlug: string) => DelegatedIdentityMemberSummary | undefined
}

/**
 * Single source of truth for resolving an explicitly delegated human identity from
 * a scheduled automation binding/context for co-hosted LocalBus peer handoff or `peer ask`.
 *
 * Security invariants (fail-closed):
 * 1. Only delegates when `delegateCreatorIdentity === true`.
 * 2. Uses strictly explicit `runAsUnionId || creatorUnionId` (never falls back to bot admins or P2P openId).
 * 3. Refuses delegation if the member record exists and is not `active` (e.g. `disabled`).
 * 4. Marks the returned origin with `delegatedFromSchedule: true` for independent audit attribution.
 */
export function resolveScheduledDelegatedOriginHuman(
  input: ResolveScheduledDelegatedOriginInput,
): PeerCollabOriginHuman | undefined {
  if (input.delegateCreatorIdentity !== true) return undefined

  const explicitRunAs = input.runAsUnionId?.trim() || ''
  const explicitCreator = input.creatorUnionId?.trim() || ''
  const rawUnionId = explicitRunAs || explicitCreator
  if (!rawUnionId) return undefined

  const member = input.findMember?.(rawUnionId)
  if (member && member.status !== 'active') {
    return undefined
  }

  const unionId = member?.unionId?.trim() || rawUnionId
  const name =
    member?.displayName?.trim() || (!explicitRunAs ? input.creatorName?.trim() : undefined)

  return normalizeOriginHuman({
    unionId,
    ...(name ? { name } : {}),
    delegatedFromSchedule: true,
  })
}
