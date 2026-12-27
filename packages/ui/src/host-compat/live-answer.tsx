import { useCallback, type ComponentType } from 'react'
import { Program } from '../live/Program.js'
import { bridgeApi } from '../api.js'
import {
  LIVE_FENCE, RESERVED_FENCES, escapeXmlAttr, readPage, readProgram, MAX_PROGRAM_ANSWER, readLiveAnswer,
} from '@workmate/live'
import { liveAccessForSession, useLiveAccess, type LiveAccess } from '../live/access.js'
import { LivePanel } from '../live/LivePanel.js'

interface Block { kind: string; text?: string }
interface Step {
  turn: number
  step: number
  status: string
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

function completedNode(turn: Turn, seq: number) {
  if (turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return undefined
  const closing = turn.data?.get?.('turn-tail')?.closing
  const node = closing?.finalNode
  if (closing?.status !== 'settled' || node?.kind !== 'assistant' || !node.messageId ||
      node.interrupted || node.turn !== turn.turn || node.seq !== seq ||
      closing.turn !== turn.turn || closing.step !== node.step) return undefined
  return node
}

function LegacyForecast({ face, raw, turn }: { face: Face; raw: string; turn: number }) {
  const prompt = face.useChat!(snapshot => questionForTurn(snapshot, turn, true))
  const allowed = face.useAccess!('session/prompt')
  const access = useLiveAccess(face.access)
  if (allowed !== true || !access?.scope) return null
  const answer = readLiveAnswer(raw, questionText(prompt))
  if (!answer || !matchesPlan(access, answer.plan.scope, face.sessionId, prompt)) return null
  return <LivePanel answer={answer} />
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
  if (!node || !props.sessionId || !props.useAccess || !props.access) return null
  const raw = blockText(node.blocks)
  if (!raw) return null
  // Page and JSX fences only identify the authorized server snapshot.
  if (readPage(raw) || readProgram(raw)) {
    return <LiveProgram face={props} seq={node.seq} key={props.sessionId + ':' + node.seq} />
  }
  // v1 forecasts predate stored pages. Only the completed answer has a fixed plan.
  if (!raw.includes(LIVE_FENCE) || !props.useChat) return null
  return <LegacyForecast face={props} raw={raw} turn={node.turn} />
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
}
