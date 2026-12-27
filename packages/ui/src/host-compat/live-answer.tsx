import { useLayoutEffect, useMemo, useState, type ComponentType } from 'react'
import { Program } from '../live/Program.js'
import { bridgeApi } from '../api.js'
import {
  LIVE_FENCE, RESERVED_FENCES, escapeXmlAttr, readPage, readProgram, readLiveAnswer,
} from '@workmate/live'
import { liveAccessForSession, useLiveAccess, type LiveAccess } from '../live/access.js'
import { LivePanel } from '../live/LivePanel.js'
import type { PageRequest } from '../live/page-access.js'
import { compileStreamingPage, readStreamingPage, type StreamingPageFrame } from '@workmate/live/stream-page'
import { blockText, completedNode, PREVIEW, previewDefinition, previewText, type PreviewNode, type Turn } from './page-preview.js'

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

function LegacyForecast({ face, raw, turn }: { face: Face; raw: string; turn: number }) {
  const prompt = face.useChat!(snapshot => questionForTurn(snapshot, turn, true))
  const allowed = face.useAccess!('session/prompt')
  const access = useLiveAccess(face.access)
  if (allowed !== true || !access?.scope) return null
  const answer = readLiveAnswer(raw, questionText(prompt))
  if (!answer || !matchesPlan(access, answer.plan.scope, face.sessionId, prompt)) return null
  return <LivePanel answer={answer} />
}

interface PageProps { face: Face; seq?: number; raw?: string; handoff?: boolean }

function AuthorizedPage({ face, seq, raw, handoff }: PageProps) {
  const request = useMemo<PageRequest | undefined>(() => {
    if (seq === undefined) return
    return (body, signal) => bridgeApi.liveAnswer(face.sessionId, seq,
      handoff && 'op' in body && body.op === 'read' ? { ...body, awaitPublication: true } : body, signal)
  }, [face.sessionId, seq, handoff])
  const [frame, setFrame] = useState<StreamingPageFrame>()
  const result = useMemo(() => raw ? compileStreamingPage(raw) : undefined, [raw])
  useLayoutEffect(() => {
    if (!raw) return
    if (result?.kind === 'streaming') setFrame(result)
    else if (result?.kind === 'complete') setFrame(result.preview)
    else if (result?.kind === 'rejected' || readStreamingPage(raw)?.state !== 'streaming') setFrame(undefined)
  }, [result, raw])
  // Never run model code on the strength of a closing fence. Only the server
  // snapshot may activate the program, even if the preview already looks complete.
  if (result?.kind === 'rejected' || (handoff && result?.kind !== 'complete')) return null
  if (seq === undefined && !frame) return null
  return <Program request={request} preview={frame} />
}

function ScopedPage(props: PageProps) {
  const scope = useLiveAccess(props.face.access)?.scope
  return scope ? <AuthorizedPage {...props} key={scope} /> : null
}

function LiveProgram(props: PageProps) {
  const allowed = props.face.useAccess!('session/prompt')
  return allowed === true ? <ScopedPage {...props} /> : null
}

function LiveTail(props: Face & { turn: Turn; seq?: number; seat?: PreviewNode['data'] }) {
  if (!props.sessionId || !props.useAccess || !props.access) return null
  const { turn, seq, seat } = props
  if (seq === undefined) {
    const raw = seat && previewText(turn, seat.step)
    return raw ? <LiveProgram face={props} raw={raw} /> : null
  }
  const node = completedNode(turn, seq)
  if (!node) return null
  const raw = blockText(node.blocks)
  if (!raw) return null
  if (readPage(raw) || readProgram(raw)) {
    if (!seat && turn.data?.get?.(PREVIEW)?.owner?.seq === seq) return null
    return <LiveProgram key={seat ? undefined : props.sessionId + ':' + seq}
      face={props} seq={seq} raw={seat ? raw : undefined} handoff={!!seat} />
  }
  // v1 forecasts predate stored pages. Only the completed answer has a fixed plan.
  if (!raw.includes(LIVE_FENCE) || !props.useChat) return null
  return <LegacyForecast face={props} raw={raw} turn={node.turn} />
}

function PreviewSeat(props: Face & { node: PreviewNode }) {
  const { data, location, visibility } = props.node
  if (!data || visibility !== 'visible' || !location.turn) return null
  const key = JSON.stringify([props.sessionId, location.turn.turn, data.step, data.attempt])
  return <LiveTail {...props} key={key} turn={location.turn} seq={data.seq} seat={data} />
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
    ctx.slots.inject(name, () => ctx.slots.register({ name, key: PREVIEW, id: PREVIEW, inject }, PreviewSeat))
    uiConversation.events.register(previewDefinition)
  })
}
