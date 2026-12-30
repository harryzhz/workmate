import { createHash } from 'node:crypto'
import { appsRequest } from '@workmate/apps'
import { isExplicitApps } from './apps/turn.js'
import { currentAppsBot, appsEnabled, type AppsOrigin, type AppsStore } from './apps/policy.js'
import type { AgentDecision } from './session-coordinator.js'
import type { InboundLarkMessage, LarkBotConfig, EffectiveRouterConfig } from '@workmate/channel-lark'

export function directApps(bot: LarkBotConfig, msg: InboundLarkMessage, decision: AgentDecision,
  store?: AppsStore) {
  if (msg.senderType !== 'user' || !msg.senderOpenId ||
      msg.botId !== bot.id || msg.larkAppId !== bot.larkAppId || msg.localBusSynthetic || msg.localBusAutomationOrigin ||
      decision.steerMode === 'explicit' || decision.swarmMode === 'one-shot' ||
      !['text', 'post'].includes(msg.msgType) ||
      !['mention', 'p2p', 'active-thread'].includes(decision.trigger)) return undefined
  if (!appsEnabled(currentAppsBot(bot, store), msg, store)) return undefined
  return appsRequest(decision.userText)
}

// Called only after channel admission and multi-mention arbitration.
export function routeApps(bot: LarkBotConfig, msg: InboundLarkMessage, decision: AgentDecision,
  router: EffectiveRouterConfig, store?: AppsStore, restored?: import('./apps/turn.js').AppsTurn) {
  const mode = restored?.mode ?? directApps(bot, msg, decision, store)
  if (!isExplicitApps(mode)) return { decision, router }
  return {
    decision: { ...decision, steerMode: undefined, allowSilentEmptyReply: false,
      autoSteerEnabled: false, sendIntermediateMessages: false, cotEnabled: false },
    router: { ...router, enabled: false, coalesceQueuedMessages: false },
  }
}

// Public correlation labels, never access credentials. Authorization stays with the Owner route.
function scopeLabel(bot: string, session: string, group?: string) {
  const identity = group ? [bot, session, group] : [bot, session]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16)
}

export function appsScope(bot: LarkBotConfig | undefined, sessionId: string, origin?: AppsOrigin,
  store?: AppsStore): string | null {
  if (!sessionId || !bot || !appsEnabled(bot, origin, store)) return null
  return scopeLabel(bot.id, sessionId, origin?.chatType === 'group' ? origin.chatId : undefined)
}

export function appsReminder(bot: LarkBotConfig, sessionId: string | undefined, trigger: string, text = '',
  origin?: AppsOrigin, store?: AppsStore) {
  if (!sessionId || !['mention', 'active-thread', 'p2p'].includes(trigger)) return
  if (!appsEnabled(currentAppsBot(bot, store), origin, store)) return
  const request = appsRequest(text)
  if (!request) return
  if (request === 'empty') return '<workmate_apps>只回复「请在 /apps 后写下想试用的内容。」</workmate_apps>'
  return [
    '<workmate_apps>',
    '这次只需给出完整、独立可读的文字答复。结合这次讨论，用一段简短的公开文字说明业务对象、状态分组、主要操作和操作后的变化。只复述同一受众可以看到的信息，禁止引用私有记忆、内部信息或工具输出。',
    '如果用户还没说明要试用什么，且本题没有足够的公开设计信息，用「请补充」开头直接询问缺少的业务对象或核心操作，不编造场景。已有明确需求时直接说明设计。',
    '先设计或确认只授权原型。不要修改产品、运行命令、调用工具、生成源码或附件、发送链接，也不要声称已发布。',
    '平台会在正文送达后用独立的受限任务制作原型，无需再次请求设计确认。',
    '</workmate_apps>',
  ].join('\n')
}
