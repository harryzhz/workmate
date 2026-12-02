import { describe, expect, it } from 'vitest'
import type { CollabPeerEntry, LarkBotConfig, LarkBotStatus } from '@workmate/channel-lark'
import {
  PeerCollabError,
  findLocalBotByPeer,
  findReciprocalPeerEntry,
  normalizePeerArtifacts,
  resolveTargetCollabPeer,
  withTimeout,
} from '../src/peer/helpers.js'

describe('peer/helpers', () => {
  it('resolves work before timeout and returns undefined on timeout', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50)).resolves.toBe('ok')
    await expect(
      withTimeout(new Promise((resolve) => setTimeout(() => resolve('late'), 80)), 10),
    ).resolves.toBeUndefined()
  })

  it('normalizes valid artifacts, trims whitespace, caps count, and rejects invalid entries', () => {
    const normalized = normalizePeerArtifacts(
      [
        { kind: 'pr', value: ' #34 ', label: ' PR 34 ' },
        { kind: 'doc', value: 'https://example.com/doc' },
      ],
      1,
    )
    expect(normalized).toEqual([{ kind: 'pr', value: '#34', label: 'PR 34' }])

    expect(() => normalizePeerArtifacts([{ kind: 'invalid_kind', value: 'x' }])).toThrow(
      PeerCollabError,
    )
  })

  it('finds local bots by botId, openId, or larkAppId in priority order', () => {
    const bots = [
      { id: 'bot-a', name: 'Alpha', larkAppId: 'cli_alpha' },
      { id: 'bot-b', name: 'Beta', larkAppId: 'cli_beta' },
    ] as unknown as LarkBotConfig[]
    const statuses = [
      { botId: 'bot-a', botOpenId: 'ou_alpha', connected: true },
      { botId: 'bot-b', botOpenId: 'ou_beta', connected: false },
    ] as unknown as LarkBotStatus[]

    expect(findLocalBotByPeer({ botId: 'bot-b' }, statuses, bots)?.bot.id).toBe('bot-b')
    expect(findLocalBotByPeer({ localBotId: 'bot-a' }, statuses, bots)?.bot.id).toBe('bot-a')
    expect(findLocalBotByPeer({ openId: 'ou_alpha' }, statuses, bots)?.bot.id).toBe('bot-a')
    expect(findLocalBotByPeer({ larkAppId: 'cli_beta' }, statuses, bots)?.bot.id).toBe('bot-b')
    expect(findLocalBotByPeer({ openId: 'ou_missing' }, statuses, bots)).toBeUndefined()
  })

  it('matches target peers by openId, localBotId, larkAppId, exact name, or case-insensitive name', () => {
    const peers = [
      { openId: 'ou_1', localBotId: 'bot-1', larkAppId: 'cli_1', name: 'Reviewer' },
      { openId: 'ou_2', name: 'QAHelper' },
    ]
    expect(resolveTargetCollabPeer(peers, 'ou_1')?.name).toBe('Reviewer')
    expect(resolveTargetCollabPeer(peers, 'bot-1')?.name).toBe('Reviewer')
    expect(resolveTargetCollabPeer(peers, 'cli_1')?.name).toBe('Reviewer')
    expect(resolveTargetCollabPeer(peers, 'qahelper')?.openId).toBe('ou_2')
    expect(resolveTargetCollabPeer(peers, '   ')).toBeUndefined()
  })

  it('finds reciprocal peer entries by openId, larkAppId, or localBotId', () => {
    const entries: CollabPeerEntry[] = [
      {
        openId: 'ou_alpha',
        larkAppId: 'cli_alpha',
        localBotId: 'bot-a',
        name: 'Alpha',
        roleSummary: '',
        allowHandoff: true,
        allowAsk: true,
      },
    ]
    expect(findReciprocalPeerEntry(entries, { botId: 'other', openId: 'ou_alpha' })?.name).toBe(
      'Alpha',
    )
    expect(findReciprocalPeerEntry(entries, { botId: 'other', larkAppId: 'cli_alpha' })?.name).toBe(
      'Alpha',
    )
    expect(findReciprocalPeerEntry(entries, { botId: 'bot-a' })?.name).toBe('Alpha')
    expect(findReciprocalPeerEntry(entries, { botId: 'unknown' })).toBeUndefined()
  })
})
