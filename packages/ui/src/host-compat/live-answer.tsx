import type { ComponentType } from 'react'
import {
  HISTORY_FENCE, LIVE_FENCE, MAX_LIVE_ANSWER, readLiveAnswer, type LiveAnswer,
} from '@workmate/live'
import { liveAccessForSession, useLiveAccess } from '../live/access.js'
import { LivePanel } from '../live/LivePanel.js'

interface Block { kind: string; text?: string }
interface Step {
  turn: number
  step: number
  status: string
  blocks: Block[]
  finalNode?: {
    kind: string; turn: number; step: number; seq: number; messageId?: string
    interrupted?: boolean; blocks: Block[]
  }
}
interface Turn {
  turn: number
  status: string
  end?: { data?: { reason?: { kind?: string } } }
  data?: { get?: (key: string) => { closing?: Step } | undefined }
  steps?: { step: number; data?: { get?: (key: string) => Step | undefined } }[]
}
interface Face {
  sessionId: string
  access: ReturnType<ReturnType<typeof liveAccessForSession>>
  useAccess?: (key: string) => boolean
  inputActions?: { insertQuote?: (text: string) => boolean }
}
interface Proposal { answer: LiveAnswer; turn: number; step: number; revision?: string }

function fromBlocks(blocks: Block[] | undefined) {
  if (!Array.isArray(blocks) || blocks.length > 128) return undefined
  let raw = ''
  for (const block of blocks) {
    if (block?.kind !== 'text' || typeof block.text !== 'string') continue
    if (raw.length + block.text.length > MAX_LIVE_ANSWER) return undefined
    raw += (raw ? '\n' : '') + block.text
  }
  return readLiveAnswer(raw)
}

export function completedProposal(turn: Turn, seq: number): Proposal | undefined {
  if (turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return undefined
  const closing = turn.data?.get?.('turn-tail')?.closing
  const node = closing?.finalNode
  if (closing?.status !== 'settled' || node?.kind !== 'assistant' || !node.messageId ||
      node.interrupted || node.turn !== turn.turn || node.seq !== seq ||
      closing.turn !== turn.turn || closing.step !== node.step) return undefined
  const answer = fromBlocks(node.blocks)
  return answer && { answer, turn: node.turn, step: node.step, revision: node.messageId }
}

function GrantedAnswer({ face, proposal }: { face: Face; proposal: Proposal }) {
  const allowed = face.useAccess!('session/prompt')
  const scope = useLiveAccess(face.access)
  if (allowed !== true || scope !== proposal.answer.plan.scope) return null
  const { answer, turn, step, revision } = proposal
  const key = JSON.stringify([face.sessionId, turn, step, answer.plan])
  return <LivePanel key={key + (revision ?? '')} answer={answer} identity={key} revision={revision}
    quote={text => face.inputActions?.insertQuote?.(text) === true} />
}

function renderProposal(face: Face, proposal: Proposal | undefined) {
  if (!proposal || !face.sessionId || !face.access || typeof face.useAccess !== 'function') return null
  return <GrantedAnswer face={face} proposal={proposal} />
}

function LiveTail(props: Face & { turn: Turn; seq: number }) {
  return renderProposal(props, completedProposal(props.turn, props.seq))
}

const STREAM = 'workmate-live-preview'
interface Match {
  location?: { turn?: Turn }
  event: { type: string; seq: number; data: { turn: number } }
}
interface Projection {
  start?: Match
  matches: Match[]
  key: string
  id: string
}

// The standard tail only exists after turn/end. Read the host's assembled assistant step while
// open, never a Markdown fence's unscoped code or a user/tool row. Yield to the durable tail on end.
export function streamingNode(context: Projection) {
  const location = context.start?.location
  const turn = location?.turn
  if (turn?.status !== 'open' || turn.end) return null
  const step = turn.steps?.at(-1)
  const data = step?.data?.get?.('assistant-step')
  if (!data || data.turn !== turn.turn || data.step !== step?.step ||
      (data.status !== 'running' && data.status !== 'settled')) return null
  const answer = fromBlocks(data.blocks)
  if (!answer) return null
  const last = context.matches.at(-1)
  return {
    kind: STREAM, key: context.key, id: context.id, target: 'chat', visibility: 'visible',
    location, groupTree: 'turn', anchorSeq: (last?.event.seq ?? 0) + 0.05,
    data: { answer, turn: data.turn, step: data.step },
  }
}

// Transform only the bridge's full prompt envelope. Never interpret quoted markup in the question.
export function liveQuestion(text: string, from: number) {
  const boundary = '</system_reminder>\n\n<user_message>\n'
  const suffix = '\n</user_message>'
  if (from || !text.startsWith('<system_reminder>\n') || !text.endsWith(suffix)) return undefined
  const end = text.indexOf(boundary)
  if (end < 0) return undefined
  const head = text.slice(0, end)
  if (!head.includes('<workmate_live>') || !head.includes('</workmate_live>') || !head.includes('<lark_context ')) return undefined
  const display = text.slice(end + boundary.length, -suffix.length)
  if (!display.trim()) return undefined
  return { id: 'text', start: 0, end: text.length, data: { text, display } }
}

interface Host {
  slots: {
    inject(name: string, callback: () => unknown): void
    register(definition: Record<string, unknown>, component: ComponentType<any>): unknown
  }
  inject?: (deps: readonly string[], callback: (scope: any) => void) => unknown
}

export function installLiveAnswers(ctx: Host, readOnly: boolean) {
  const fence = 'conversation.chat.markdown.fence'
  for (const key of [LIVE_FENCE, HISTORY_FENCE]) {
    ctx.slots.inject(fence, () => ctx.slots.register({ name: fence, key, id: 'workmate.' + key }, () => null))
  }
  ctx.inject?.(['uiConversation'], ({ uiConversation }) => {
    uiConversation?.userText?.register?.({ id: 'workmate.live.question', order: 50, match: liveQuestion })
  })
  if (readOnly) return
  const accessFor = liveAccessForSession()
  const inject = (sessionId: string) => ({ sessionId, access: accessFor(sessionId) })
  const tail = 'conversation.chat.turnTail'
  ctx.slots.inject(tail, () => ctx.slots.register({ name: tail, id: 'workmate.live', inject }, LiveTail))
  ctx.inject?.(['uiConversation'], ({ uiConversation }) => {
    if (typeof uiConversation?.events?.register !== 'function') return
    const name = 'conversation.chat.node'
    ctx.slots.inject(name, () => ctx.slots.register({ name, key: STREAM, id: STREAM, inject },
      (props: Face & { node: { data: Proposal } }) => renderProposal(props, props.node.data)))
    const match = (event: Match['event']) =>
      ({ id: String(event.data.turn), role: event.type === 'turn/start' ? 'start' : 'update' })
    uiConversation.events.register({
      kind: STREAM, target: 'chat',
      match: { 'turn/start': match, 'assistant/live-chunk': match, 'assistant/message': match,
        'step/start': match, 'llm/retry': match, 'turn/end': match },
      start: () => ({}), update: (context: { state: object }) => context.state,
      publication: ({ event }: Match) => event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate',
      buildViewNode: streamingNode,
    })
  })
}
