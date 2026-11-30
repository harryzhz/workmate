import { describe, expect, it } from 'vitest'
import { cloneSubstituteMode } from '../src/presets.js'

describe('cloneSubstituteMode', () => {
  it('keeps legacy configs non-blocking when filter fields are omitted', () => {
    const cloned = cloneSubstituteMode({
      enabled: true,
      targets: [{ openId: 'ou_owner', name: 'Alex Chen' }],
      disclosure: 'subtle',
      activeThreadFollowup: true,
    })

    expect(cloned).toEqual({
      enabled: true,
      targets: [{ openId: 'ou_owner', name: 'Alex Chen' }],
      disclosure: 'subtle',
      activeThreadFollowup: true,
      chatFilterMode: 'all_except_excluded',
      chatIds: [],
      senderTypes: ['user', 'bot'],
      senderFilterMode: 'all_except_excluded',
      senderOpenIds: [],
      senderProfiles: [],
      includeKeywords: [],
      excludeKeywords: [],
    })
  })

  it('supports new-bot defaults and deep-clones all filter arrays', () => {
    const fresh = cloneSubstituteMode(undefined, ['user'])
    expect(fresh.senderTypes).toEqual(['user'])

    const original = cloneSubstituteMode({
      enabled: true,
      targets: [{ openId: 'ou_owner', name: 'Alex Chen' }],
      chatFilterMode: 'include_only',
      chatIds: ['oc_team'],
      senderTypes: ['user'],
      senderFilterMode: 'include_only',
      senderOpenIds: ['ou_sam'],
      senderProfiles: [{ openId: 'ou_sam', name: 'Sam' }],
      includeKeywords: ['P0'],
      excludeKeywords: ['演练'],
    })
    const copy = cloneSubstituteMode(original)
    copy.chatIds.push('oc_other')
    copy.senderOpenIds.push('ou_other')
    copy.includeKeywords.push('告警')
    copy.excludeKeywords.push('跳过')

    expect(original.chatIds).toEqual(['oc_team'])
    expect(original.senderOpenIds).toEqual(['ou_sam'])
    expect(original.includeKeywords).toEqual(['P0'])
    expect(original.excludeKeywords).toEqual(['演练'])
  })
})
