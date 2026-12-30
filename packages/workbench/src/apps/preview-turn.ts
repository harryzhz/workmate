import { isAppsPublic } from '@workmate/apps/apps-privacy'
import type { AgentDecision } from '../session-coordinator.js'
import type { TurnExecutionHooksInput } from '../inbound/turn-execution-hooks.js'
import type { ActiveTurnRecord } from '../inbound/turn-state-registry.js'
import { asksForDetails, designNotes } from './brief.js'
import { directApps } from '../apps.js'
import { deliverApps, AppsDeliveryError, retireForFallback } from './delivery.js'
import { restoredPreviewReceipt } from './preview-card.js'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import { sameAppsRecipient } from './turn.js'

function eligible(input: TurnExecutionHooksInput) {
  const { bot, decision, latestItem: item, host, executingTurnCtx: ctx, sessionId } = input
  const { msg, activeTurn: turn } = item
  if (!host.appsAnswers?.previews || !host.store || !decision.useCard || input.mergedInput ||
      turn.appsRecalled || turn.inboundMsg?.appsSourceRecalled ||
      input.batchItems.length !== 1 || input.batchItems[0] !== item || turn.mergedInput || turn.appsDelivery?.early ||
      turn.appsDelivery?.mode === 'batch-text' || turn.cotId || turn.cotMessageId || turn.intermediateSentCount ||
      msg.parentId || msg.replyAnchorMessageId || msg.questionRequester || msg.questionMember || msg.localBusAutomationOrigin ||
      !['text', 'post'].includes(msg.msgType) || !Array.isArray(msg.imageKeys) || msg.imageKeys.length ||
      item.extraImageTargets?.length || item.prefetchedQuote ||
      item.handoffTurns?.length || item.recentContextImages?.length || item.recoveryReminder ||
      !ctx.batchAllHuman || ctx.senderOpenId !== msg.senderOpenId || ctx.originHumanAmbiguous || ctx.originFromAutomation ||
      ctx.steered || ctx.activeTurnIds?.length !== 1 || ctx.activeTurnIds[0] !== turn.id || ctx.messageId !== msg.messageId ||
      ctx.botId !== bot.id || ctx.chatId !== msg.chatId || ctx.larkAppId !== bot.larkAppId ||
      !decision.userText?.trim() || !isAppsPublic(decision.userText)) return
  const mode = directApps(bot, msg, decision, host.store)
  if (!mode || mode === 'empty' || !sameAppsRecipient(turn, bot, msg, decision.replyMode)) return
  if (host.appsAnswers.previews.admitted(msg, sessionId)) return mode
}

// The main turn may attest source eligibility, never supply a single byte of draft code.
export function createPreviewTurn(input: TurnExecutionHooksInput) {
  try {
    if (!eligible(input)) return
  } catch {
    input.host.ctx.logger.info('[workmate] 预览授权检查失败，保留原回复流程')
    return
  }
  const turn = input.latestItem.activeTurn
  let exact: number | undefined
  let stopped = false
  return {
    stop() { stopped = true },
    input(number: number, id: string) {
      if (exact || turn.userMessageId !== id || !id || !Number.isSafeInteger(number) || number < 1) stopped = true
      else exact = number
    },
    allowed() {
      return !stopped && !!exact && exact === turn.targetTurn && !!turn.previewInput &&
        !turn.pendingHandoff && !turn.mergedInput && !turn.silencedByControl
    },
  }
}

export type PreviewTurn = NonNullable<ReturnType<typeof createPreviewTurn>>

type FinishingTurn = Pick<ActiveTurnRecord, 'preview' | 'appsDelivery' | 'appsRecalled' | 'answer'> &
  Partial<Pick<ActiveTurnRecord, 'id' | 'inboundMsg' | 'replyMode' | 'startedAtMs'>>

function clearConfirmedCard(turn: FinishingTurn, msg: Delivery['msg'], mode: Delivery['replyMode']) {
  return (key: string) => {
    const apps = turn.appsDelivery
    if (!apps?.early || apps.early === 'claimed') return
    if (previewReceiptKey(turn.inboundMsg ?? msg, turn.replyMode ?? mode, apps.early) === key) {
      turn.appsDelivery = { ...apps, early: 'claimed' }
    }
  }
}

export async function discardPreview(turn: ActiveTurnRecord, warn: (text: string) => void, service?: Delivery['service']) {
  if (turn.preview) return turn.preview.stop()
  const saved = restoredPreviewReceipt(turn.inboundMsg, turn.appsDelivery?.early)
  if (!saved || !turn.inboundMsg) return
  try {
    await retireForFallback({ transport: turn.transport, msg: turn.inboundMsg, turnId: turn.id, replyMode: turn.replyMode,
      service, signal: AbortSignal.any([turn.cancelController?.signal, service?.shutdown]
        .filter((signal): signal is AbortSignal => !!signal)),
      onRetired: clearConfirmedCard(turn, turn.inboundMsg, turn.replyMode), warn }, saved)
  } catch (error) {
    if (error instanceof AppsDeliveryError && error.retired) turn.appsRecalled = true
    warn('历史预览卡撤销未确认，未恢复草稿授权')
  }
}

type Delivery = Parameters<typeof deliverApps>[0]

export async function finishApps(input: Delivery, turn: FinishingTurn, target?: AgentDecision & { provider?: string }) {
  const cancelled = input.cancelled
  input = { ...input, turnId: turn.id ?? input.turnId,
    cancelled: () => !!turn.appsRecalled || cancelled(), onRetired: clearConfirmedCard(turn, input.msg, input.replyMode) }
  const receipt = restoredPreviewReceipt(input.msg, turn.appsDelivery?.early)
  if (turn.appsRecalled || (receipt && input.service?.hasRecalled(input.msg, [receipt.messageId]))) {
    throw new AppsDeliveryError('预览卡已撤回，已停止投递', true)
  }
  if (receipt && input.useCard && input.service?.previews.admitted(input.msg, input.session)) {
    return deliverApps({ ...input, earlyCard: receipt })
  }
  if (receipt) await retireForFallback(input, receipt)
  // Recovery can only send public prose. Never rehydrate source or start a second job from history.
  const generate = !!target && !input.recoveredText && !input.empty && turn.appsDelivery?.mode === 'explicit'
  const seq = turn.answer?.seq
  const canStart = generate && !turn.answer?.redacted && seq !== undefined && !!input.service?.jobs
  const text = generate && !canStart ? input.text + '\n\n未能确认本题的 Apps 生成权限，请重试。' : input.text
  const result = await deliverApps({ ...input, text, recoveredText: true })
  if (canStart && !asksForDetails(result.text) && !input.cancelled() && !input.signal.aborted) {
    // The verified body alone may provide design context. A changed or tainted
    // body can never be a substitute source of private or tool-derived facts.
    const design = !turn.answer?.usedTools && input.text === result.text ? designNotes(result.text) : undefined
    const started = input.service!.jobs.start({ delivery: input, seq, target, design, receipts: result.confirmed,
      startedAtMs: turn.startedAtMs, preview: !!turn.preview?.allowed() })
    if (started === false && !input.cancelled() && !input.signal.aborted) {
      await deliverApps({ ...input, text: 'Apps 暂时无法启动，请稍后重试。', recoveredText: true, preceding: result.confirmed })
    }
  }
  return result
}
