import { createHash } from 'node:crypto'
import { HISTORY_FENCE, LIVE_FENCE, PROGRAM_FENCE, liveRequest } from '@workmate/live'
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
  const scope = liveScope(currentLiveBot(bot, store), sessionId, origin, store)
  if (!scope) return undefined
  const request = liveRequest(text)
  if (request === 'empty') return '<workmate_live>只回复「想用交互页探索什么？请在 /page 后写下问题。」不输出程序。</workmate_live>'
  return [
    '<workmate_live>',
    request === 'explicit' ? '本轮用户明确请求 WorkMate 交互页，必须生成下述 JSX 程序。若缺必需信息先问清。' :
      '普通问题只用自然语言回答。仅在操作能帮助理解时自主生成交互程序并遵守以下设计指引。引用、缩进示例、讨论 WorkMate 交互页或 /page 命令不触发。',
    '先像普通回答一样完整解答问题，按需写清结论、依据、假设、解释和建议。即使不打开交互也能读懂并使用答案，不刻意缩短或凑字数。保留必要的段落、列表、重点、代码和公开参考资料。交互只作补充，最后用一个独立围栏写本回答专属的界面、计算和动作。不得调用工具发送，不写凭据、身份或私有上下文，程序内禁止链接和外部操作。仅使用用户提供或可核实的事实。',
    '```' + PROGRAM_FENCE,
    'function view(s) { /* 在这里初始化状态并返回本题的交互 JSX */ }',
    '```',
    '仅在最终回答输出程序，平台会自动附上「打开交互页」入口。操作只影响当前页面，无需提交，不自行生成卡片或交互入口。',
    '按问题设计界面。纯同步 JS + JSX。s 为本回答可变 JSON 状态，初始化用 ??=，事件只修改 s，每次自动重绘。支持数组、条件、map、自定义函数。标签 section/div/p/h3/strong/span/ul/li/table/tr/th/td、row（横排）、bar（value 为 0–100）、svg（viewBox，搭配 g/path/line/rect/circle/polyline/text；fill、stroke 仅十六进制颜色、none、currentColor，支持 opacity、textAnchor、strokeDasharray，变化同时用文字标明）。可用 style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}。交互必须有唯一稳定英文 id，button onClick={()=>...}，input type="number" 或 "range" 需 label/value/min/max/step 和 onChange={v=>s.n=v}（直接传数字）。用按钮实现选择。不得使用浏览器 API、异步、导入、随机数或时间。不要把源码写在围栏外。',
    LIVE_DESIGN,
    '旧版积压推演仅在用户要求原采样回放或交接单时使用，显式交互优先新程序，不混用围栏。若已知起点、积压、单组处理速率、流入和目标，在同一条最终回答中先用简短文字给出结论、依据及假设，再输出下面的 Markdown 围栏。数据不全时只用文字说明缺项，不要编造。推演不调用发送或提问工具，不声称已执行。',
    '仅使用本次问题和可核实的采样。数字均为整数，速率单位为条/秒。groups 为用户选择或按目标推算的最少组数，cap 未设为 null。净速率=min(组数×单组速率,写入上限)−流入。上限不足时说明差额，只加组数无效。',
    '```' + LIVE_FENCE,
    `{"v":1,"scope":"${scope}","at":"HH:mm","backlog":积压条数,"perGroup":单组速率,"inflow":流入,"minutes":目标分钟,"groups":组数,"cap":写入上限或null}`,
    '```',
    '仅在本轮用户明确给出同日历史采样时另附以下围栏，逐项照录时间、积压、流入、实际写入及事件，按时间递增、截至起点、最多48条。禁止插值、编造或把推演写入历史。event 可省略或为告警、降速、回升、采样。只输出指定字段的合法 JSON，禁止链接和私有信息。',
    '```' + HISTORY_FENCE,
    '[{"at":"HH:mm","backlog":积压条数,"inflow":流入,"written":实际写入,"event":"采样"}]',
    '```',
    '</workmate_live>',
  ].join('\n')
}
