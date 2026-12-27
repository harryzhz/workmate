import { MAX_PROGRAM_ANSWER, PAGE_FENCE, readPage } from '@workmate/live'

export const PREVIEW = 'workmate-page-preview'

interface Block { kind: string; text?: string }
interface Step {
  turn: number
  step: number
  status: string
  blocks?: Block[]
  finalNode?: {
    kind: string; turn: number; step: number; seq: number; messageId?: string
    interrupted?: boolean; blocks: Block[]
  }
}

interface Position { step: number; attempt: number; seq?: number }
export interface Turn {
  turn: number
  status: string
  end?: { data?: { reason?: { kind?: string } } }
  data?: { get?: (key: string) => { closing?: Step; owner?: Position } | undefined }
  steps?: { step: number; data: { get(key: string): Step | undefined } }[]
}

interface Match {
  location: { turn?: Turn }
  event: { type: string; seq: number; data: { turn: number; step?: number; interrupted?: boolean } }
}
export interface PreviewNode {
  kind: string; key: string; id: string; target: string; groupTree: string; anchorSeq: number
  location: Match['location']; visibility: 'visible' | 'hidden'; data?: Position
}
interface Projection {
  start?: Match
  state?: { attempt: number }
  matches: Match[]
  key: string
  id: string
  current: ReadonlyMap<string, PreviewNode | null>
}

export function blockText(blocks: Block[] | undefined) {
  if (!Array.isArray(blocks) || blocks.length > 128) return undefined
  let raw = ''
  for (const block of blocks) {
    if (block?.kind === 'tool-call') return undefined
    if (block?.kind !== 'text' || typeof block.text !== 'string') continue
    if (raw.length + block.text.length > MAX_PROGRAM_ANSWER) return undefined
    raw += (raw ? '\n' : '') + block.text
  }
  return raw
}

export function completedNode(turn: Turn, seq: number) {
  if (turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return undefined
  const closing = turn.data?.get?.('turn-tail')?.closing
  const node = closing?.finalNode
  if (closing?.status !== 'settled' || node?.kind !== 'assistant' || !node.messageId ||
      node.interrupted || node.turn !== turn.turn || node.seq !== seq ||
      closing.turn !== turn.turn || closing.step !== node.step) return undefined
  return node
}

function latestStep(turn: Turn) {
  const location = turn.steps?.at(-1)
  const step = location?.data?.get?.('assistant-step')
  if (step && step.turn === turn.turn && step.step === location?.step && !step.finalNode?.interrupted) return step
}

export function previewText(turn: Turn, step: number) {
  const data = latestStep(turn)
  if (turn.status !== 'open' || turn.end || !data || data.step !== step) return
  if (data.status !== 'running' && data.status !== 'settled') return
  const raw = blockText(data.blocks)
  if (raw?.includes(PAGE_FENCE) && (data.status === 'running' || readPage(raw))) return raw
}

const resets = new Set(['step/start', 'assistant/attempt', 'llm/retry', 'llm/retry-started'])
const match = (event: Match['event']) =>
  ({ id: String(event.data.turn), role: event.type === 'turn/start' ? 'start' : 'update' })

// The host retires transient events on settlement. Keep the published seat only
// for the same final message. A replay with no previous preview uses the normal tail.
function handoff(context: Projection, scope: string) {
  const turn = context.start?.location.turn
  const seat = context.current.get('chat')?.data
  if (scope !== 'turn' || !seat || turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return null
  const step = latestStep(turn)
  const node = step?.finalNode
  if (!node?.messageId || step?.status !== 'settled' || node.step !== seat.step ||
      node.turn !== turn.turn || seat.attempt !== context.state?.attempt || !readPage(blockText(node.blocks) ?? '')) return null
  return { kind: 'turn', turn: turn.turn, key: PREVIEW, value: { owner: { ...seat, seq: node.seq } } }
}

function buildViewNode(context: Projection): PreviewNode | null {
  const current = context.current.get('chat')
  const hidden = current ? { ...current, visibility: 'hidden' as const, data: undefined } : null
  const location = context.start?.location
  const turn = location?.turn
  const last = context.matches.at(-1)?.event
  if (!turn || !location || !last || !context.state || last.data.turn !== turn.turn) return hidden
  const owner = turn.data?.get?.(PREVIEW)?.owner
  if (owner?.seq !== undefined && current && completedNode(turn, owner.seq)) {
    return { ...current, location, data: owner, anchorSeq: owner.seq + 0.1 }
  }
  if (resets.has(last.type) || last.data.interrupted || last.data.step === undefined ||
      !previewText(turn, last.data.step)) return hidden
  return {
    kind: PREVIEW, key: context.key, id: context.id, target: 'chat', visibility: 'visible',
    location, groupTree: 'turn', anchorSeq: last.seq + 0.1,
    data: { step: last.data.step, attempt: context.state.attempt },
  }
}

export const previewDefinition = {
  kind: PREVIEW, target: 'chat',
  match: { 'turn/start': match, 'assistant/live-chunk': match, 'assistant/message': match,
    'step/start': match, 'assistant/attempt': match, 'llm/retry': match,
    'llm/retry-started': match, 'turn/end': match },
  start: (_context: unknown, { event }: Match) => ({ attempt: event.seq }),
  update: (context: { state: { attempt: number } }, { event }: Match) =>
    resets.has(event.type) ? { attempt: event.seq } : context.state,
  publication: ({ event }: Match) => event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate',
  buildLocationData: handoff,
  buildViewNode,
}
