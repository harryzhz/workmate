import { describe, expect, it } from 'vitest'
import type { PeerCollabEventView, PeerCollabObservabilityPayload } from '../src/types.js'
import {
  computePeerAskTimeoutRate,
  filterPeerCollabEvents,
  formatPeerCollabHopAndDuration,
  formatPeerCollabRouteLabel,
  formatPeerCollabSubhead,
  isHighPeerAskTimeoutRate,
  resolvePeerCollabStatusMeta,
} from '../src/views/PeerCollabPanel.js'
import { resolveTableLabel, resolveTriggerLabel } from '../src/views/observability-model.js'

const SAMPLE_EVENTS: PeerCollabEventView[] = [
  {
    id: 'pc_1',
    kind: 'handoff',
    mode: 'local',
    chatId: 'oc_demo',
    chatName: '研发群',
    fromBotId: 'bot-a',
    fromBotName: 'Alpha',
    toBotId: 'bot-b',
    toBotName: 'Beta',
    hopCount: 1,
    maxHops: 4,
    status: 'ok',
    summary: '完成方案拆解',
    createdAtMs: 1_700_000_000_000,
  },
  {
    id: 'pc_2',
    kind: 'ask',
    mode: 'local',
    chatId: 'oc_demo',
    fromBotId: 'bot-a',
    fromBotName: 'Alpha',
    toBotId: 'bot-b',
    toBotName: 'Beta',
    status: 'ok',
    summary: '核查幂等键',
    durationMs: 1_850,
    createdAtMs: 1_700_000_001_000,
  },
  {
    id: 'pc_3',
    kind: 'backoff',
    mode: 'feishu',
    chatId: 'oc_demo',
    fromBotId: 'bot-a',
    fromBotName: 'Alpha',
    toOpenId: 'ou_remote',
    toBotName: 'RemoteLead',
    status: 'silenced',
    summary: '跨机主控已认领',
    createdAtMs: 1_700_000_002_000,
  },
  {
    id: 'pc_4',
    kind: 'blocked',
    mode: 'feishu',
    chatId: 'oc_demo',
    fromBotId: 'bot-a',
    fromBotName: 'Alpha',
    status: 'cancelled',
    summary: '达到最大轮次',
    createdAtMs: 1_700_000_003_000,
  },
]

describe('PeerCollabPanel helpers & observability labels', () => {
  it('filters events cleanly by category tab', () => {
    expect(filterPeerCollabEvents(SAMPLE_EVENTS, 'all')).toHaveLength(4)
    expect(filterPeerCollabEvents(SAMPLE_EVENTS, 'handoff').map((e) => e.id)).toEqual(['pc_1'])
    expect(filterPeerCollabEvents(SAMPLE_EVENTS, 'ask').map((e) => e.id)).toEqual(['pc_2'])
    expect(filterPeerCollabEvents(SAMPLE_EVENTS, 'guard').map((e) => e.id)).toEqual([
      'pc_3',
      'pc_4',
    ])
  })

  it('formats concise subhead and route labels', () => {
    const emptyPayload: PeerCollabObservabilityPayload = {
      window: '24h',
      sinceMs: 0,
      generatedAtMs: 1_700_000_000_000,
      enabledGroupCount: 2,
      totals: {
        total: 0,
        handoff: 0,
        ask: 0,
        backoff: 0,
        cancel: 0,
        blocked: 0,
        local: 0,
        feishu: 0,
        ok: 0,
        silenced: 0,
        timeout: 0,
        error: 0,
        cancelled: 0,
        avgAskDurationMs: null,
      },
      recent: [],
    }
    expect(formatPeerCollabSubhead(emptyPayload)).toBe('已启用 2 群')

    const activePayload: PeerCollabObservabilityPayload = {
      ...emptyPayload,
      totals: {
        ...emptyPayload.totals,
        total: 4,
        handoff: 1,
        ask: 1,
        backoff: 1,
        blocked: 1,
        local: 2,
        feishu: 2,
        ok: 2,
        silenced: 1,
        timeout: 1,
        cancelled: 1,
        error: 1,
        avgAskDurationMs: 1_850,
      },
      recent: SAMPLE_EVENTS,
    }
    expect(formatPeerCollabSubhead(activePayload)).toBe(
      '4 次 · 同机 50% · 问询均耗 1.85s · 异常 1',
    )

    const highTimeoutPayload: PeerCollabObservabilityPayload = {
      ...activePayload,
      totals: {
        ...activePayload.totals,
        total: 10,
        ask: 7,
        handoff: 3,
        timeout: 6,
        error: 0,
      },
    }
    expect(computePeerAskTimeoutRate(highTimeoutPayload.totals)).toBeCloseTo(6 / 7)
    expect(isHighPeerAskTimeoutRate(highTimeoutPayload.totals)).toBe(true)
    expect(isHighPeerAskTimeoutRate(activePayload.totals)).toBe(false)
    expect(formatPeerCollabSubhead(highTimeoutPayload)).toBe(
      '10 次 · 同机 20% · 问询均耗 1.85s',
    )

    expect(formatPeerCollabRouteLabel(SAMPLE_EVENTS[0]!)).toBe('Alpha → Beta')
    expect(formatPeerCollabRouteLabel(SAMPLE_EVENTS[2]!)).toBe('Alpha → RemoteLead')
    expect(formatPeerCollabRouteLabel(SAMPLE_EVENTS[3]!)).toBe('Alpha')
    expect(
      formatPeerCollabRouteLabel({
        fromBotId: 'bot-a',
        fromBotName: 'Alpha',
        toOpenId: 'ou_unknown_remote_001',
      }),
    ).toBe('Alpha → 外部伙伴')
    expect(
      formatPeerCollabRouteLabel({
        fromBotId: '',
        fromOpenId: 'ou_ext_peer_001',
        toBotId: 'bot-b',
        toBotName: 'Beta',
      }),
    ).toBe('外部伙伴 → Beta')
    expect(
      formatPeerCollabRouteLabel({
        fromBotId: '',
        fromOpenId: 'ou_ext_peer_002',
        fromBotName: 'RemoteLead',
        toBotId: 'bot-b',
        toBotName: 'Beta',
      }),
    ).toBe('RemoteLead → Beta')
  })

  it('formats hop count and duration together without hiding hop count when durationMs is present', () => {
    expect(
      formatPeerCollabHopAndDuration({ hopCount: 2, maxHops: 4, durationMs: 1_850 }),
    ).toBe('2/4 · 1.85s')
    expect(formatPeerCollabHopAndDuration({ hopCount: 1, maxHops: 2, durationMs: 0 })).toBe('1/2')
    expect(formatPeerCollabHopAndDuration({ hopCount: 3, maxHops: 6 })).toBe('3/6')
    expect(formatPeerCollabHopAndDuration({ durationMs: 420 })).toBe('420ms')
    expect(formatPeerCollabHopAndDuration({ durationMs: 0 })).toBe('—')
    expect(formatPeerCollabHopAndDuration({})).toBe('—')
    expect(formatPeerCollabHopAndDuration({ hopCount: 1, maxHops: 0 })).toBe('—')
  })

  it('resolves timeout and unknown statuses safely without throwing', () => {
    expect(resolvePeerCollabStatusMeta('timeout')).toEqual({ label: '超时', tone: 'warning' })
    expect(resolvePeerCollabStatusMeta('ok')).toEqual({ label: '完成', tone: 'success' })
    expect(resolvePeerCollabStatusMeta('future_status')).toEqual({
      label: 'future_status',
      tone: 'neutral',
    })
  })

  it('registers peer-collab and peer-ask trigger and table labels in observability-model', () => {
    expect(resolveTriggerLabel('peer-collab')).toBe('多智能体协作')
    expect(resolveTriggerLabel('peer-ask')).toBe('协作静默快问')
    expect(resolveTriggerLabel('active-thread')).toBe('话题续聊')
    expect(resolveTableLabel('peer_collab_events')).toBe('多智能体协作事件')
  })
})
