import { MAX_PROGRAM_ANSWER, APPS_PREVIEW_TTL_MS } from '@workmate/apps'
import { readStaticFrame } from '@workmate/apps/sandbox'
import type { StreamingAppsFrame } from '@workmate/apps/stream-apps'
import { APPS_PATH, appsPost } from './sidebar-request.js'

type Outcome = 'commit' | 'ended' | 'unavailable' | 'disconnected'
export type PreviewState = StreamingAppsFrame | Outcome | 'connecting' | 'waiting' | 'offline' | 'reconnecting'
const STREAM_TYPE = 'text/event-stream'
// Quotes and newlines can double the serialized frame size in JSON.
const MAX_EVENT_BYTES = MAX_PROGRAM_ANSWER * 2 + 2048
const IDLE_TIMEOUT = 12_000
const MAX_CONNECTIONS = 8

function parseEvent(raw: string) {
  const lines = raw.split('\n').filter(line => !line.startsWith(':'))
  if (!lines.length) return 'heartbeat'
  if (lines.some(line => !line.startsWith('data:'))) return 'ended'
  const event = JSON.parse(lines.map(line => line.slice(5)).join('\n'))
  if (event?.type === 'commit') return 'commit'
  if (event?.type !== 'snapshot' && event?.type !== 'frame') return 'ended'
  if (event.type === 'snapshot' && event.frame === undefined) return { snapshot: true }
  const frame = readStaticFrame(event.frame)
  return frame ? { snapshot: event.type === 'snapshot', frame } : 'ended'
}

// Delimit bytes before decoding. Even an arbitrary split within UTF-8 or CRLF
// needs only one bounded buffer. A terminal event wins over queued frames.
function decoder() {
  const buffer = new Uint8Array(MAX_EVENT_BYTES)
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  let cr = false
  let started = false
  return (bytes: Uint8Array, heartbeat: () => void) => {
    let latest: StreamingAppsFrame | 'waiting' | undefined
    for (const byte of bytes) {
      const skip = cr && byte === 10
      cr = byte === 13
      if (skip) continue
      const value = cr ? 10 : byte
      if (value === 10 && !length) continue
      if (value === 10 && buffer[length - 1] === 10) {
        const event = parseEvent(utf8.decode(buffer.subarray(0, length - 1)))
        length = 0
        if (event === 'ended' || event === 'commit') return event
        heartbeat()
        if (event === 'heartbeat') continue
        if (started === event.snapshot) return 'ended'
        started = true
        latest = event.frame ?? 'waiting'
        continue
      }
      if (length >= buffer.length) return 'ended'
      buffer[length++] = value
    }
    return latest
  }
}

// Closing an already aborted network stream may itself reject. The caller
// always discards that connection and will never consume another event from it.
function cancelStream(stream: Pick<ReadableStream, 'cancel'>) {
  void stream.cancel().catch(() => {})
}

async function readPreview(id: string, signal: AbortSignal, heartbeat: () => void,
  paint: (frame: StreamingAppsFrame | 'waiting') => void): Promise<Outcome> {
  const endpoint = location.origin + APPS_PATH
  const response = await fetch(endpoint, appsPost({ op: 'stream', id }, signal, STREAM_TYPE))
  if (signal.aborted || response.status !== 200 || !response.body || response.redirected ||
      response.url !== endpoint || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== STREAM_TYPE) {
    if (response.body) cancelStream(response.body)
    // Pending receipts, unknown grants and closed previews all return 403.
    // Never probe again or infer an outcome from a refused subscription.
    return 'unavailable'
  }
  const reader = response.body.getReader()
  const decode = decoder()
  const cancel = () => cancelStream(reader)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) return 'disconnected'
      try {
        const event = decode(value, heartbeat)
        if (event === 'commit' || event === 'ended') return event
        if (event) paint(event)
      } catch {
        // A malformed stream loses its grant. Never retry it as an ordinary page.
        return 'ended'
      }
    }
    return 'disconnected'
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!signal.aborted) cancel()
    reader.releaseLock()
  }
}

export function observePreview(id: string, publish: (state: PreviewState) => void) {
  let current: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempts = 0
  let away = false
  let offline = navigator.onLine === false
  let closed = false
  const deadline = Date.now() + APPS_PREVIEW_TTL_MS
  const expiry = setTimeout(() => end('ended'), APPS_PREVIEW_TTL_MS)
  function disconnect() {
    clearTimeout(timer)
    current?.abort()
    current = undefined
  }
  function suspend(state: 'connecting' | 'reconnecting' = 'connecting') {
    disconnect()
    publish(offline ? 'offline' : state)
  }
  function dispose() {
    closed = true
    disconnect()
    clearTimeout(expiry)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pagehide', leave)
    window.removeEventListener('pageshow', resume)
    window.removeEventListener('offline', lost)
    window.removeEventListener('online', online)
  }
  function end(state: Outcome) {
    dispose()
    publish(state)
  }
  function visibility() { if (document.hidden) suspend(); else connect() }
  function leave() { away = true; suspend() }
  function resume() { away = false; connect() }
  function lost() { offline = true; suspend() }
  function online() {
    if (!offline) return
    offline = false
    publish('connecting')
    connect()
  }
  function connect() {
    if (closed || current || away || document.hidden || offline) return
    if (Date.now() >= deadline) return end('ended')
    if (attempts >= MAX_CONNECTIONS) return end('disconnected')
    const controller = current = new AbortController()
    const finish = (result: Outcome) => {
      if (current !== controller) return
      if (result !== 'disconnected' || attempts >= MAX_CONNECTIONS) return end(result)
      suspend('reconnecting')
      timer = setTimeout(connect, Math.min(4000, 500 * 2 ** (attempts - 1)))
    }
    const heartbeat = () => {
      clearTimeout(timer)
      timer = setTimeout(() => finish('disconnected'), IDLE_TIMEOUT)
    }
    attempts++
    heartbeat()
    void readPreview(id, controller.signal, heartbeat, frame => {
      if (current === controller && !document.hidden && Date.now() < deadline) publish(frame)
    }).then(finish, () => finish('disconnected'))
  }
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', resume)
  window.addEventListener('offline', lost)
  window.addEventListener('online', online)
  connect()
  return dispose
}
