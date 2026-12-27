import { createHash } from 'node:crypto'
import { PAGE_FENCE, liveRequest } from '@workmate/live'
import { isExplicitPage } from './live/turn.js'
import { LIVE_DESIGN } from './live/design.js'
import { currentLiveBot, liveEnabled, type LiveOrigin, type LiveStore } from './live/policy.js'
import type { AgentDecision } from './session-coordinator.js'
import type { InboundLarkMessage, LarkBotConfig, EffectiveRouterConfig } from '@workmate/channel-lark'

export function directLive(bot: LarkBotConfig, msg: InboundLarkMessage, decision: AgentDecision,
  store?: LiveStore) {
  if (msg.senderType !== 'user' || !msg.senderOpenId ||
      msg.botId !== bot.id || msg.larkAppId !== bot.larkAppId || msg.localBusSynthetic ||
      !['mention', 'p2p', 'active-thread'].includes(decision.trigger)) return undefined
  if (!liveEnabled(currentLiveBot(bot, store), msg, store)) return undefined
  return liveRequest(decision.userText)
}

// Called only after channel admission and multi-mention arbitration.
export function routeLive(bot: LarkBotConfig, msg: InboundLarkMessage, decision: AgentDecision,
  router: EffectiveRouterConfig, store?: LiveStore, restored?: import('./live/turn.js').PageTurn) {
  const mode = restored?.mode ?? directLive(bot, msg, decision, store)
  if (!isExplicitPage(mode)) return { decision, router }
  return {
    decision: { ...decision, steerMode: undefined, allowSilentEmptyReply: false,
      sendIntermediateMessages: false },
    router: { ...router, enabled: false, coalesceQueuedMessages: false },
  }
}

// Public correlation labels, never access credentials. Authorization stays with the Owner route.
function scopeLabel(bot: string, session: string, group?: string) {
  const identity = group ? [bot, session, group] : [bot, session]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16)
}

export function liveScope(bot: LarkBotConfig | undefined, sessionId: string, origin?: LiveOrigin,
  store?: LiveStore): string | null {
  if (!sessionId || !bot || !liveEnabled(bot, origin, store)) return null
  return scopeLabel(bot.id, sessionId, origin?.chatType === 'group' ? origin.chatId : undefined)
}

// v1 group plans used the private-chat label. Only the authenticated conversation
// may match it, and only against the original turn's bridge context.
export function liveAccess(bot: LarkBotConfig | undefined, sessionId: string, origin: LiveOrigin, store: LiveStore) {
  const scope = liveScope(bot, sessionId, origin, store)
  if (!scope || !bot?.larkAppId) return { scope }
  return { scope, legacy: {
    scope: scopeLabel(bot.id, sessionId), botId: bot.id, appId: bot.larkAppId,
    chatType: origin.chatType, chatId: origin.chatId,
  } }
}

export function liveReminder(bot: LarkBotConfig, sessionId: string | undefined, trigger: string, text = '',
  origin?: LiveOrigin, store?: LiveStore) {
  if (!sessionId || !['mention', 'active-thread', 'p2p', 'peer-collab'].includes(trigger)) return undefined
  if (!liveEnabled(currentLiveBot(bot, store), origin, store)) return undefined
  const request = liveRequest(text)
  if (request === 'empty') return '<workmate_live>只回复「想用交互页探索什么？请在 /page 后写下问题。」不输出程序。</workmate_live>'
  return [
    '<workmate_live>',
    request === 'explicit'
      ? '用户明确请求 WorkMate 交互页。条件齐全时必须生成下述页面，缺少必要信息先问清。'
      : '普通问题只用自然语言回答。仅在操作能帮助理解时补充交互页。引用、缩进示例或讨论 /page 命令不触发。',
    '先在回复正文完整解答问题，按需写清结论、依据、假设、解释和建议，保留有用的例子与公开参考资料。只使用用户提供或可核实的事实。即使不打开交互页也应能读懂并使用答案。',
    '生成时仅在最终回复末尾写一个独立的 Markdown 围栏，首行是 ```' + PAGE_FENCE + '，末行是 ```。围栏内是自包含 HTML 片段。先写 <style> 和主体 DOM/SVG/Canvas，主体之后紧接一个顶层经典 <script>。源码不超过 48 KiB。不要混用围栏或在围栏外展示源码。平台自动附「打开交互页」，无需自行发卡或制作入口。',
    LIVE_DESIGN,
    '脚本只做本页同步计算和本地交互。用 document.querySelector 或 getElementById 取元素，用 addEventListener 绑定事件，用 textContent 更新文字。SVG 可直接写入页面或用 document.createElementNS(svg.namespaceURI, ...) 创建。省略 xmlns 和注释。不要使用标签内事件属性、innerHTML、模块、动态加载、异步任务、正则表达式或 try/catch。',
    '禁止外链、外部资源、联网、导航、表单提交、持久存储、跨窗口通信或调用工具。页面内不写凭据、个人信息、内部标识、主机路径或私有上下文。',
    '</workmate_live>',
  ].join('\n')
}
