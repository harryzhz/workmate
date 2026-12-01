import { describe, expect, it } from 'vitest'
import {
  normalizeGroupCollabConfig,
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
})
