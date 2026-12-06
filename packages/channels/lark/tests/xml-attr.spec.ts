import { describe, expect, it } from 'vitest'
import { escapeXmlAttr, unescapeXmlAttr } from '../src/xml-attr.js'

describe('xml-attr', () => {
  it('escapes and unescapes all five XML attribute characters losslessly', () => {
    const raw = `A & B "quoted" 'single' <tag attr="x">end`
    const escaped = escapeXmlAttr(raw)
    expect(escaped).toBe(
      'A &amp; B &quot;quoted&quot; &apos;single&apos; &lt;tag attr=&quot;x&quot;&gt;end',
    )
    expect(unescapeXmlAttr(escaped)).toBe(raw)
  })

  it('does not double-unescape pre-escaped entity literals', () => {
    const raw = '&quot;literal&apos;&lt;&gt;&amp;'
    const escaped = escapeXmlAttr(raw)
    expect(escaped).toBe('&amp;quot;literal&amp;apos;&amp;lt;&amp;gt;&amp;amp;')
    expect(unescapeXmlAttr(escaped)).toBe(raw)
  })

  it('passes plain strings and empty strings through unchanged', () => {
    expect(escapeXmlAttr('')).toBe('')
    expect(unescapeXmlAttr('')).toBe('')
    expect(escapeXmlAttr('Sample Workspace 123')).toBe('Sample Workspace 123')
    expect(unescapeXmlAttr('Sample Workspace 123')).toBe('Sample Workspace 123')
  })
})
