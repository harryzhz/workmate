import type { Control, LiveNode, LiveSnapshot } from '@workmate/live'
import { formatMarkdownForLarkCard } from './markdown.js'

const plain = (content: string) => ({ tag: 'plain_text', content })
const text = (content: string) => ({ tag: 'div', text: plain(content) })
type Element = Record<string, unknown>

function row(elements: Element[]): Element {
  return { tag: 'column_set', flex_mode: 'flow', columns: elements.map(item => ({
    tag: 'column', width: 'auto', elements: [item],
  })) }
}

export function liveCard(origin: string, id: string, snapshot: LiveSnapshot) {
  const url = new URL('/workmate-live', origin)
  url.hash = id
  const pc = new URL('https://applink.feishu.cn/client/web_url/open')
  pc.searchParams.set('mode', 'sidebar-semi')
  pc.searchParams.set('max_width', '900')
  pc.searchParams.set('url', url.href)
  const elements: Element[] = [{ tag: 'markdown', content: formatMarkdownForLarkCard('**初始说明** · ' + snapshot.summary) }]
  const card = { schema: '2.0', config: { update_multi: true, width_mode: 'fill' }, body: { elements } }
  const callback = (label: string, action: string, disabled = false, value?: number) => ({
    tag: 'button', text: plain(label), type: 'default', size: 'small', disabled,
    behaviors: [{ type: 'callback', value: {
      kind: 'live_answer', id, action, revision: snapshot.revision, value,
    } }],
  })
  function renderControl(c: Control) {
    if (c.kind === 'button') return callback(c.label, c.id, c.disabled)
    const less = Number((c.value - c.step).toPrecision(14))
    const more = Number((c.value + c.step).toPrecision(14))
    return row([text(c.label + '  ' + c.value),
      callback('−', c.id, c.disabled || less < c.min, less),
      callback('＋', c.id, c.disabled || more > c.max, more)])
  }
  function project(n: LiveNode): Element[] {
    if (typeof n === 'string') return n.trim() ? [text(n)] : []
    if (n.control) return [renderControl(n.control)]
    if (n.tag === 'svg' || n.tag === 'g') return n.children.flatMap(project)
    if (['circle', 'line', 'rect', 'path', 'polyline'].includes(n.tag)) return []
    if (n.tag === 'bar') {
      const units = Math.round(Number(n.attrs.value) / 10)
      return [text('▰'.repeat(units) + '▱'.repeat(10 - units) + '  ' + n.attrs.value + '%')]
    }
    if (!n.children.length) return []
    if (n.children.every(child => typeof child === 'string')) return [text(n.children.join(''))]
    const items = n.children.flatMap(project)
    if ((n.tag === 'row' || n.tag === 'tr') && items.length > 0 && items.length <= 5 &&
        items.every(item => item.tag !== 'column_set')) return [row(items)]
    return items
  }
  elements.push({ tag: 'hr' }, ...project(snapshot.tree))
  elements.push(row([{
    tag: 'button', type: 'primary', size: 'small', text: plain('展开交互'),
    behaviors: [{ type: 'open_url', default_url: url.href, pc_url: pc.href,
      ios_url: url.href, android_url: url.href }],
  }, callback('获取编辑码', '$pair')]))
  if (elements.length > 80 || Buffer.byteLength(JSON.stringify(card)) > 28000) {
    throw Error('Live card too large')
  }
  return card
}
