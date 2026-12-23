import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-questions'
import type { LarkAskUserAnswerItem } from '@workmate/channel-lark'

const ADMISSION_TIMEOUT_MS = 5 * 60_000

export type QuestionDelivery =
  | { readonly kind: 'followup'; readonly messageId: string }
  | { readonly kind: 'native'; readonly callId: string; readonly answers: readonly LarkAskUserAnswerItem[] }

function matchesQuestionMessage(delivery: QuestionDelivery, message: UserMessage): boolean {
  if (delivery.kind === 'followup') return message.id === delivery.messageId
  const source = message.source
  if (source?.kind !== 'user-question-reply' || source.callId !== delivery.callId || source.outcome !== 'answered') return false
  const block = message.content?.[0]
  if (block?.type !== 'text') return false
  try {
    const data = JSON.parse(block.text)
    return data?.kind === 'answer_to_pending_question' && data.callId === delivery.callId &&
      isDeepStrictEqual(data.answers, delivery.answers)
  } catch {
    // Unstructured user input cannot acknowledge a structured reply.
    return false
  }
}

export function isQuestionReceipt(delivery: QuestionDelivery, event: SessionEvent): boolean {
  return event.type === 'user/message' && matchesQuestionMessage(delivery, event.data)
}

function queuedMessage(agent: Agent, delivery: QuestionDelivery) {
  const matches = (message: UserMessage) => matchesQuestionMessage(delivery, message)
  return agent.inbox?.nextStep.find(matches) ?? agent.inbox?.nextTurn.find(matches)
}

export function withdrawQueuedAnswer(agent: Agent, delivery: QuestionDelivery): boolean {
  const queued = queuedMessage(agent, delivery)
  if (!queued) return false
  if (!agent.inbox.remove(queued.id)) throw new Error('原回答仍在处理中')
  return true
}

/** Cold resume can restore an interrupted claim to the inbox. Withdraw only that exact copy before retry. */
export function prepareQuestionRetry(agent: Agent, delivery: QuestionDelivery): boolean {
  if (agent.session.snapshotEvents().some((event) => isQuestionReceipt(delivery, event))) return false
  if (!withdrawQueuedAnswer(agent, delivery) && agent.status === 'running') throw new Error('请等待原轮接收结果')
  return true
}

/** Register before steer/followup. A claim may still be rejected before user/message. */
export function watchQuestionAdmission(
  ctx: Context,
  sessionId: string,
  delivery: QuestionDelivery,
  accepted: () => void,
  rejected: () => void,
): () => void {
  let claimedTurn: number | undefined
  let finished = false
  const off: (() => void)[] = []
  const stop = () => {
    finished = true
    clearTimeout(timer)
    for (const unsubscribe of off.splice(0)) unsubscribe()
  }
  const finish = (callback: () => void) => {
    if (finished) return
    stop()
    callback()
  }
  const timer = setTimeout(() => finish(rejected), ADMISSION_TIMEOUT_MS)
  timer.unref?.()
  off.push(ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId) return
    if (isQuestionReceipt(delivery, event)) finish(accepted)
    else if (event.type === 'turn/end' && claimedTurn !== undefined && event.data.turn === claimedTurn) finish(rejected)
  }, { global: true }))
  off.push(ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (agent.session.id === sessionId && matchesQuestionMessage(delivery, message)) claimedTurn = turn
  }, { global: true }))
  off.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (agent.session.id === sessionId && matchesQuestionMessage(delivery, message)) finish(rejected)
  }, { global: true }))
  off.push(ctx.on('agent/status', ({ agent, status }) => {
    if (agent.session.id === sessionId && status === 'idle' && !queuedMessage(agent, delivery)) finish(rejected)
  }, { global: true }))
  return stop
}
