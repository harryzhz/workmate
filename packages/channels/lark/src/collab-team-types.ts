import { z } from 'zod'
import {
  CollabPeerEntrySchema,
  DEFAULT_COLLAB_MAX_HOPS,
  DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC,
  MAX_COLLAB_MAX_HOPS,
  MAX_COLLAB_MULTI_MENTION_WAIT_SEC,
  MIN_COLLAB_MAX_HOPS,
  MIN_COLLAB_MULTI_MENTION_WAIT_SEC,
} from './peer-collab-types.js'

export const MIN_ACTIVE_COLLAB_TEAM_MEMBERS = 2
export const MAX_COLLAB_TEAM_MEMBERS = 12

export const CollabTeamRoleInheritanceModeSchema = z.enum(['append', 'override'])
export type CollabTeamRoleInheritanceMode = z.infer<typeof CollabTeamRoleInheritanceModeSchema>

export const CollabTeamMemberGroupRoleModeSchema = z.enum(['inherit', 'append', 'override'])
export type CollabTeamMemberGroupRoleMode = z.infer<typeof CollabTeamMemberGroupRoleModeSchema>

export const CollabTeamReplyModeOverrideSchema = z.enum(['inherit', 'new-topic', 'reply', 'chat'])
export type CollabTeamReplyModeOverride = z.infer<typeof CollabTeamReplyModeOverrideSchema>

export const CollabTeamSessionModeOverrideSchema = z.enum(['inherit', 'thread', 'per_message', 'chat'])
export type CollabTeamSessionModeOverride = z.infer<typeof CollabTeamSessionModeOverrideSchema>

export const CollabTeamRuntimeOverrideSchema = z.object({
  agentPreset: z
    .string()
    .transform((v) => v.trim())
    .optional(),
  runtimeProfileId: z
    .string()
    .transform((v) => v.trim())
    .optional(),
  model: z
    .string()
    .transform((v) => v.trim())
    .optional(),
  reasoningEffort: z
    .string()
    .transform((v) => v.trim())
    .optional(),
})
export type CollabTeamRuntimeOverride = z.output<typeof CollabTeamRuntimeOverrideSchema>

export function hasEffectiveRuntimeOverride(
  override?: CollabTeamRuntimeOverride | null,
): override is CollabTeamRuntimeOverride {
  if (!override) return false
  return Boolean(
    override.agentPreset?.trim() ||
      override.runtimeProfileId?.trim() ||
      override.model?.trim() ||
      override.reasoningEffort?.trim(),
  )
}

export function normalizeRuntimeOverride(
  override?: CollabTeamRuntimeOverride | null,
): CollabTeamRuntimeOverride | null {
  if (!hasEffectiveRuntimeOverride(override)) return null
  const agentPreset = override.agentPreset?.trim() || undefined
  const runtimeProfileId = override.runtimeProfileId?.trim() || undefined
  const model = override.model?.trim() || undefined
  const reasoningEffort = override.reasoningEffort?.trim() || undefined
  return {
    ...(agentPreset ? { agentPreset } : {}),
    ...(runtimeProfileId ? { runtimeProfileId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}

export const CollabTeamMemberSchema = z.object({
  memberId: z.string().trim().min(1),
  botId: z.string().trim().min(1),
  roleName: z.string().trim().default(''),
  roleSummary: z.string().trim().default(''),
  roleInheritanceMode: CollabTeamRoleInheritanceModeSchema.default('append'),
  rolePrompt: z.string().default(''),
  runtimeOverride: CollabTeamRuntimeOverrideSchema.nullable().optional(),
  allowHandoff: z.boolean().default(true),
  allowAsk: z.boolean().default(true),
})
export type CollabTeamMember = z.output<typeof CollabTeamMemberSchema>

export const CollabTeamConfigSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().default(''),
  defaultWorkingDir: z.string().trim().default(''),
  defaultWorkspaceName: z.string().trim().default(''),
  sharedPrompt: z.string().default(''),
  coordinatorMemberId: z.string().trim().default(''),
  maxHops: z
    .number()
    .int()
    .min(MIN_COLLAB_MAX_HOPS)
    .max(MAX_COLLAB_MAX_HOPS)
    .default(DEFAULT_COLLAB_MAX_HOPS),
  multiMentionWaitSec: z
    .number()
    .int()
    .min(MIN_COLLAB_MULTI_MENTION_WAIT_SEC)
    .max(MAX_COLLAB_MULTI_MENTION_WAIT_SEC)
    .default(DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC),
  members: z.array(CollabTeamMemberSchema).max(MAX_COLLAB_TEAM_MEMBERS).default([]),
  createdAtMs: z.number().int().nonnegative().default(0),
  updatedAtMs: z.number().int().nonnegative().default(0),
})
export type CollabTeamConfig = z.output<typeof CollabTeamConfigSchema>

export const CollabTeamMemberGroupOverrideSchema = z.object({
  enabled: z.boolean().default(true),
  roleName: z
    .string()
    .transform((v) => v.trim())
    .optional(),
  roleMode: CollabTeamMemberGroupRoleModeSchema.default('inherit'),
  rolePrompt: z.string().default(''),
  runtimeOverride: CollabTeamRuntimeOverrideSchema.nullable().optional(),
})
export type CollabTeamMemberGroupOverride = z.output<typeof CollabTeamMemberGroupOverrideSchema>

function normalizeOptionalBoundedInt(raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === '' || raw === 0) return undefined
  return raw
}

function preprocessBindingInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const rec = { ...(input as Record<string, unknown>) }
  if ('maxHops' in rec) {
    rec.maxHops = normalizeOptionalBoundedInt(rec.maxHops)
  }
  if ('multiMentionWaitSec' in rec) {
    rec.multiMentionWaitSec = normalizeOptionalBoundedInt(rec.multiMentionWaitSec)
  }
  return rec
}

export const CollabTeamGroupBindingSchema = z.preprocess(
  preprocessBindingInput,
  z.object({
    chatId: z.string().trim().min(1),
    teamId: z.string().trim().min(1),
    enabled: z.boolean().default(true),
    workingDir: z.string().trim().default(''),
    workspaceName: z.string().trim().default(''),
    sharedPrompt: z.string().default(''),
    coordinatorMemberId: z.string().trim().default(''),
    maxHops: z.number().int().min(MIN_COLLAB_MAX_HOPS).max(MAX_COLLAB_MAX_HOPS).optional(),
    multiMentionWaitSec: z
      .number()
      .int()
      .min(MIN_COLLAB_MULTI_MENTION_WAIT_SEC)
      .max(MAX_COLLAB_MULTI_MENTION_WAIT_SEC)
      .optional(),
    replyModeOverride: CollabTeamReplyModeOverrideSchema.default('inherit'),
    sessionModeOverride: CollabTeamSessionModeOverrideSchema.default('inherit'),
    memberOverrides: z.record(z.string(), CollabTeamMemberGroupOverrideSchema).default({}),
    externalPeers: z.array(CollabPeerEntrySchema).default([]),
    resolvedPeerOpenIds: z.record(z.string(), z.record(z.string(), z.string())).default({}),
    createdAtMs: z.number().int().nonnegative().default(0),
    updatedAtMs: z.number().int().nonnegative().default(0),
  }),
)
export type CollabTeamGroupBinding = z.output<typeof CollabTeamGroupBindingSchema>

export type ConfigValueSource = 'bot' | 'team' | 'team_group' | 'bot_group'

export interface EffectiveRoleLayer {
  readonly src: 'bot' | 'team' | 'group' | 'bot_group'
  readonly label: string
  readonly text: string
}

export type UnmanagedTeamReason =
  | 'no_binding'
  | 'binding_disabled'
  | 'team_insufficient_members'
  | 'not_team_member'
  | 'member_disabled_in_group'
