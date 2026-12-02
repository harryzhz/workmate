import { describe, expect, it } from 'vitest'
import {
  matchesCollabPeerCandidate,
  normalizeGroupCollabConfig,
  reconcileGroupCollabWithCandidates,
  toggleCollabPeerCandidate,
} from '../src/components/GroupCollabSection.js'

describe('GroupCollabSection helpers', () => {
  it('normalizes defaults and clamps maxHops / multiMentionWaitSec to schema bounds', () => {
    expect(normalizeGroupCollabConfig(undefined)).toEqual({
      enabled: false,
      maxHops: 4,
      multiMentionWaitSec: 8,
      peers: [],
    })

    expect(
      normalizeGroupCollabConfig({
        enabled: true,
        coordinatorOpenId: '  ou_alpha  ',
        maxHops: 99,
        multiMentionWaitSec: 1,
        peers: [],
      }),
    ).toEqual({
      enabled: true,
      coordinatorOpenId: 'ou_alpha',
      maxHops: 10,
      multiMentionWaitSec: 3,
      peers: [],
    })
  })

  it('toggles candidates on/off and clears coordinatorOpenId if coordinator is unchecked', () => {
    const candidate = {
      openId: 'ou_beta',
      name: 'Beta',
      larkAppId: 'cli_beta',
      isLocal: true,
      localBotId: 'bot-beta',
      defaultRoleSummary: '后端开发',
      connected: true,
    }

    const added = toggleCollabPeerCandidate(
      normalizeGroupCollabConfig({ enabled: true, maxHops: 4, multiMentionWaitSec: 8, peers: [] }),
      candidate,
      true,
    )
    expect(added.peers).toHaveLength(1)
    expect(added.peers[0]).toMatchObject({
      openId: 'ou_beta',
      name: 'Beta',
      larkAppId: 'cli_beta',
      localBotId: 'bot-beta',
      roleSummary: '后端开发',
      allowHandoff: true,
      allowAsk: true,
    })

    const removed = toggleCollabPeerCandidate(
      { ...added, coordinatorOpenId: 'ou_beta' },
      candidate,
      false,
    )
    expect(removed.peers).toHaveLength(0)
    expect(removed.coordinatorOpenId).toBeUndefined()
  })

  it('matches and heals stale cross-app peer openIds and remaps coordinatorOpenId against canonical candidates', () => {
    const candidate = {
      openId: 'ou_beta_in_alpha',
      name: 'Beta',
      larkAppId: 'cli_beta',
      isLocal: true,
      localBotId: 'bot-beta',
      defaultRoleSummary: '架构规划',
      connected: true,
    }
    const stalePeer = {
      openId: 'ou_beta_self',
      name: 'Beta',
      larkAppId: 'cli_beta',
      localBotId: 'bot-beta',
      roleSummary: '负责需求拆解',
      allowHandoff: true,
      allowAsk: true,
    }

    expect(matchesCollabPeerCandidate(stalePeer, candidate)).toBe(true)

    const reconciled = reconcileGroupCollabWithCandidates(
      {
        enabled: true,
        coordinatorOpenId: 'ou_beta_self',
        maxHops: 8,
        multiMentionWaitSec: 8,
        peers: [stalePeer, { ...stalePeer, openId: 'ou_beta_in_alpha' }],
      },
      [candidate],
    )
    expect(reconciled.coordinatorOpenId).toBe('ou_beta_in_alpha')
    expect(reconciled.peers).toHaveLength(1)
    expect(reconciled.peers[0]).toMatchObject({
      openId: 'ou_beta_in_alpha',
      larkAppId: 'cli_beta',
      localBotId: 'bot-beta',
      roleSummary: '负责需求拆解',
    })

    const unchecked = toggleCollabPeerCandidate(
      {
        enabled: true,
        coordinatorOpenId: 'ou_beta_self',
        maxHops: 8,
        multiMentionWaitSec: 8,
        peers: [stalePeer],
      },
      candidate,
      false,
    )
    expect(unchecked.peers).toHaveLength(0)
    expect(unchecked.coordinatorOpenId).toBeUndefined()
  })
})
