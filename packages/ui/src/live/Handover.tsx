import { useState } from 'react'
import type { LivePlan, Sample } from '@workmate/live'
import { CountSegmentedSwitch } from '../components/fields.js'
import { forecast, handoverLines, privateDraft, type Handover } from './scenario.js'

async function copySnapshot(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  // Local HTTP deployments may lack the asynchronous Clipboard API.
  const original = document.activeElement
  const source = document.createElement('textarea')
  source.readOnly = true
  source.value = text
  source.className = 'wm-live-copy'
  document.body.appendChild(source)
  try {
    source.select()
    if (!document.execCommand('copy')) throw new Error('浏览器不支持复制')
  } finally {
    source.remove()
    if (original instanceof HTMLElement) original.focus({ preventScroll: true })
  }
}

function exportSnapshot(lines: string[], eta: string, el: HTMLElement) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法生成图片')
  const css = getComputedStyle(el)
  const font = '28px system-ui'
  ctx.font = font
  const rows: string[] = []
  for (const line of lines) {
    let row = ''
    for (const char of line) {
      if (char === '\n' || (!/[。，、！；）]/.test(char) && ctx.measureText(row + char).width > 944)) {
        rows.push(row)
        row = ''
      }
      if (char !== '\n') row += char
    }
    rows.push(row, '')
  }
  canvas.width = 1080
  canvas.height = 275 + rows.length * 44
  ctx.fillStyle = css.getPropertyValue('--dsw-alias-bg-base')
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = css.getPropertyValue('--dsw-alias-state-business-primary')
  ctx.font = 'bold 44px system-ui'
  ctx.fillText('WorkMate Live', 68, 86)
  ctx.font = 'bold 64px system-ui'
  ctx.fillText(eta, 68, 181, 944)
  ctx.font = font
  ctx.fillStyle = css.color
  rows.forEach((row, i) => ctx.fillText(row, 68, 255 + 44 * i, 970))
  const link = document.createElement('a')
  link.download = 'workmate-live.png'
  link.href = canvas.toDataURL('image/png')
  link.click()
}

export function HandoverEditor({ plan, point, draft, change }: {
  plan: LivePlan; point?: Sample; draft: Handover; change: (next: Handover) => void
}) {
  const [message, notify] = useState('')
  const lines = handoverLines(plan, point, draft)
  const f = forecast(plan)
  const update = (patch: Partial<Handover>) => { notify(''); change({ ...draft, ...patch }) }
  const save = async (el: HTMLElement, copy: boolean) => {
    if (privateDraft(draft)) return notify('请移除凭据、路径或联系方式后再导出')
    try {
      if (copy) await copySnapshot(lines.join('\n'))
      else exportSnapshot(lines, f.eta, el)
      notify(copy ? '已复制当前快照' : '已生成图片')
    } catch {
      notify(copy ? '复制失败，请选择预览文字复制' : '生成图片失败，请重试或复制文字')
    }
  }
  return <div className="wm-handover">
    <div className="wm-live-paper">
      <strong>{lines[0]}</strong>
      <div className="wm-live-row"><b>{f.eta}</b><small>{plan.groups} 组<br />目标 {plan.minutes} 分钟</small></div>
      {lines.slice(1).map(line => <p key={line}>{line}</p>)}
    </div>
    <CountSegmentedSwitch<Handover['audience']> label="交接口径" value={draft.audience}
      options={[{ value: '值班同学', label: '值班同学' }, { value: '项目负责人', label: '项目负责人' }]}
      onChange={audience => update({ audience })} />
    <input aria-label="交接对象" placeholder={`交接给${draft.audience}`} value={draft.recipient}
      maxLength={32} onChange={e => update({ recipient: e.target.value })} />
    <textarea aria-label="交接备注" placeholder="补充备注" value={draft.note}
      maxLength={240} rows={2} onChange={e => update({ note: e.target.value })} />
    <div className="wm-live-actions">
      <button type="button" onClick={e => void save(e.currentTarget, false)}>保存图片</button>
      <button type="button" onClick={e => void save(e.currentTarget, true)}>复制文字</button>
      <small role="status">{message}</small>
    </div>
  </div>
}
