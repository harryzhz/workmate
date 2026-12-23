import { createHash } from 'node:crypto'
import { HISTORY_FENCE, LIVE_FENCE } from '@workmate/live'
import type { LarkBotConfig } from '@workmate/channel-lark'

// Public correlation label, never an access credential. Authorization stays with the Owner route.
export function liveScope(bot: LarkBotConfig | undefined, sessionId: string): string | null {
  if (!sessionId || !bot?.enabled || bot.experimental?.live !== true) return null
  return createHash('sha256').update(JSON.stringify([bot.id, sessionId])).digest('hex').slice(0, 16)
}

export function liveReminder(bot: LarkBotConfig, sessionId: string | undefined, trigger: string) {
  if (!sessionId || !['mention', 'active-thread', 'p2p', 'peer-collab'].includes(trigger)) return undefined
  const scope = liveScope(bot, sessionId)
  if (!scope) return undefined
  return [
    '<workmate_live>',
    '仅对本轮积压清空推演生效，其他任务按原有规则回答。若已知起点、积压、单组处理速率、流入和目标，在同一条最终回答中先用简短文字给出结论、依据及假设，再输出下面的 Markdown 围栏。数据不全时只用文字说明缺项，不要编造。推演不调用发送或提问工具，不声称已执行。',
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
