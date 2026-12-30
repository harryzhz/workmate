import type { ServerResponse } from 'node:http'
import type { AppsStreamEvent } from '../apps/stream-hub.js'
import type { AppsPreviews } from '../apps/previews.js'
import { sendPlainText } from '../http-navigation-guard.js'

const HEARTBEAT_MS = 3000
const DRAIN_MS = 6000

// Snapshot first. Under backpressure retain only the newest frame, never a
// queue of partial answers. A terminal event preempts that pending frame.
export function servePreview(res: ServerResponse, previews: AppsPreviews, id: string) {
  const controller = new AbortController()
  let pending: AppsStreamEvent | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let blocked = false
  function close() {
    pending = undefined
    clearInterval(heartbeat)
    clearTimeout(deadline)
    res.off('drain', drain)
    res.off('close', close)
    res.off('error', close)
    controller.abort()
  }
  function send(value: string, terminal = false) {
    if (controller.signal.aborted || res.destroyed || res.writableEnded) return close()
    try {
      if (terminal) {
        close()
        if (blocked) return void res.destroy()
        return void res.end(value)
      }
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
          'referrer-policy': 'no-referrer', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-origin',
        })
      }
      if (res.write(value) || controller.signal.aborted) return
    } catch {
      // A broken viewer cannot interrupt the turn or a different viewer.
      close()
      process.emitWarning('Apps预览响应写入失败，已关闭当前连接')
      return void res.destroy()
    }
    blocked = true
    res.once('drain', drain)
    deadline = setTimeout(() => { close(); res.destroy() }, DRAIN_MS)
    deadline.unref?.()
  }
  function drain() {
    blocked = false
    clearTimeout(deadline)
    if (pending && reader?.valid()) {
      const event = pending
      pending = undefined
      emit(event)
    }
  }
  function emit(event: AppsStreamEvent) {
    const terminal = event.type !== 'snapshot' && event.type !== 'frame'
    if (!terminal && blocked) { pending = event; return }
    send('data: ' + JSON.stringify(event) + '\n\n', terminal)
  }
  res.once('close', close)
  res.once('error', close)
  const reader = previews.subscribe(id, controller.signal, emit)
  if (!reader) {
    close()
    return sendPlainText(res, 403, 'Forbidden')
  }
  if (controller.signal.aborted) return
  heartbeat = setInterval(() => {
    if (reader.valid() && !blocked) send(': heartbeat\n\n')
  }, HEARTBEAT_MS)
  heartbeat.unref?.()
}
