import { describe, expect, it } from 'vitest'
import {
  normalizeAcpPermissionRequest,
  pickAllowAlwaysOptionId,
  pickAllowOnceOptionId,
  pickDefaultAllowOptionId,
  type AcpPermissionOption,
} from '../src/index.js'

describe('ACP permission option selectors', () => {
  const fullOptions: readonly AcpPermissionOption[] = [
    { optionId: 'opt_reject_once', name: 'Reject', kind: 'reject_once' },
    { optionId: 'opt_allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'opt_allow_always', name: 'Allow always', kind: 'allow_always' },
  ]

  it('leaves an absent wire kind unknown even when the id looks like a grant', () => {
    const request = normalizeAcpPermissionRequest({ options: [{ optionId: 'allow_once' }] })
    expect(request.options).toHaveLength(1)
    expect(request.options[0]?.kind).toBeUndefined()
  })

  it('distinguishes allow_once vs allow_always option IDs', () => {
    expect(pickAllowOnceOptionId(fullOptions)).toBe('opt_allow_once')
    expect(pickAllowAlwaysOptionId(fullOptions)).toBe('opt_allow_always')
    expect(pickDefaultAllowOptionId(fullOptions)).toBe('opt_allow_always')
  })

  it('falls back cleanly when only one allow kind is offered', () => {
    const onceOnly: readonly AcpPermissionOption[] = [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ]
    expect(pickAllowAlwaysOptionId(onceOnly)).toBe('allow_once')
    expect(pickAllowOnceOptionId(onceOnly)).toBe('allow_once')

    const alwaysOnly: readonly AcpPermissionOption[] = [
      { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
    ]
    expect(pickAllowOnceOptionId(alwaysOnly)).toBe('allow_always')
    expect(pickAllowAlwaysOptionId(alwaysOnly)).toBe('allow_always')
  })
})
