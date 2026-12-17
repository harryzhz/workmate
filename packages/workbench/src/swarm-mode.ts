import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { RuntimeSwarmCapability } from './runtime-catalog.js'

interface AgentTeamsServiceLike {
  isEnabled?(agent: Agent): boolean
  setEnabled?(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
}

interface SessionFlushServiceLike {
  flush?(session: Session): Promise<void>
}

export type ExternalSwarmAgentLike = Agent & {
  readonly isExternalAgent: true
  followupWithSwarm?: (
    message: UserMessage,
    mode: 'one-shot' | 'suppress-session',
  ) => void
}

export function isExternalAgentLike(agent: Agent): agent is ExternalSwarmAgentLike {
  return (agent as { readonly isExternalAgent?: unknown }).isExternalAgent === true
}

interface RawSessionEventLike {
  readonly type?: string
  readonly seq?: number
  readonly data?: unknown
}

function readInheritedEventCount(session: Session | undefined): number {
  const raw = (session?.header as { readonly inheritedEventCount?: unknown } | undefined)
    ?.inheritedEventCount
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
}

interface LatestTeamModeEvent {
  readonly enabled: boolean
  readonly seq?: number
}

function findLatestTeamModeEvent(session: Session | undefined): LatestTeamModeEvent | undefined {
  if (!session || typeof session.snapshotEvents !== 'function') return undefined
  const events = session.snapshotEvents() as readonly RawSessionEventLike[]
  const inherited = readInheritedEventCount(session)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event) continue
    if (typeof event.seq === 'number' && event.seq < inherited) break
    if (event.type === 'team/mode') {
      return {
        enabled: Boolean((event.data as { readonly enabled?: unknown } | undefined)?.enabled),
        ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
      }
    }
  }
  return undefined
}

/**
 * Scans `session.snapshotEvents()` backwards for the newest effective `team/mode`
 * event, respecting `header.inheritedEventCount` to match `@deepseek-ai/dsh-agent-team`.
 */
export function readSessionTeamMode(session: Session | undefined): boolean {
  return findLatestTeamModeEvent(session)?.enabled ?? false
}

/** Returns the `seq` of the newest effective `team/mode` event on `session`, or `undefined`. */
export function getLatestTeamModeEventSeq(session: Session | undefined): number | undefined {
  return findLatestTeamModeEvent(session)?.seq
}

/**
 * Per-session monotonic epoch incremented ONLY on explicit user `/swarm on|off` commands.
 * Guards DSH native temporary toggles against rolling back a concurrent user command when
 * `@deepseek-ai/dsh-agent-team` idempotently skips appending a duplicate `team/mode` event.
 */
const userTeamModeToggleEpochs = new WeakMap<Session, number>()

export function getUserTeamModeToggleEpoch(session: Session | undefined): number {
  if (!session) return 0
  return userTeamModeToggleEpochs.get(session) ?? 0
}

function bumpUserTeamModeToggleEpoch(session: Session | undefined): void {
  if (!session) return
  userTeamModeToggleEpochs.set(session, (userTeamModeToggleEpochs.get(session) ?? 0) + 1)
}

export interface SetSessionTeamModeOptions {
  readonly source?: 'user' | 'system'
}

/**
 * Reads whether session-persistent Swarm / Agent Team mode (`team/mode`) is enabled
 * for `agent`, preferring the host `ctx.agentTeams` service and falling back to
 * scanning `agent.session`'s event log.
 */
export function isSessionTeamModeEnabled(ctx: Context, agent: Agent): boolean {
  const agentTeams = ctx.get?.('agentTeams' as never) as AgentTeamsServiceLike | undefined
  if (typeof agentTeams?.isEnabled === 'function') {
    try {
      return Boolean(agentTeams.isEnabled(agent))
    } catch {
      // Fall back to direct session log scan when agent isn't registered in agentTeams.
    }
  }
  return readSessionTeamMode(agent.session)
}

/**
 * Updates session-persistent Swarm / Agent Team mode (`team/mode`) for `agent`,
 * staying bidirectionally synced with the Web UI team-mode toggle via `ctx.agentTeams`.
 */
export async function setSessionTeamModeEnabled(
  ctx: Context,
  agent: Agent,
  enabled: boolean,
  options?: SetSessionTeamModeOptions,
): Promise<void> {
  if (options?.source === 'user') {
    bumpUserTeamModeToggleEpoch(agent.session)
  }
  const agentTeams = ctx.get?.('agentTeams' as never) as AgentTeamsServiceLike | undefined
  if (typeof agentTeams?.setEnabled === 'function') {
    await agentTeams.setEnabled(agent, enabled)
    return
  }
  if (readSessionTeamMode(agent.session) !== enabled) {
    const appendEvent = agent.session.append as (type: string, data: unknown) => unknown
    appendEvent.call(agent.session, 'team/mode', { enabled })
    const sessions = ctx.get?.('sessions' as never) as SessionFlushServiceLike | undefined
    if (typeof sessions?.flush === 'function') {
      await sessions.flush(agent.session).catch(() => {})
    }
  }
}

export function formatSwarmCapabilityLabel(cap: RuntimeSwarmCapability | undefined): string {
  if (!cap?.supported) return '不支持'
  switch (cap.strategy) {
    case 'native-slash':
      return '原生 /swarm 共享看板蜂群'
    case 'acp-session-meta':
      return 'ACP Agent Teams（进程内协作）'
    case 'app-server-config':
      return 'App-Server 多智能体协作（multi_agent_v2）'
    case 'dsh-agent-team':
      return 'DSH 原生智能体团队（共享任务板）'
    default:
      return '已支持'
  }
}

export function formatUnsupportedSwarmMessage(
  runtimeLabel: string,
  supportedRuntimeIds?: readonly string[],
): string {
  const candidates = (supportedRuntimeIds ?? []).map((id) => id.trim()).filter(Boolean)
  const suggestion =
    candidates.length > 0
      ? `可切换至支持蜂群模式的运行时（${candidates.join(' / ')}）后重试。`
      : '请切换至支持蜂群模式的运行时后重试。'
  return `当前运行时「${runtimeLabel}」不支持蜂群（Swarm）模式，${suggestion}`
}
