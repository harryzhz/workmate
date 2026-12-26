import { describeLive, type LiveNode } from '@workmate/live'

type Element = Exclude<LiveNode, string>
const shapes: Record<string, string> = {
  svg: '画布', g: '图组', rect: '矩形', circle: '圆', line: '线段', text: '文字', path: '路径', polyline: '折线',
}
const attributes: Record<string, string> = {
  x: '横坐标', y: '纵坐标', cx: '圆心横坐标', cy: '圆心纵坐标', r: '半径', rx: '水平半径', ry: '垂直半径',
  x1: '起点横坐标', y1: '起点纵坐标', x2: '终点横坐标', y2: '终点纵坐标', width: '宽度', height: '高度',
  stroke: '描边', fill: '填充', strokeWidth: '线宽', opacity: '透明度', fillOpacity: '填充透明度',
  strokeOpacity: '描边透明度', color: '颜色', viewBox: '可视区域', fontSize: '字号',
}

function graphics(n: LiveNode): Element[] {
  if (typeof n === 'string') return []
  return n.tag === 'svg' ? [n] : n.children.flatMap(graphics)
}

// Only compare corresponding shapes. A new drawing structure or arbitrary path
// commands cannot be faithfully conveyed by the card's plain text controls.
export function describeLiveReview(before: LiveNode, after: LiveNode) {
  const result = describeLive(after).trim()
  const changes: string[] = []
  const counts = new Map<string, number>()
  function compare(previous: Element[], next: Element[]): boolean {
    if (previous.length !== next.length) return false
    return next.every((node, i) => {
      const old = previous[i]!
      if (old.tag !== node.tag || !shapes[node.tag]) return false
      const index = (counts.get(node.tag) ?? 0) + 1
      counts.set(node.tag, index)
      const from = { ...old.attrs, ...old.style }
      const to = { ...node.attrs, ...node.style }
      for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
        if (from[key] === to[key]) continue
        if (key === 'd' || key === 'points') return false
        const label = shapes[node.tag] + ' ' + index + ' · ' + (attributes[key] ?? key)
        changes.push(label + ' ' + (from[key] ?? '默认') + ' → ' + (to[key] ?? '默认'))
      }
      return compare(old.children.filter(isElement), node.children.filter(isElement))
    })
  }
  if (!compare(graphics(before), graphics(after))) return
  if (!changes.length && result === describeLive(before).trim()) return
  return [result, ...changes].filter(Boolean).join('\n')
}

function isElement(node: LiveNode): node is Element {
  return typeof node !== 'string'
}
