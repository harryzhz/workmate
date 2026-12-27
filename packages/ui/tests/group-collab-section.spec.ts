import { describe, expect, it } from 'vitest'
import {
  hasSelectedLocalCollabPeer,
  isCollabCandidateSelected,
  matchesCollabPeerCandidate,
  normalizeGroupCollabConfig,
  reconcileGroupCollabWithCandidates,
  toggleCollabPeerCandidate,
  updateCollabPeerRoleSummary,
} from '../src/components/GroupCollabSection.js'

describe('GroupCollabSection helpers', () => {
  it('normalizes Plan B1 defaults and clamps maxHops / multiMentionWaitSec to schema bounds', () => {
    expect(normalizeGroupCollabConfig(undefined)).toEqual({
      enabled: true,
      autoLocalPeers: true,
      excludedLocalBotIds: [],
      maxHops: 4,
      multiMentionWaitSec: 8,
      peers: [],
    })

    expect(
      normalizeGroupCollabConfig({
        enabled: true,
        autoLocalPeers: false,
        excludedLocalBotIds: [' bot-b ', 'bot-b', ''],
        coordinatorOpenId: '  ou_alpha  ',
        maxHops: 99,
        multiMentionWaitSec: 1,
        peers: [],
      }),
    ).toEqual({
      enabled: true,
      autoLocalPeers: false,
      excludedLocalBotIds: ['bot-b'],
      coordinatorOpenId: 'ou_alpha',
      maxHops: 99,
      multiMentionWaitSec: 3,
      peers: [],
    })
    const config = normalizeGroupCollabConfig(undefined)
    expect(normalizeGroupCollabConfig({ ...config, maxHops: 250 }).maxHops).toBe(200)
    expect(normalizeGroupCollabConfig({ ...config, maxHops: NaN }).maxHops).toBe(4)
  })

  it('auto-selects eligible local candidates by default while leaving cross-host and ineligible candidates unchecked', () => {
    const localCand = {
      openId: 'ou_beta',
      name: 'Beta',
      larkAppId: 'cli_beta',
      isLocal: true,
      localBotId: 'bot-beta',
      defaultRoleSummary: '后端开发',
      connected: true,
    }
    const ineligibleLocalCand = {
      ...localCand,
      openId: 'ou_disabled',
      localBotId: 'bot-disabled',
      autoEligible: false,
    }
    const crossHostCand = {
      openId: 'ou_remote',
      name: 'RemoteQA',
      isLocal: false,
    }

    const defaultCfg = normalizeGroupCollabConfig(undefined)
    expect(isCollabCandidateSelected(defaultCfg, localCand)).toBe(true)
    expect(isCollabCandidateSelected(defaultCfg, ineligibleLocalCand)).toBe(false)
    expect(isCollabCandidateSelected(defaultCfg, crossHostCand)).toBe(false)

    // Manual-only mode (`autoLocalPeers: false`) requires explicit entry in `peers`
    const manualOnlyCfg = normalizeGroupCollabConfig({
      enabled: true,
      autoLocalPeers: false,
      maxHops: 4,
      multiMentionWaitSec: 8,
      peers: [],
    })
    expect(isCollabCandidateSelected(manualOnlyCfg, localCand)).toBe(false)
  })

  it('toggles local candidates via excludedLocalBotIds + peers, clears coordinator, and materializes role edits', () => {
    const candidate = {
      openId: 'ou_beta',
      name: 'Beta',
      larkAppId: 'cli_beta',
      isLocal: true,
      localBotId: 'bot-beta',
      defaultRoleSummary: '后端开发',
      connected: true,
    }

    // Unchecking an auto-selected local candidate records `excludedLocalBotIds` and clears coordinator
    const defaultWithCoord = {
      ...normalizeGroupCollabConfig(undefined),
      coordinatorOpenId: 'ou_beta',
    }
    const excluded = toggleCollabPeerCandidate(defaultWithCoord, candidate, false)
    expect(excluded.peers).toHaveLength(0)
    expect(excluded.excludedLocalBotIds).toEqual(['bot-beta'])
    expect(excluded.coordinatorOpenId).toBeUndefined()
    expect(isCollabCandidateSelected(excluded, candidate)).toBe(false)

    // Re-checking removes from `excludedLocalBotIds` and appends to `peers`
    const readded = toggleCollabPeerCandidate(excluded, candidate, true)
    expect(readded.excludedLocalBotIds).toEqual([])
    expect(readded.peers).toHaveLength(1)
    expect(readded.peers[0]).toMatchObject({
      openId: 'ou_beta',
      name: 'Beta',
      larkAppId: 'cli_beta',
      localBotId: 'bot-beta',
      roleSummary: '后端开发',
      allowHandoff: true,
      allowAsk: true,
    })
    expect(isCollabCandidateSelected(readded, candidate)).toBe(true)

    // Editing roleSummary on an auto-included local peer materializes it into `peers`
    const materialized = updateCollabPeerRoleSummary(
      normalizeGroupCollabConfig(undefined),
      candidate,
      '支付核心研发',
    )
    expect(materialized.peers).toEqual([
      expect.objectContaining({
        openId: 'ou_beta',
        localBotId: 'bot-beta',
        roleSummary: '支付核心研发',
      }),
    ])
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

  it('detects selected local peers in both auto-local and explicit modes via hasSelectedLocalCollabPeer and normalizes placeholder coordinatorOpenId when peers is empty', () => {
    const localCand = {
      openId: 'ou_beta_in_alpha',
      name: 'Beta',
      larkAppId: 'cli_beta',
      isLocal: true,
      localBotId: 'bot-beta',
      connected: true,
    }
    const ineligibleLocalCand = {
      ...localCand,
      openId: 'ou_off_in_alpha',
      localBotId: 'bot-off',
      autoEligible: false,
    }
    const crossHostCand = {
      openId: 'ou_remote_qa',
      name: 'RemoteQA',
      isLocal: false,
    }

    const defaultCfg = normalizeGroupCollabConfig(undefined)
    // Auto-local mode with empty explicit peers still recognizes eligible local candidate
    expect(hasSelectedLocalCollabPeer(defaultCfg, [localCand])).toBe(true)
    expect(hasSelectedLocalCollabPeer(defaultCfg, [ineligibleLocalCand, crossHostCand])).toBe(false)

    // Unchecking the auto-selected local candidate turns off sync eligibility
    const excluded = toggleCollabPeerCandidate(defaultCfg, localCand, false)
    expect(hasSelectedLocalCollabPeer(excluded, [localCand])).toBe(false)

    // Manual-only mode (`autoLocalPeers: false`) only returns true when an explicit local peer exists
    const manualEmpty = normalizeGroupCollabConfig({
      enabled: true,
      autoLocalPeers: false,
      maxHops: 4,
      multiMentionWaitSec: 8,
      peers: [],
    })
    expect(hasSelectedLocalCollabPeer(manualEmpty, [localCand])).toBe(false)
    const manualWithLocal = toggleCollabPeerCandidate(manualEmpty, localCand, true)
    expect(hasSelectedLocalCollabPeer(manualWithLocal, [localCand])).toBe(true)

    // Placeholder `local:<botId>` coordinatorOpenId normalizes even when `peers` is empty
    const healedPeerCoord = reconcileGroupCollabWithCandidates(
      {
        ...defaultCfg,
        coordinatorOpenId: 'local:bot-beta',
        peers: [],
      },
      [localCand],
    )
    expect(healedPeerCoord.coordinatorOpenId).toBe('ou_beta_in_alpha')
    expect(healedPeerCoord.peers).toEqual([])

    const healedSelfCoord = reconcileGroupCollabWithCandidates(
      {
        ...defaultCfg,
        coordinatorOpenId: 'local:bot-alpha',
        peers: [],
      },
      [localCand],
      { id: 'bot-alpha', openId: 'ou_alpha_self' },
    )
    expect(healedSelfCoord.coordinatorOpenId).toBe('ou_alpha_self')
  })
})
