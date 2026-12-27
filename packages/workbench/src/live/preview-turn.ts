import { isPagePublic } from '@workmate/live/page-privacy'
import type { AssistantTextDelta } from '../assistant-text-stream.js'
import type { TurnExecutionHooksInput } from '../inbound/turn-execution-hooks.js'
import type { ActiveTurnRecord } from '../inbound/turn-state-registry.js'
import { directLive } from '../live.js'
import { confirmedParts } from './audience.js'
import { deliverLive, LiveDeliveryError, PreviewCardError, retireForFallback,
  sendPreviewCard, withPageReceipt, type PreviewCardReceipt } from './delivery.js'
import { restoredPreviewReceipt } from './preview-card.js'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import { pageTurn, samePageRecipient } from './turn.js'
import type { PagePreview } from './previews.js'

function eligible(input: TurnExecutionHooksInput) {
  const { bot, decision, latestItem: item, host, executingTurnCtx: ctx, sessionId } = input
  const { msg, activeTurn: turn } = item
  if (!host.liveAnswers?.previews || !host.store || !decision.useCard || input.mergedInput ||
      turn.pageRecalled || turn.inboundMsg?.pageSourceRecalled ||
      input.batchItems.length !== 1 || input.batchItems[0] !== item || turn.mergedInput || turn.pageDelivery?.early ||
      turn.pageDelivery?.mode === 'batch-text' || turn.cotId || turn.cotMessageId || turn.intermediateSentCount ||
      msg.parentId || msg.replyAnchorMessageId || msg.questionRequester || msg.questionMember || msg.localBusAutomationOrigin ||
      !['text', 'post'].includes(msg.msgType) || !Array.isArray(msg.imageKeys) || msg.imageKeys.length ||
      item.extraImageTargets?.length || item.prefetchedQuote ||
      item.handoffTurns?.length || item.recentContextImages?.length || item.recoveryReminder ||
      !ctx.batchAllHuman || ctx.senderOpenId !== msg.senderOpenId || ctx.originHumanAmbiguous || ctx.originFromAutomation ||
      ctx.steered || ctx.activeTurnIds?.length !== 1 || ctx.activeTurnIds[0] !== turn.id || ctx.messageId !== msg.messageId ||
      ctx.botId !== bot.id || ctx.chatId !== msg.chatId || ctx.larkAppId !== bot.larkAppId ||
      !decision.userText?.trim() || !isPagePublic(decision.userText)) return
  const mode = directLive(bot, msg, decision, host.store)
  if (!mode || mode === 'empty' || !samePageRecipient(turn, bot, msg, decision.replyMode)) return
  if (host.liveAnswers.previews.admitted(msg, sessionId)) return mode
}

function previewReceipt(input: TurnExecutionHooksInput, mode: NonNullable<ReturnType<typeof eligible>>) {
  const { latestItem: { msg, activeTurn: turn }, host, transport } = input
  const page = pageTurn(mode, input.decision)
  const warn = () => host.ctx.logger.info('[workmate] 预览卡撤销未确认，预览已失效')
  function recall() {
    if (turn.pageRecalled) return
    turn.pageRecalled = true
    if (!turn.settled && turn.pageDelivery) input.registry.persistActiveTurn(turn)
  }
  function mark(early: 'claimed' | PreviewCardReceipt) {
    turn.pageDelivery = { ...page, early }
    if (!turn.settled && !turn.pageRecalled) input.registry.persistActiveTurn(turn)
  }
  async function remove(receipt: PreviewCardReceipt) {
    try {
      await retireForFallback({ transport, msg, turnId: turn.id, replyMode: turn.replyMode, service: host.liveAnswers,
        signal: host.shutdownSignal, onRetired: clearConfirmedCard(turn, msg, turn.replyMode), warn }, receipt)
    } catch (error) {
      if (error instanceof LiveDeliveryError && error.retired) return recall()
      warn()
    }
  }
  return { recall, mark, remove }
}

// The receipt outlives the lease. A hot reload can verify and replace that
// exact card, but it cannot recreate the original preview or its grant.
export function createPreviewTurn(input: TurnExecutionHooksInput) {
  let mode: ReturnType<typeof eligible>
  try {
    mode = eligible(input)
  } catch {
    input.host.ctx.logger.info('[workmate] 预览授权检查失败，保留原回复流程')
    return
  }
  if (!mode) return
  const { latestItem, host, decision, sessionId, transport } = input
  const { recall, mark, remove } = previewReceipt(input, mode)
  const { msg, activeTurn: turn } = latestItem
  const signal = AbortSignal.any([input.cancelSignal, latestItem.cancelController.signal, host.shutdownSignal])
  let grant: PagePreview | undefined
  let creating: Promise<void> | undefined
  let closed = false
  let taken = false
  let attempt: string | undefined
  let exactInput: number | undefined
  let removing: Promise<void> | undefined
  const warn = (reason: string) => host.ctx.logger.info('[workmate] ' + reason)
  const current = () => !closed && !turn.pageRecalled && !signal.aborted && !host.isDisposed() && !input.isBatchCancelled() &&
    !input.isSilenced() && !turn.silencedByControl && !turn.mergedInput && !turn.pendingHandoff &&
    !host.pendingQuestionForTurn?.(sessionId, turn.id) && turn.sessionId === sessionId &&
    turn.targetTurn === exactInput && samePageRecipient(turn, host.store?.getBot(input.bot.id), msg, decision.replyMode)
  function stop() {
    closed = true
    grant?.revoke()
    signal.removeEventListener('abort', stop)
    const receipt = turn.pageDelivery?.early
    if (!taken && receipt && receipt !== 'claimed' && !host.shutdownSignal.aborted) removing ??= remove(receipt)
    return removing
  }
  async function send(preview: PagePreview) {
    try {
      mark('claimed')
      const receipt = await withPageReceipt(host.liveAnswers, msg,
        () => sendPreviewCard({ msg, transport, replyMode: decision.replyMode,
          entry: preview.entry, signal, cancelled: () => !preview.valid() }))
      if (host.liveAnswers?.hasRecalled(msg, [receipt.messageId])) recall()
      mark(receipt)
      if (!preview.confirm(receipt)) stop()
    } catch (error) {
      if (error instanceof LiveDeliveryError && error.retired) recall()
      stop()
      warn(error instanceof PreviewCardError && error.outcome === 'rejected'
        ? '预览卡被拒绝，保留原回复流程' : '预览卡回执未确认，不重复发卡')
    }
  }
  const start = () => {
    if (grant || !exactInput || turn.targetTurn !== exactInput || !turn.previewInput) return
    try {
      if (!current()) return stop()
      grant = host.liveAnswers!.previews.open(msg, sessionId, decision.replyMode, signal, current, recall)
      if (!grant) return stop()
      signal.addEventListener('abort', stop, { once: true })
      if (mode === 'explicit') creating = send(grant)
    } catch {
      stop()
      warn('预览入口不可用，保留原回复流程')
    }
  }
  return {
    start, stop,
    input(number: number, id: string) {
      if (exactInput || turn.userMessageId !== id || !id || !Number.isSafeInteger(number) || number < 1) return stop()
      exactInput = number
      start()
    },
    delta(update: AssistantTextDelta) {
      if (!grant || closed) return
      if (update.signal.aborted || update.sessionId !== sessionId || update.turn !== exactInput ||
          update.step !== 1 || (attempt && attempt !== update.attemptId)) return stop()
      attempt = update.attemptId
      const painted = grant.frame(update.text)
      if (!grant.valid()) return stop()
      if (painted && !creating) creating = send(grant)
    },
    progress() {
      // A reasoning block may precede a natural page. Give the admitted
      // preview the only card slot without retaining or sending reasoning.
      if (creating || grant?.valid()) return false
      stop()
      return true
    },
    async take() {
      await creating
      const receipt = turn.pageDelivery?.early
      if (receipt && receipt !== 'claimed' && !taken && grant?.valid()) {
        taken = true
        return receipt
      }
      stop()
      await removing
    },
    commit() {
      grant?.commit()
      stop()
    },
  }
}

export type PreviewTurn = NonNullable<ReturnType<typeof createPreviewTurn>>

type FinishingTurn = Pick<ActiveTurnRecord, 'preview' | 'pageDelivery' | 'pageRecalled'> &
  Partial<Pick<ActiveTurnRecord, 'id' | 'inboundMsg' | 'replyMode'>>

function clearConfirmedCard(turn: FinishingTurn, msg: Delivery['msg'], mode: Delivery['replyMode']) {
  return (key: string) => {
    const page = turn.pageDelivery
    if (!page?.early || page.early === 'claimed') return
    if (previewReceiptKey(turn.inboundMsg ?? msg, turn.replyMode ?? mode, page.early) === key) {
      turn.pageDelivery = { ...page, early: 'claimed' }
    }
  }
}

export async function discardPreview(turn: ActiveTurnRecord, warn: (text: string) => void, service?: Delivery['service']) {
  if (turn.preview) return turn.preview.stop()
  const saved = restoredPreviewReceipt(turn.inboundMsg, turn.pageDelivery?.early)
  if (!saved || !turn.inboundMsg) return
  try {
    await retireForFallback({ transport: turn.transport, msg: turn.inboundMsg, turnId: turn.id, replyMode: turn.replyMode,
      service, signal: turn.cancelController?.signal ?? new AbortController().signal,
      onRetired: clearConfirmedCard(turn, turn.inboundMsg, turn.replyMode), warn }, saved)
  } catch (error) {
    if (error instanceof LiveDeliveryError && error.retired) turn.pageRecalled = true
    warn('历史预览卡撤销未确认，未恢复草稿授权')
  }
}

type Delivery = Parameters<typeof deliverLive>[0]

export async function finishPage(input: Delivery, turn: FinishingTurn) {
  const preview = turn.preview
  const cancelled = input.cancelled
  input = { ...input, turnId: turn.id ?? input.turnId,
    cancelled: () => !!turn.pageRecalled || cancelled(), onRetired: clearConfirmedCard(turn, input.msg, input.replyMode) }
  const receipt = preview ? await preview.take() : restoredPreviewReceipt(input.msg, turn.pageDelivery?.early)
  const original = turn.pageDelivery?.early
  if (turn.pageRecalled || (original && original !== 'claimed' &&
      input.service?.hasRecalled(input.msg, [original.messageId]))) {
    preview?.stop()
    throw new LiveDeliveryError('预览卡已撤回，已停止投递', true)
  }
  if (!receipt) return deliverLive(original ? { ...input, previewAttempt: true } : input)
  if (!input.useCard || !input.service?.previews?.admitted(input.msg, input.session) ||
      !confirmedParts(input.msg, input.replyMode, [receipt])) {
    preview?.stop()
    await retireForFallback(input, receipt)
    return deliverLive({ ...input, previewAttempt: true })
  }
  try {
    return await deliverLive({ ...input, earlyCard: receipt,
      onPublished: preview?.commit, onPreviewRevoked: preview?.stop })
  } finally {
    preview?.stop()
  }
}
