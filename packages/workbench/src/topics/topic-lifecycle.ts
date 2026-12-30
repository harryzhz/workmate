import type { TopicStatus } from '@workmate/channel-lark'

/** Last independent result, kept separately from temporary waits and follow-ups. */
export type TaskOutcome = 'running' | 'delivered' | 'handoff' | 'manual_reopen'
  | 'failed' | 'interrupted' | 'unconfirmed' | 'silent'

export interface TopicEvidence {
  readonly outcome?: TaskOutcome
  readonly waiting: boolean
  readonly executing?: boolean
  readonly pending: boolean
  readonly followUp: boolean
  readonly handoff?: boolean
  readonly missingHandoff?: boolean
}

export function classifyTopic(input: TopicEvidence): { status: TopicStatus; reason: string } {
  const { outcome } = input
  if (input.waiting) return { status: 'waiting', reason: 'pending_interaction' }
  if (input.executing) return { status: 'active', reason: 'running' }
  if (input.pending) return { status: 'active', reason: 'queued' }
  if (input.handoff || (outcome === 'handoff' && !input.missingHandoff)) return { status: 'active', reason: 'handoff' }
  if (outcome === 'manual_reopen') return { status: 'active', reason: outcome }
  if (input.followUp) {
    const failed = outcome === 'failed' || outcome === 'interrupted' || outcome === 'unconfirmed'
    return { status: 'active', reason: failed ? 'follow_up_failed' : 'follow_up' }
  }
  if (input.missingHandoff) return { status: 'unverified', reason: 'unconfirmed' }
  if (outcome === 'delivered') return { status: 'done', reason: 'auto_done' }
  if (!outcome || outcome === 'silent') return { status: 'unverified', reason: outcome ?? 'history' }
  return { status: 'failed', reason: outcome === 'running' ? 'interrupted' : outcome }
}
