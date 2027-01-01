import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageRefTarget } from '../media-intake.js'
import type { RuntimeSwarmCapability } from '../runtime-catalog.js'
import type { ConcurrencyLease } from '../runtime-concurrency.js'
import type { AgentDecision } from '../session-coordinator.js'
import {
  getLatestTeamModeEventSeq,
  getUserTeamModeToggleEpoch,
  setSessionTeamModeEnabled,
} from '../swarm-mode.js'
import type { DebouncedTurnRunOptions, RecoveryRunContext } from './turn-state-registry.js'

export interface BatchSwarmPolicy {
  readonly isOneShotSwarm: boolean
  readonly isPeerCollabSuppress: boolean
  readonly swarmCap: RuntimeSwarmCapability | undefined
  readonly sessionTeamEnabled: boolean
  readonly effectiveSwarmActive: boolean
  readonly leadingSlashCommand?: '/swarm'
}

export interface NativeTempTeamModeToggle {
  readonly restoreTo: boolean
  readonly seq?: number
  readonly userEpoch: number
}

/**
 * Single authoritative Swarm policy evaluator shared between pre-hydration prompt
 * composition and post-hydration turn execution so one-shot, peer-collab suppression,
 * persistent team mode, and leading `/swarm` slash rules never drift.
 */
export function resolveBatchSwarmPolicy(input: {
  readonly decision: Pick<AgentDecision, 'swarmMode' | 'trigger' | 'agentPreset'>
  readonly swarmCap: RuntimeSwarmCapability | undefined
  readonly sessionTeamEnabled: boolean
}): BatchSwarmPolicy {
  const isOneShotSwarm = input.decision.swarmMode === 'one-shot'
  const isPeerCollabSuppress = input.decision.trigger === 'peer-collab' && !isOneShotSwarm
  const effectiveSwarmActive =
    (isOneShotSwarm || (input.sessionTeamEnabled && !isPeerCollabSuppress)) &&
    input.swarmCap?.supported !== false
  const leadingSlashCommand =
    effectiveSwarmActive && input.swarmCap?.requiresLeadingSlashPrompt ? '/swarm' : undefined
  return {
    isOneShotSwarm,
    isPeerCollabSuppress,
    swarmCap: input.swarmCap,
    sessionTeamEnabled: input.sessionTeamEnabled,
    effectiveSwarmActive,
    ...(leadingSlashCommand ? { leadingSlashCommand } : {}),
  }
}

export function needsNativeTempSwarmToggle(policy: BatchSwarmPolicy): boolean {
  const shouldEnableOneShot =
    policy.isOneShotSwarm && !policy.sessionTeamEnabled && policy.swarmCap?.supported !== false
  const shouldSuppressPeerCollab = policy.isPeerCollabSuppress && policy.sessionTeamEnabled
  return shouldEnableOneShot || shouldSuppressPeerCollab
}

export async function applyNativeTempSwarmToggle(
  ctx: Context,
  agent: Agent,
  policy: BatchSwarmPolicy,
): Promise<NativeTempTeamModeToggle | undefined> {
  if (policy.isOneShotSwarm && !policy.sessionTeamEnabled && policy.swarmCap?.supported !== false) {
    const userEpoch = getUserTeamModeToggleEpoch(agent.session)
    await setSessionTeamModeEnabled(ctx, agent, true)
    const seq = getLatestTeamModeEventSeq(agent.session)
    return {
      restoreTo: false,
      ...(seq !== undefined ? { seq } : {}),
      userEpoch,
    }
  }
  if (policy.isPeerCollabSuppress && policy.sessionTeamEnabled) {
    const userEpoch = getUserTeamModeToggleEpoch(agent.session)
    await setSessionTeamModeEnabled(ctx, agent, false)
    const seq = getLatestTeamModeEventSeq(agent.session)
    return {
      restoreTo: true,
      ...(seq !== undefined ? { seq } : {}),
      userEpoch,
    }
  }
  return undefined
}

export async function restoreNativeTempSwarmToggle(
  ctx: Context,
  agent: Agent,
  toggle: NativeTempTeamModeToggle,
): Promise<void> {
  const latestSeq = getLatestTeamModeEventSeq(agent.session)
  const latestUserEpoch = getUserTeamModeToggleEpoch(agent.session)
  if (latestSeq !== toggle.seq || latestUserEpoch !== toggle.userEpoch) {
    return
  }
  // Best-effort restore after turn settlement; never mask the completed turn reply or original error.
  await setSessionTeamModeEnabled(ctx, agent, toggle.restoreTo).catch(() => {})
}

export function formatBatchInboundAuditSummary(input: {
  readonly effectiveDecision: Pick<
    AgentDecision,
    'listenerName' | 'trigger' | 'agentPreset' | 'workspaceName'
  >
  readonly batchSize: number
  readonly runtimeLease?: Pick<ConcurrencyLease, 'waitMs'>
  readonly recovery?: Pick<RecoveryRunContext, 'totalRecoveryAttempts' | 'questionReply'>
  readonly debounced?: Pick<DebouncedTurnRunOptions, 'debouncedCount'>
  readonly triageNote?: string
}): string {
  const { effectiveDecision, batchSize, runtimeLease, recovery, debounced, triageNote } = input
  const baseSummary = `${effectiveDecision.listenerName ? `监听「${effectiveDecision.listenerName}」` : effectiveDecision.trigger} → ${effectiveDecision.agentPreset} · ${effectiveDecision.workspaceName}`
  const tags = [
    ...(recovery
      ? [recovery.questionReply ? '提问续办' : `重启自动恢复 #${recovery.totalRecoveryAttempts}`]
      : []),
    ...(debounced?.debouncedCount && debounced.debouncedCount > 1
      ? [`防抖合并 ${debounced.debouncedCount} 条消息`]
      : []),
    ...(triageNote ? [triageNote] : []),
    ...(batchSize > 1 ? [`合并 ${batchSize} 条排队消息`] : []),
    ...(runtimeLease && runtimeLease.waitMs >= 1_000
      ? [`并发排队 ${Math.round(runtimeLease.waitMs / 1000)}s`]
      : []),
  ]
  return tags.length > 0 ? `${baseSummary}（${tags.join('；')}）` : baseSummary
}

export function collectExtraImageTargets(
  debounced?: DebouncedTurnRunOptions,
  recovery?: RecoveryRunContext,
): readonly ImageRefTarget[] | undefined {
  const fromDebounced = debounced?.extraImageTargets ?? []
  const fromRecovery = recovery?.extraImageTargets ?? []
  if (fromDebounced.length === 0 && fromRecovery.length === 0) return undefined
  if (fromRecovery.length === 0) return fromDebounced
  if (fromDebounced.length === 0) return fromRecovery
  return [...fromRecovery, ...fromDebounced]
}
