import { describe, expect, it } from 'vitest'
import type { ChatTopicView } from '../src/types.js'
import { computeTopicStatusCounts, filterTopicItems } from '../src/views/TopicsListPanel.js'

function makeTopic(overrides: Partial<ChatTopicView> = {}): ChatTopicView {
  return {
    chatId: 'oc_demo',
    chatName: '研发讨论群',
    topicAnchor: 'om_1',
    ownerBotId: 'bot_a',
    ownerBotName: 'Bot A',
    title: '优化任务看板同步',
    titleSource: 'heuristic',
    status: 'active',
    turnCount: 3,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
  }
}

describe('TopicsListPanel filtering & status counts', () => {
  it('filters topics by bot scope, status, and keyword query while computing status counts', () => {
    const items: ChatTopicView[] = [
      makeTopic({ topicAnchor: 'om_1', ownerBotId: 'bot_a', status: 'active', title: '发布监控告警' }),
      makeTopic({
        topicAnchor: 'om_2',
        ownerBotId: 'bot_a',
        status: 'waiting',
        title: '审批回滚方案',
        lastActorName: 'Alex',
      }),
      makeTopic({
        topicAnchor: 'om_3',
        ownerBotId: 'bot_b',
        lastActorBotId: 'bot_a',
        status: 'done',
        title: '完成灰度验证',
      }),
      makeTopic({ topicAnchor: 'om_4', ownerBotId: 'bot_b', status: 'active', title: '其他伙伴话题' }),
    ]

    const scopedA = filterTopicItems(items, { botId: 'bot_a' })
    expect(scopedA.map((t) => t.topicAnchor)).toEqual(['om_1', 'om_2', 'om_3'])
    expect(computeTopicStatusCounts(scopedA)).toEqual({
      all: 3,
      active: 1,
      waiting: 1,
      done: 1,
    })

    expect(
      filterTopicItems(scopedA, { status: 'waiting', query: 'Alex' }).map((t) => t.topicAnchor),
    ).toEqual(['om_2'])
    expect(filterTopicItems(scopedA, { query: '灰度' }).map((t) => t.topicAnchor)).toEqual([
      'om_3',
    ])
  })
})
