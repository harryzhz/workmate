import { APPS_REGISTRATION_MS } from '@workmate/apps'
import type { InboundLarkMessage } from '@workmate/channel-lark'
import { appsRecallMatches } from './turn.js'

const MAX_WAITERS = 32
const MAX_PUBLICATIONS = 128
const MAX_PENDING_RECALLS = 128
const keyFor = (session: string, seq: number) => JSON.stringify([session, seq])

type Audience = Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType'>

interface Flight {
  deadline: number
  audience: Audience
  messages: ReadonlySet<string>
  cancel: AbortController
}

type Outcome = 'settled' | 'unknown' | 'denied'
interface Reader {
  key: string
  arm(deadline: number): void
  finish(outcome: Outcome): void
}

// Only the delivery knows when its final receipt is due. Keep neither the
// draft nor a promise for the answer here. Readers recheck storage and access.
export class AppsPublications {
  private readonly flights = new Map<string, Flight>()
  private readonly requests = new Set<{ audience: Audience; ids: Set<string> }>()
  private readonly readers = new Set<Reader>()
  private readonly settled = new Set<string>()

  constructor(private readonly shutdown: AbortSignal) {}

  begin(session: string, seq: number, msg: InboundLarkMessage, messages: ReadonlySet<string>,
    deadline: number, signal: AbortSignal) {
    const key = keyFor(session, seq)
    if (this.flights.has(key)) return 'duplicate' as const
    // Capacity pressure must never suppress the text reply or extend an untracked wait.
    if (this.flights.size >= MAX_PUBLICATIONS) return
    const cancel = new AbortController()
    const stop = AbortSignal.any([signal, this.shutdown, cancel.signal])
    this.settled.delete(key)
    const { botId, chatId, chatType } = msg
    this.flights.set(key, { deadline, audience: { botId, chatId, chatType }, messages, cancel })
    for (const reader of this.readers) if (reader.key === key) reader.arm(deadline)
    const finish = () => {
      if (this.flights.get(key)?.cancel !== cancel) return
      stop.removeEventListener('abort', finish)
      this.flights.delete(key)
      // A late reader of a failed or recalled delivery need not wait for registration again.
      this.settled.add(key)
      if (this.settled.size > MAX_PUBLICATIONS) this.settled.delete(this.settled.values().next().value!)
      for (const reader of this.readers) if (reader.key === key) reader.finish('settled')
    }
    if (stop.aborted) finish()
    else stop.addEventListener('abort', finish, { once: true })
    return { signal: stop, finish }
  }

  // Only the ACK reveals the sent message ID. Keep same-audience recalls for
  // the duration of this request, even if the ordinary caches roll over.
  watchReceipt({ botId, chatId, chatType }: Audience) {
    if (this.requests.size >= MAX_PUBLICATIONS) throw Error('Apps回执核验已达上限')
    const request = { audience: { botId, chatId, chatType }, ids: new Set<string>() }
    this.requests.add(request)
    return {
      recalled: (id: string) => request.ids.size > MAX_PENDING_RECALLS || request.ids.has(id),
      off: () => this.requests.delete(request),
    }
  }

  revoke(bot: string, message: string, chat?: string) {
    for (const request of this.requests) {
      if (request.ids.size <= MAX_PENDING_RECALLS && appsRecallMatches(request.audience, bot, chat)) {
        request.ids.add(message)
      }
    }
    for (const flight of this.flights.values()) {
      if (flight.messages.has(message) && appsRecallMatches(flight.audience, bot, chat)) flight.cancel.abort()
    }
  }

  wait(session: string, seq: number, signal: AbortSignal): Promise<Outcome> {
    const key = keyFor(session, seq)
    if (this.readers.size >= MAX_WAITERS || signal.aborted || this.settled.has(key)) return Promise.resolve('denied')
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout>
      const abort = () => finish('denied')
      const finish = (outcome: Outcome) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.readers.delete(reader)
        resolve(outcome)
      }
      const arm = (deadline: number) => {
        clearTimeout(timer)
        timer = setTimeout(finish, Math.max(0, deadline - Date.now()), 'denied')
        timer.unref?.()
      }
      const reader = { key, finish, arm }
      this.readers.add(reader)
      signal.addEventListener('abort', abort, { once: true })
      const flight = this.flights.get(key)
      if (flight) arm(flight.deadline)
      else {
        timer = setTimeout(finish, APPS_REGISTRATION_MS, 'unknown')
        timer.unref?.()
      }
    })
  }
}
