import { LiveReviewError, type Control, type LiveNode, type LiveReview, type LiveSnapshot } from '@workmate/live'
import { describeLiveReview } from './live-review.js'
import { formatMarkdownForLarkCard } from './markdown.js'

const plain = (content: string) => ({ tag: 'plain_text', content })
const text = (content: string) => ({ tag: 'div', text: plain(content) })
type Element = Record<string, unknown>
const maxBytes = 28000
const maxElements = 80
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// Keep the conclusion, controls, links and as much of the visible result as fits.
// The complete tree stays available behind the original expand button.
function fitCard(card: { body: { elements: Element[] } }, required: Set<Element>) {
  const elements = card.body.elements
  let size = bytes(card)
  if (size <= maxBytes && elements.length <= maxElements) return
  const notice = text('部分内容已折叠，点「展开交互」查看全部。')
  size += bytes(notice) + 1
  for (let i = elements.length - 2; i >= 2 && (size > maxBytes || elements.length >= maxElements); i--) {
    const item = elements[i]!
    if (required.has(item)) continue
    size -= bytes(item) + 1
    elements.splice(i, 1)
  }
  if (size > maxBytes || elements.length >= maxElements) throw Error('Live card too large')
  elements.splice(-1, 0, notice)
}

function row(elements: Element[]): Element {
  return { tag: 'column_set', flex_mode: 'flow', columns: elements.map(item => ({
    tag: 'column', width: 'auto', elements: [item],
  })) }
}

export function liveCard(origin: string, id: string, snapshot: LiveSnapshot, review?: LiveReview) {
  const url = new URL('/workmate-live', origin)
  url.hash = id
  const pc = new URL('https://applink.feishu.cn/client/web_url/open')
  pc.searchParams.set('mode', 'sidebar-semi')
  pc.searchParams.set('max_width', '900')
  pc.searchParams.set('url', url.href)
  const elements: Element[] = [{ tag: 'markdown', content: formatMarkdownForLarkCard('**初始说明** · ' + snapshot.summary) }]
  const card = { schema: '2.0', config: { update_multi: true, width_mode: 'fill' }, body: { elements } }
  const required = new Set<Element>()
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
    if (n.control) {
      const control = renderControl(n.control)
      required.add(control)
      return [control]
    }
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
        items.every(item => item.tag !== 'column_set')) {
      const group = row(items)
      if (items.some(item => required.has(item))) required.add(group)
      return [group]
    }
    return items
  }
  elements.push({ tag: 'hr' }, ...project(snapshot.tree))
  if (review) {
    const result = describeLiveReview(snapshot.tree, review.tree)
    if (!result) throw new LiveReviewError('无法完整展示试算变化，请直接在原卡操作。')
    elements.push({ tag: 'hr' },
      text('试算 ' + review.submission + ' · 尚未同步\n任何链接访问者都能提交试算，请核对操作和结果。'),
      text('操作 · ' + review.steps.join(' → ')), text('试算结果\n' + result),
      row([callback('确认同步', '$apply:' + review.ticket), callback('放弃试算', '$reject:' + review.ticket)]))
  }
  elements.push(row([{
    tag: 'button', type: 'primary', size: 'small', text: plain('展开交互'),
    behaviors: [{ type: 'open_url', default_url: url.href, pc_url: pc.href,
      ios_url: url.href, android_url: url.href }],
  }, callback('查看试算', '$review')]))
  if (review && (bytes(card) > maxBytes || elements.length > maxElements)) {
    throw new LiveReviewError('核对内容超出原卡容量，请直接在原卡操作。')
  }
  fitCard(card, required)
  return card
}
