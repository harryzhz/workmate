import { useCallback, type ComponentType } from 'react'
import { Program } from '../live/Program.js'
import { bridgeApi } from '../api.js'
import {
  RESERVED_FENCES, escapeXmlAttr, readPage, readProgram, MAX_PROGRAM_ANSWER, readLiveAnswer, type LiveAnswer,
} from '@workmate/live'
import { liveAccessForSession, useLiveAccess, type LiveAccess } from '../live/access.js'
import { selectionIdentity } from '../live/selection.js'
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
  data?: { get?: (key: string) => { closing?: Step; attempt?: number } | undefined }
  steps?: { step: number; data?: { get?: (key: string) => Step | undefined } }[]
}
interface ChatSnapshot {
  locations: { getTurn(turn: number): readonly string[] }
  nodes: { get(key: string): {
    kind: string
    location?: { turn?: { turn: number } }
    data: { source?: { kind?: string }; content?: { type: string; text?: string }[] }
  } | undefined }
}

export function questionForTurn(snapshot: ChatSnapshot, turn: number, includeContext = false): string {
  const ids = snapshot?.locations?.getTurn?.(turn)
  if (!ids || ids.length > 512) return ''
  for (const key of ids) {
    const node = snapshot.nodes?.get?.(key)
    if (node?.kind !== 'user' || node.location?.turn?.turn !== turn || node.data?.source?.kind !== 'user') continue
    const content = node.data.content
    if (!Array.isArray(content)) return ''
    const text = content.find(block => block.type === 'text')?.text
    if (!text || text.length > 65536) return ''
    return includeContext ? text : questionText(text)
  }
  return ''
}

function questionText(text: string) {
  // Ignore injected instructions, prefetched quotes, attachments and other turns.
  return liveQuestion(text, 0)?.data.display ?? (text.includes('<system_reminder>') ? '' : text)
}

function matchesPlan(access: LiveAccess | null, scope: string, sessionId: string, prompt: string) {
  const origin = access?.legacy
  if (!access?.scope || !origin?.botId || !origin.appId || !origin.chatId) return false
  // Only modern group labels already include the chat. Private chats and v1 groups
  // share a label, so both require a positive match against the original turn.
  if (origin.chatType === 'group') {
    if (scope === access.scope && scope !== origin.scope) return true
  } else if (origin.chatType !== 'p2p' || scope !== access.scope) return false
  if (scope !== origin.scope || !liveQuestion(prompt, 0)) return false
  // Only the bridge header preceding the question counts. Quoted contexts,
  // injected text in the question and a rebound session must not match.
  const header = prompt.slice(0, prompt.indexOf('</system_reminder>'))
  const tags = header.match(/^<lark_context\b[^>]*>/gm)
  if (tags?.length !== 1) return false
  const tag = tags[0]!
  const attrs = new Map<string, string>()
  // Consume the complete bridge tag. Skipped fragments could hide a duplicate field.
  let offset = '<lark_context'.length
  for (const field of tag.matchAll(/ ([a-z_]+)="([^"]*)"/g)) {
    const [, key, value] = field
    if (field.index !== offset || attrs.has(key!)) return false
    attrs.set(key!, value!)
    offset += field[0].length
  }
  if (!/^ ?\/?>$/.test(tag.slice(offset))) return false
  // Encode the trusted values once, preserving the distinction between & and literal &amp;.
  const matches = (key: string, value: string) => typeof value === 'string' && attrs.get(key) === escapeXmlAttr(value)
  return matches('chat_type', origin.chatType) && matches('chat_id', origin.chatId) &&
    matches('bot_id', origin.botId) && matches('app_id', origin.appId) && matches('session_id', sessionId)
}

interface Face {
  sessionId: string
  access: ReturnType<ReturnType<typeof liveAccessForSession>>
  useChat?: (select: (snapshot: ChatSnapshot) => string) => string
  useAccess?: (key: string) => boolean
  inputActions?: { insertQuote?: (text: string) => boolean }
}
interface Proposal {
  answer: LiveAnswer
  raw: string
  turn: number
  step: number
  attempt: number
  revision?: string
}

function blockText(blocks: Block[] | undefined) {
  if (!Array.isArray(blocks) || blocks.length > 128) return undefined
  let raw = ''
  for (const block of blocks) {
    if (block?.kind !== 'text' || typeof block.text !== 'string') continue
    if (raw.length + block.text.length > MAX_PROGRAM_ANSWER) return undefined
    raw += (raw ? '\n' : '') + block.text
  }
  return raw
}

function fromBlocks(blocks: Block[] | undefined) {
  const raw = blockText(blocks)
  if (!raw) return undefined
  const answer = readLiveAnswer(raw)
  return answer && { answer, raw }
}

function completedNode(turn: Turn, seq: number) {
  if (turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return undefined
  const closing = turn.data?.get?.('turn-tail')?.closing
  const node = closing?.finalNode
  if (closing?.status !== 'settled' || node?.kind !== 'assistant' || !node.messageId ||
      node.interrupted || node.turn !== turn.turn || node.seq !== seq ||
      closing.turn !== turn.turn || closing.step !== node.step) return undefined
  return node
}

export function completedProposal(turn: Turn, seq: number): Proposal | undefined {
  const node = completedNode(turn, seq)
  if (!node) return undefined
  const parsed = fromBlocks(node.blocks)
  const attempt = turn.data?.get?.(STREAM)?.attempt ?? node.seq
  return parsed && { ...parsed, turn: node.turn, step: node.step, attempt, revision: node.messageId }
}

function GrantedAnswer({ face, proposal }: { face: Face; proposal: Proposal }) {
  const prompt = face.useChat!(snapshot => questionForTurn(snapshot, proposal.turn, true))
  const allowed = face.useAccess!('session/prompt')
  const access = useLiveAccess(face.access)
  if (allowed !== true || !matchesPlan(access, proposal.answer.plan.scope, face.sessionId, prompt)) return null
  const { revision } = proposal
  const answer = readLiveAnswer(proposal.raw, questionText(prompt))
  if (!answer) return null
  const key = selectionIdentity(face.sessionId, proposal)
  return <LivePanel key={key + (revision ?? '')} answer={answer} identity={key} revision={revision}
    quote={text => face.inputActions?.insertQuote?.(text) === true} />
}

function renderProposal(face: Face, proposal: Proposal | undefined) {
  if (!proposal || !face.sessionId || !face.access || typeof face.useAccess !== 'function' || typeof face.useChat !== 'function') return null
  return <GrantedAnswer face={face} proposal={proposal} />
}

function LiveProgram({ face, seq }: { face: Face; seq: number }) {
  const allowed = face.useAccess!('session/prompt')
  const scope = useLiveAccess(face.access)?.scope
  const request = useCallback((body: object, signal: AbortSignal) =>
    bridgeApi.liveAnswer(face.sessionId, seq, body, signal), [face.sessionId, seq])
  return allowed === true && scope ? <Program key={scope} request={request} /> : null
}

function LiveTail(props: Face & { turn: Turn; seq: number }) {
  const node = completedNode(props.turn, props.seq)
  const raw = node && blockText(node.blocks)
  // Local content is only a lookup hint. Render the authorized server snapshot, never the raw fence.
  if (node && raw && props.useAccess && props.access && (readPage(raw) || readProgram(raw))) {
    return <LiveProgram face={props} seq={node.seq} key={props.sessionId + ':' + node.seq} />
  }
  return renderProposal(props, completedProposal(props.turn, props.seq))
}

const STREAM = 'workmate-live-preview'
interface Match {
  location?: { turn?: Turn }
  event: { type: string; seq: number; data: { turn: number; step?: number } }
}
interface Projection {
  start?: Match
  matches: Match[]
  key: string
  id: string
  state?: { attempt: number }
  current?: ReadonlyMap<string, Preview | null>
}
interface Preview {
  kind: string
  key: string
  id: string
  target: string
  visibility: 'visible' | 'hidden'
  location: Match['location']
  groupTree: string
  anchorSeq: number
  data: Proposal
}

// Only durable boundaries survive settleAssistant's replay. Publish the same generation to the
// closing tail, even if the next attempt produces a final message without any live chunks.
const boundaries = new Set(['turn/start', 'step/start', 'assistant/attempt', 'llm/retry', 'llm/retry-started'])
export function attemptAfter(state: { attempt: number }, { event }: Match) {
  return boundaries.has(event.type) ? { attempt: event.seq } : state
}

function locationData(context: Projection, scope: string, previous?: { value?: { attempt?: number } }) {
  if (scope !== 'turn' || !context.start || !context.state) return null
  if (previous?.value?.attempt === context.state.attempt) return previous
  return { kind: 'turn', turn: context.start.event.data.turn, key: STREAM, value: context.state }
}

// A published chat key cannot be withdrawn. Keep its place, but never render the old data
// after a retry, a step change, an interruption, or the handoff to the closing tail.
export function streamingNode(context: Projection): Preview | null {
  const current = context.current?.get('chat')
  const hidden = current ? { ...current, visibility: 'hidden' as const } : null
  const location = context.start?.location
  const turn = location?.turn
  const last = context.matches.at(-1)?.event
  if (turn?.status !== 'open' || turn.end || !last || (last.type !== 'turn/start' && boundaries.has(last.type))) return hidden
  const step = turn.steps?.at(-1)
  const data = step?.data?.get?.('assistant-step')
  if (!data || data.turn !== turn.turn || data.step !== step?.step ||
      (data.status !== 'running' && data.status !== 'settled')) return hidden
  const parsed = fromBlocks(data.blocks)
  if (!parsed || data.finalNode?.interrupted) return hidden
  return {
    kind: STREAM, key: context.key, id: context.id, target: 'chat', visibility: 'visible',
    location, groupTree: 'turn', anchorSeq: last.seq + 0.05,
    data: { ...parsed, turn: data.turn, step: data.step, attempt: context.state?.attempt ?? context.start!.event.seq,
      revision: data.finalNode?.messageId },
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
  for (const key of RESERVED_FENCES) {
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
        'step/start': match, 'assistant/attempt': match, 'llm/retry': match,
        'llm/retry-started': match, 'turn/end': match },
      start: (_context: unknown, { event }: Match) => ({ attempt: event.seq }),
      update: (context: { state: { attempt: number } }, match: Match) => attemptAfter(context.state, match),
      buildLocationData: locationData,
      publication: ({ event }: Match) => event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate',
      buildViewNode: streamingNode,
    })
  })
}
