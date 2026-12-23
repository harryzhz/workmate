import { z } from 'zod'

export const DEFAULT_COLLAB_MAX_HOPS = 4
export const MIN_COLLAB_MAX_HOPS = 1
export const MAX_COLLAB_MAX_HOPS = 30
export const DEFAULT_TEAM_MAX_HOPS = MAX_COLLAB_MAX_HOPS
export const CollabMaxHopsSchema = z.number().int().min(MIN_COLLAB_MAX_HOPS).max(MAX_COLLAB_MAX_HOPS)
export const DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC = 8
export const MIN_COLLAB_MULTI_MENTION_WAIT_SEC = 3
export const MAX_COLLAB_MULTI_MENTION_WAIT_SEC = 20

export const PeerArtifactKindSchema = z.enum([
  'doc',
  'pr',
  'branch',
  'file',
  'url',
  'issue',
  'context_file',
])
export type PeerArtifactKind = z.infer<typeof PeerArtifactKindSchema>

export interface CollabPeerRosterEntry {
  readonly name: string
  readonly openId?: string
  readonly localBotId?: string
  readonly roleSummary?: string
  readonly mode: 'local' | 'feishu'
  readonly allowHandoff: boolean
  readonly allowAsk: boolean
  readonly isCoordinator?: boolean
}

export interface CollabPeerRosterSnapshot {
  readonly peers: readonly CollabPeerRosterEntry[]
  readonly teamManaged?: boolean
  readonly selfFeishuName?: string
  readonly coordinatorFeishuName?: string
  readonly selfRole: 'coordinator' | 'member'
  readonly coordinatorName?: string
  readonly maxHops: number
}

export const PeerArtifactRefSchema = z.object({
  kind: PeerArtifactKindSchema,
  value: z.string().trim().min(1),
  label: z.string().trim().optional(),
})
export type PeerArtifactRef = z.output<typeof PeerArtifactRefSchema>

export const CollabPeerEntrySchema = z.object({
  openId: z.string().trim().min(1),
  larkAppId: z.string().trim().default(''),
  localBotId: z.string().trim().default(''),
  name: z.string().trim().default(''),
  roleSummary: z.string().trim().default(''),
  allowHandoff: z.boolean().default(true),
  allowAsk: z.boolean().default(true),
})

export const GroupCollabConfigSchema = z.object({
  enabled: z.boolean().default(true),
  autoLocalPeers: z.boolean().default(true),
  excludedLocalBotIds: z
    .array(z.string().trim().min(1))
    .default([])
    .transform((ids) => Array.from(new Set(ids))),
  peers: z.array(CollabPeerEntrySchema).default([]),
  coordinatorOpenId: z.string().trim().default(''),
  maxHops: CollabMaxHopsSchema.default(DEFAULT_COLLAB_MAX_HOPS),
  multiMentionWaitSec: z
    .number()
    .int()
    .min(MIN_COLLAB_MULTI_MENTION_WAIT_SEC)
    .max(MAX_COLLAB_MULTI_MENTION_WAIT_SEC)
    .default(DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC),
})

export type CollabPeerEntry = z.output<typeof CollabPeerEntrySchema>
export type GroupCollabConfig = z.output<typeof GroupCollabConfigSchema>

export const DEFAULT_GROUP_COLLAB_CONFIG: GroupCollabConfig = {
  enabled: true,
  autoLocalPeers: true,
  excludedLocalBotIds: [],
  peers: [],
  coordinatorOpenId: '',
  maxHops: DEFAULT_COLLAB_MAX_HOPS,
  multiMentionWaitSec: DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC,
}

export type EffectiveCollabSource = 'team' | 'auto_local' | 'manual' | 'disabled'

export interface PeerCollabTurnMeta {
  readonly peerOpenId?: string
  readonly peerName?: string
  readonly hopCount: number
  readonly maxHops: number
  readonly finalRound: boolean
}

export interface PeerCollabEventRecord {
  readonly id: string
  readonly traceId?: string
  readonly kind: 'handoff' | 'ask' | 'cancel' | 'backoff' | 'blocked'
  readonly mode: 'local' | 'feishu'
  readonly chatId: string
  readonly threadAnchor?: string
  readonly threadId?: string
  readonly fromBotId: string
  readonly fromOpenId?: string
  readonly fromSessionId?: string
  readonly toBotId?: string
  readonly toOpenId?: string
  readonly toSessionId?: string
  readonly triggerMessageId?: string
  readonly hopCount?: number
  readonly maxHops?: number
  readonly status: 'ok' | 'silenced' | 'timeout' | 'cancelled' | 'error'
  readonly summary: string
  readonly artifacts?: readonly PeerArtifactRef[]
  readonly durationMs?: number
  readonly createdAtMs: number
}

export interface GroupCollabCandidate {
  readonly openId: string
  readonly name: string
  readonly larkAppId?: string
  readonly avatarUrl?: string
  readonly isLocal: boolean
  readonly localBotId?: string
  readonly defaultRoleSummary?: string
  readonly connected?: boolean
  readonly autoEligible?: boolean
}
