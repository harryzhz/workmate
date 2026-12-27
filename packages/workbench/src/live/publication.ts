import { PAGE_REGISTRATION_MS } from '@workmate/live'
import type { InboundLarkMessage } from '@workmate/channel-lark'

const MAX_WAITERS = 32
const MAX_PUBLICATIONS = 128
const keyFor = (session: string, seq: number) => JSON.stringify([session, seq])

interface Flight {
  deadline: number
  bot: string
  chat: string
  group: boolean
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
export class PagePublications {
  private readonly flights = new Map<string, Flight>()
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
    this.flights.set(key, { deadline, bot: msg.botId, chat: msg.chatId, group: msg.chatType === 'group', messages, cancel })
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

  revoke(bot: string, message: string, chat?: string) {
    for (const flight of this.flights.values()) {
      if (chat && chat !== flight.chat) continue
      if (bot !== flight.bot && !(flight.group && chat === flight.chat)) continue
      if (flight.messages.has(message)) flight.cancel.abort()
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
        timer = setTimeout(finish, PAGE_REGISTRATION_MS, 'unknown')
        timer.unref?.()
      }
    })
  }
}
