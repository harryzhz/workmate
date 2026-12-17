import type { Session } from '@deepseek-ai/dsh-session'
import type { AcpPromptBlock } from '@workmate/runtime-acp'

/** Declarative strategy used by a runtime to activate Swarm / Agent Team collaboration. */
export type SwarmActivationStrategy =
  | 'dsh-agent-team'
  | 'native-slash'
  | 'acp-session-meta'
  | 'app-server-config'

/** Runtime-advertised Swarm capability metadata (consumed by catalog, router, and UI without engine hard-coding). */
export interface RuntimeSwarmCapability {
  readonly supported: boolean
  readonly strategy?: SwarmActivationStrategy
  /** True when the runtime requires the prompt's 0th character to start with `/swarm` (e.g. Antigravity ACP). */
  readonly requiresLeadingSlashPrompt?: boolean
  /** True when the runtime driver appends concise orchestration guidance during Swarm turns. */
  readonly injectsOrchestrationGuidance?: boolean
}

/** Effective Swarm execution mode passed down to an external runtime driver for a single turn. */
export type ExternalTurnSwarmMode = 'one-shot' | 'session'

/** Per-message Swarm override queued via `ExternalAgent.followupWithSwarm`. */
export type PendingTurnSwarmHint = 'one-shot' | 'suppress-session'

/** Extended idle timeout (ms) for ACP turns running in Swarm mode (60 minutes). */
export const SWARM_PROMPT_IDLE_TIMEOUT_MS = 60 * 60_000

/** Claude Code ACP `_meta` payload enabling headless-safe in-process Agent Teams for the session. */
export const CLAUDE_CODE_SWARM_SESSION_META: Readonly<Record<string, unknown>> = Object.freeze({
  claudeCode: Object.freeze({
    options: Object.freeze({
      settings: Object.freeze({
        teammateMode: 'in-process',
        env: Object.freeze({
          CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
        }),
      }),
    }),
  }),
})

/**
 * Headless Swarm coordination supplement appended to ACP runtimes using `native-slash`
 * (`/swarm`) activation so the coordinator skips desktop Swarm pane/terminal instructions
 * and returns a clean self-contained final summary in headless channels.
 */
export const AGY_HEADLESS_SWARM_SYSTEM_PROMPT = [
  'Headless Swarm channel guidance (applies ONLY when /swarm mode is active):',
  '- You are running inside a headless Feishu/Web workbench host with no interactive terminal or Swarm pane UI; never tell the user to press alt+s, open a side panel, or run `/swarm board`.',
  '- Coordinate workers directly via the `swarm` tool (`add`/`status`/`kill`) and the shared board (`read_board`/`post_message`/`swarm_wait`).',
  '- Keep the team focused (typically 2–4 workers with clear ownership), wait for them to finish, clean up finished workers, and deliver one concise consolidated answer.',
].join('\n')

const SWARM_GUIDANCE_MARKER = 'Swarm / Agent Team mode is active for this turn.'

/** Concise orchestration guidance injected for runtimes with `injectsOrchestrationGuidance: true`. */
export const SWARM_ORCHESTRATION_GUIDANCE = [
  '<system_reminder>',
  SWARM_GUIDANCE_MARKER,
  '- Decompose complex or multi-faceted tasks into independent parallel tracks and delegate to focused teammates/subagents (typically 2–4 workers, each with explicit ownership and done criteria).',
  '- Wait for delegated teammates to finish, verify or cross-check their outputs, and synthesize one clear, self-contained final response.',
  '- Shut down or clean up idle teammates before concluding when appropriate.',
  '</system_reminder>',
].join('\n')

/**
 * Reads the effective DSH `team/mode` boolean from a session's event log, respecting
 * `header.inheritedEventCount` to match `@deepseek-ai/dsh-agent-team` projection semantics.
 */
export function readSessionTeamMode(session: Session): boolean {
  const events = session.snapshotEvents() as ReadonlyArray<{
    readonly type?: string
    readonly seq?: number
    readonly data?: unknown
  }>
  const inheritedRaw = (session.header as { readonly inheritedEventCount?: unknown } | undefined)
    ?.inheritedEventCount
  const inherited = typeof inheritedRaw === 'number' && Number.isFinite(inheritedRaw) ? inheritedRaw : 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event) continue
    if (typeof event.seq === 'number' && event.seq < inherited) break
    if (event.type === 'team/mode') {
      return Boolean((event.data as { readonly enabled?: unknown } | undefined)?.enabled)
    }
  }
  return false
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const USER_MESSAGE_BLOCK_RE = /<user_message>([\s\S]*?)<\/user_message>/i

function normalizeLeadingSlashText(text: string, cleanSlash: string, prefixRe: RegExp): string {
  const trimmedStart = text.trimStart()
  if (prefixRe.test(trimmedStart)) return trimmedStart
  if (/^<system_reminder\b/i.test(trimmedStart)) {
    const match = USER_MESSAGE_BLOCK_RE.exec(trimmedStart)
    if (match) {
      const rawUserBody = (match[1] ?? '').trim()
      const userBody = prefixRe.test(rawUserBody)
        ? rawUserBody.slice(cleanSlash.length).trimStart()
        : rawUserBody
      const remainder = (
        trimmedStart.slice(0, match.index) + trimmedStart.slice(match.index + match[0].length)
      ).trim()
      const head = userBody.length > 0 ? `${cleanSlash} ${userBody}` : cleanSlash
      return remainder.length > 0 ? `${head}\n\n${remainder}` : head
    }
  }
  return trimmedStart.length > 0 ? `${cleanSlash} ${trimmedStart}` : cleanSlash
}

/**
 * Ensures an ACP prompt's very first block is a text block whose 0th character starts with
 * `slashCommand` (e.g. `/swarm`), without duplicating an already-present prefix.
 */
export function prependNativeSlashIfNeeded(
  blocks: readonly AcpPromptBlock[],
  slashCommand = '/swarm',
): AcpPromptBlock[] {
  const cleanSlash = slashCommand.trim()
  if (!cleanSlash) return [...blocks]
  const prefixRe = new RegExp(`^${escapeRegExp(cleanSlash)}(?:\\s|$)`, 'i')

  if (blocks.length === 0) {
    return [{ type: 'text', text: cleanSlash }]
  }

  const first = blocks[0]!
  if (first.type === 'text') {
    const nextText = normalizeLeadingSlashText(first.text, cleanSlash, prefixRe)
    if (nextText === first.text) return [...blocks]
    return [{ type: 'text', text: nextText }, ...blocks.slice(1)]
  }

  // First block is non-text (e.g. image): check if a subsequent text block already carries the prefix.
  const firstTextIdx = blocks.findIndex((b) => b.type === 'text')
  if (firstTextIdx >= 0) {
    const textBlock = blocks[firstTextIdx] as Extract<AcpPromptBlock, { type: 'text' }>
    const trimmedStart = textBlock.text.trimStart()
    if (prefixRe.test(trimmedStart)) {
      const normalized: AcpPromptBlock = { type: 'text', text: trimmedStart }
      return [
        normalized,
        ...blocks.slice(0, firstTextIdx),
        ...blocks.slice(firstTextIdx + 1),
      ]
    }
  }
  return [{ type: 'text', text: cleanSlash }, ...blocks]
}

export function appendSwarmOrchestrationGuidance(text: string): string {
  if (text.includes(SWARM_GUIDANCE_MARKER)) return text
  return text.trim().length > 0
    ? `${text}\n\n${SWARM_ORCHESTRATION_GUIDANCE}`
    : SWARM_ORCHESTRATION_GUIDANCE
}

export function injectSwarmGuidanceIntoAcpBlocks(
  blocks: readonly AcpPromptBlock[],
): AcpPromptBlock[] {
  if (blocks.some((b) => b.type === 'text' && b.text.includes(SWARM_GUIDANCE_MARKER))) {
    return [...blocks]
  }
  return [...blocks, { type: 'text', text: SWARM_ORCHESTRATION_GUIDANCE }]
}
