import { pendingFence, projectReplyBlocks } from '@workmate/live'

type Wire = Record<string, unknown>
function record(value: unknown): value is Wire {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// A delta may end in the middle of a marker or its language name. Once a fence
// can begin, wait for the durable message to resolve examples and hidden blocks.
// Keep the wire indexes and timing intact, without retaining any model source.
class ViewerAttempt {
  private withheld = false
  private prefix = ''
  private block: unknown

  private delta(index: unknown, text: string, closing = false) {
    if (this.withheld) {
      if (!closing || index !== this.block) return ''
      const marker = pendingFence(text)
      return marker ? text.slice(0, marker.at) : ''
    }
    if (this.prefix && index !== this.block) {
      this.withheld = true
      return ''
    }
    const source = closing ? text : this.prefix + text
    this.prefix = ''
    const marker = pendingFence(source)
    if (!marker) return source
    this.block = index
    if (marker.complete || closing || source.length - marker.at > 64) this.withheld = true
    else this.prefix = source.slice(marker.at)
    return source.slice(0, marker.at)
  }

  chunk(chunk: unknown): unknown {
    if (!record(chunk)) return chunk
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      return { ...chunk, text: this.delta(chunk.index, chunk.text) }
    }
    const block = chunk.block
    if (chunk.type === 'block-end' && record(block) && block.type === 'text' && typeof block.text === 'string') {
      return { ...chunk, block: { ...block, text: this.delta(chunk.index, block.text, true) } }
    }
    return chunk
  }

  compact(stream: unknown[]) {
    return stream.map(item => {
      if (!record(item)) return item
      if (item.type === 'chunk') return { ...item, chunk: this.chunk(item.chunk) }
      if (item.type !== 'text-chunks' || !Array.isArray(item.texts)) return item
      return { ...item, texts: item.texts.map(s => typeof s === 'string' ? this.delta(item.index, s) : '') }
    })
  }
}

function publicMessage(message: Wire) {
  if (!Array.isArray(message.content)) return message
  const texts = message.content.flatMap(block =>
    block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
  const projected = projectReplyBlocks(texts)
  if (!projected.pageDetected) return message
  let index = 0
  const content = message.content.map(block => block?.type === 'text'
    ? { ...block, text: projected.texts[index++] ?? '' } : block)
  return { ...message, content }
}

// Session history duplicates assistant text in the committed message and in
// compact provider chunks. Project both copies without mutating Owner history.
function publicEntry(entry: unknown): unknown {
  if (!record(entry) || !record(entry.event)) return entry
  const { event } = entry
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return entry
  const data = event.data
  if (!record(data)) return entry
  return { ...entry, event: { ...event, data: {
    ...data,
    ...(record(data.message) && { message: publicMessage(data.message) }),
    ...(Array.isArray(data.stream) && { stream: new ViewerAttempt().compact(data.stream) }),
  } } }
}

function page(value: Wire) {
  return Array.isArray(value.records) ? { ...value, records: value.records.map(publicEntry) } : value
}

// session/events, session/page and session/wait share the same record envelope.
export function viewerHistory(bytes: Buffer, contentType: string) {
  if (!/^application\/json\b/i.test(contentType) || !bytes.includes('records')) return bytes
  const response: unknown = JSON.parse(bytes.toString('utf8'))
  if (!record(response) || !record(response.result) || !record(response.result.value)) return bytes
  const value = response.result.value
  const visible = record(value.output) ? { ...value, output: page(value.output) } : page(value)
  return Buffer.from(JSON.stringify({ ...response, result: { ...response.result, value: visible } }))
}

// One stream owns at most one active attempt. A reconnect can start with a
// compact active prefix instead of a start frame. Unknown suffixes stay hidden.
export async function* viewerFrames(source: AsyncIterable<unknown>) {
  let attempt: { id: unknown; guard: ViewerAttempt } | undefined
  for await (const value of source) {
    if (!record(value)) { yield value; continue }
    if (value.type === 'snapshot') {
      const baseline = value.assistantStream
      const active = record(baseline) && baseline.activeAttempt
      attempt = undefined
      if (record(baseline) && record(active) && Array.isArray(active.stream)) {
        attempt = { id: active.attemptId, guard: new ViewerAttempt() }
        const activeAttempt = { ...active, stream: attempt.guard.compact(active.stream) }
        yield { ...page(value), assistantStream: { ...baseline, activeAttempt } }
      } else yield page(value)
      continue
    }
    const frame = value.frame
    if (value.type !== 'assistant-stream' || !record(frame)) { yield publicEntry(value); continue }
    if (frame.type === 'start') attempt = { id: frame.attemptId, guard: new ViewerAttempt() }
    if (frame.type === 'end') attempt = undefined
    if (frame.type !== 'chunk') { yield value; continue }
    if (attempt && frame.attemptId === attempt.id) {
      yield { ...value, frame: { ...frame, chunk: attempt.guard.chunk(frame.chunk) } }
    }
  }
}
