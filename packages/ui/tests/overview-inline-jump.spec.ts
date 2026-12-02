import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureLarkUiStyles } from '../src/styles.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('overview inline jump button styles', () => {
  it('defines borderless token-based styling, hover, and focus-visible rules for .fb-inline-jump', () => {
    const appended: Array<{ id?: string; textContent?: string }> = []
    vi.stubGlobal('document', {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      head: {
        appendChild: (node: { id?: string; textContent?: string }) => {
          appended.push(node)
          return node
        },
      },
    })

    ensureLarkUiStyles()
    expect(appended).toHaveLength(1)
    const css = appended[0].textContent ?? ''

    const ruleMatch = css.match(/\.fb-inline-jump\s*\{([^}]+)\}/)
    expect(ruleMatch).not.toBeNull()
    const ruleBody = ruleMatch![1]
    expect(ruleBody).toContain('border: none')
    expect(ruleBody).toContain('background: transparent')
    expect(ruleBody).toContain('color: var(--dsw-alias-label-secondary)')
    expect(ruleBody).toContain('border-radius: var(--dsw-radius-sm)')
    expect(ruleBody).toContain('text-decoration: none')
    expect(css).toContain('.fb-inline-jump:hover')
    expect(css).toContain('.fb-inline-jump:focus-visible')
  })
})
