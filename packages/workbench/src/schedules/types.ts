import type { Context } from '@deepseek-ai/cordis'
import type { DelegatedIdentityMemberSummary } from '../identity/schedule-delegation.js'
import type { MemoryService } from '../memory-service.js'
import type { PendingPeerHandoff, SchedulePeerCollabBridge } from '../peer/types.js'
import type { LarkBridgeStore } from '../store.js'
import type {
  LarkScheduleDeliveryMode,
  LarkScheduleDeliveryRecord,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
} from '../types.js'
import type { WorkspaceGrouping } from '../workspace-grouping.js'

/** Minimal structural contract of `@deepseek-ai/dsh-schedule`'s `ctx.schedule`. */
export interface ScheduleEntryLike {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly status: 'active' | 'paused' | 'ended'
  readonly scheduledAt: string
  readonly afterSeconds?: number
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly rrule?: string
  readonly updatedAt?: string
  readonly deliveryFloorEndsAt?: string
  readonly executionActive?: boolean
  readonly target:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'new_once'
        readonly sessionId: string
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
    | {
        readonly kind: 'new'
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
  readonly involvedSessionIds: readonly string[]
  readonly lastDelivery?: {
    readonly scheduledAt: string
    readonly deliveredAt: string
    readonly messageId: string
    readonly targetSessionId: string
  }
}

export interface ScheduleCreateInputLike {
  readonly title: string
  readonly prompt: string
  readonly timing:
    | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
    | {
        readonly kind: 'weekly'
        readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] }
      }
    | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
    | { readonly kind: 'every'; readonly every_seconds: number }
    | { readonly kind: 'after'; readonly after_seconds: number }
    | {
        readonly kind: 'at'
        readonly at: string | { readonly date: string; readonly time: string; readonly time_zone: string }
      }
    | { readonly kind: 'rrule'; readonly rrule: string }
  readonly target?:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'new' | 'new_once'
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
}

export interface ScheduleUpdatePatchLike {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: ScheduleCreateInputLike['timing']
  readonly target?:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'new' | 'new_once'
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
  readonly active?: boolean
}

export type ScheduleEditRequestLike =
  | {
      readonly id: string
      readonly action: 'update'
      readonly patch: ScheduleUpdatePatchLike
      readonly expectedUpdatedAt?: string | null
    }
  | {
      readonly id: string
      readonly action: 'delete'
      readonly expectedUpdatedAt?: string | null
    }

export type ScheduleEditResultLike =
  | ScheduleEntryLike
  | { readonly id: string; readonly deleted: true }
  | { readonly id?: string; readonly code: string }

export interface HostScheduleService {
  catalog(): Promise<readonly ScheduleEntryLike[]>
  create?(request: ScheduleCreateInputLike): Promise<ScheduleEntryLike>
  edit?(request: ScheduleEditRequestLike): Promise<ScheduleEditResultLike>
  view(request: { readonly id: string }): Promise<ScheduleEntryLike | { readonly code: string }>
  history?(request: {
    readonly id: string
    readonly limit: number
    readonly before?: string
  }): Promise<
    | {
        readonly id?: string
        readonly records: readonly (
          | LarkScheduleDeliveryRecord
          | {
              readonly messageId: string
              readonly targetSessionId: string
              readonly scheduledAt?: string
              readonly deliveredAt?: string
              readonly prompt?: string
            }
        )[]
        readonly earlierRecordsUnavailable?: boolean
        readonly earlierRecordsPruned?: boolean
        readonly retention?: { readonly days: number; readonly records: number }
        readonly nextBefore?: string
      }
    | { readonly code: string }
  >
  deleteInactive?(): Promise<{ readonly deleted: number }>
  run(request: { readonly id: string }): Promise<ScheduleEntryLike | { readonly code: string }>
}

export interface SentScheduleMessageRef {
  readonly messageId?: string
  readonly threadId?: string
  readonly rootId?: string
}

export type ScheduleStagePendingHandoffResult =
  | { readonly status: 'not_active' }
  | { readonly status: 'staged'; readonly replacedPrevious?: boolean }
  | {
      readonly status: 'rejected'
      readonly code:
        | 'schedule_handoff_disabled'
        | 'schedule_handoff_target_mismatch'
        | 'schedule_handoff_p2p_forbidden'
        | 'schedule_turn_silenced'
      readonly reason: string
      readonly httpStatus: 400 | 403 | 409
    }

export type ScheduleSilenceTurnResult =
  | { readonly matched: false }
  | {
      readonly matched: true
      readonly silenced: false
      readonly blockedByUnsentReply: true
      readonly unsentReplyText: string
    }
  | { readonly matched: true; readonly silenced: true }

export interface ScheduleDeliveryHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly workspaces: WorkspaceGrouping
  readonly memory?: MemoryService
  readonly peerCollab?: SchedulePeerCollabBridge
  findIdentityMember?(unionIdOrSlug: string): DelegatedIdentityMemberSummary | undefined
  getBotOpenId?(botId: string): string | undefined
  getCachedUserName?(botId: string, openId: string): string | undefined
  sendScheduleMessage(input: {
    readonly botId: string
    readonly chatId: string
    readonly deliveryMode: LarkScheduleDeliveryMode
    readonly replyToMessageId?: string
    readonly scheduleTitle: string
    readonly markdown: string
    readonly isError: boolean
    readonly isIntermediate?: boolean
    readonly sessionId: string
  }): Promise<SentScheduleMessageRef | void>
}

export interface ActiveScheduleSessionContext {
  readonly scheduleId: string
  readonly title: string
  readonly deliveryMode: LarkScheduleDeliveryMode
  readonly notifyOn: LarkScheduleNotifyOn
  readonly sendIntermediateMessages?: boolean
  readonly targets: readonly LarkScheduleTarget[]
}

export interface ScheduleIdentityContext {
  readonly kind: 'schedule'
  readonly scheduleId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly runAsUnionId?: string
  readonly creatorUnionId?: string
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly delegateCreatorIdentity?: boolean
  readonly label?: string
}
