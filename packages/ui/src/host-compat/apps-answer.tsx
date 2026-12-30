import { useMemo, type ComponentType } from 'react'
import { RESERVED_FENCES } from '@workmate/apps'
import { bridgeApi } from '../api.js'
import { appsAccessForSession, useAppsAccess } from '../apps/access.js'
import { AppsView } from '../apps/AppsView.js'
import type { AppsRequest } from '../apps/answer.js'

interface Turn {
  turn: number
  status: string
  end?: { data?: { reason?: { kind?: string } } }
  data?: { get(key: string): { closing?: {
    turn: number
    step: number
    status: string
    finalNode?: { kind: string; messageId?: string; turn: number; step: number; seq: number; interrupted?: boolean }
  } } | undefined }
}

interface Face {
  sessionId: string
  access: ReturnType<ReturnType<typeof appsAccessForSession>>
  useAccess?: (key: string) => boolean
}

function ScopedApps({ sessionId, access, seq }: Face & { seq: number }) {
  const grant = useAppsAccess(access)
  const request = useMemo<AppsRequest>(() =>
    (body, signal) => bridgeApi.appsAnswer(sessionId, seq, body, signal), [sessionId, seq])
  if (!grant?.scope || !grant.answers.includes(seq)) return null
  return <AppsView request={request} key={JSON.stringify([sessionId, seq, grant.scope])} />
}

function AuthorizedApps(props: Face & { seq: number }) {
  const allowed = props.useAccess!('session/prompt')
  return allowed === true ? <ScopedApps {...props} /> : null
}

// A completed host message supplies only its identity. Neither its body nor
// streaming assistant events are an Apps source or proof of authorization.
function AppsTail({ turn, seq, ...face }: Face & { turn: Turn; seq?: number }) {
  if (!face.sessionId || !face.useAccess || !face.access || seq === undefined || !Number.isSafeInteger(seq) ||
      seq < 0 || turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return null
  const closing = turn.data?.get?.('turn-tail')?.closing
  const node = closing?.finalNode
  if (closing?.status !== 'settled' || node?.kind !== 'assistant' || !node.messageId ||
      node.interrupted || node.turn !== turn.turn || node.seq !== seq ||
      closing.turn !== turn.turn || closing.step !== node.step) return null
  return <AuthorizedApps {...face} seq={seq} />
}

// Hide the bridge envelope for plain and historical turns too. It carries
// private context and is unrelated to the presence of an Apps result.
export function appsQuestion(text: string, from: number) {
  const boundary = '</system_reminder>\n\n<user_message>\n'
  const suffix = '\n</user_message>'
  if (from || !text.startsWith('<system_reminder>\n') || !text.endsWith(suffix)) return undefined
  const end = text.indexOf(boundary)
  if (end < 0) return undefined
  const head = text.slice(0, end)
  if (!/^<lark_context /m.test(head)) return undefined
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

export function installAppsAnswers(ctx: Host, readOnly: boolean) {
  // Historical private blocks stay hidden in both owner and guest views.
  const fence = 'conversation.chat.markdown.fence'
  for (const key of RESERVED_FENCES) {
    ctx.slots.inject(fence, () => ctx.slots.register({ name: fence, key, id: 'workmate.' + key }, () => null))
  }
  ctx.inject?.(['uiConversation'], ({ uiConversation }) => {
    uiConversation?.userText?.register?.({ id: 'workmate.apps.question', order: 50, match: appsQuestion })
  })
  if (readOnly) return
  const accessFor = appsAccessForSession()
  const inject = (sessionId: string) => ({ sessionId, access: accessFor(sessionId) })
  const tail = 'conversation.chat.turnTail'
  ctx.slots.inject(tail, () => ctx.slots.register({ name: tail, id: 'workmate.apps', inject }, AppsTail))
}
