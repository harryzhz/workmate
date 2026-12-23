import { inRange, LIMIT, type Assumptions, type LivePlan, type Sample } from '@workmate/live'

export const number = (value: number) => value.toLocaleString('zh-CN')
export const count = (value: number) => value > 0 && value % 10000 === 0 ? number(value / 10000) + ' 万' : number(value)
export const rate = (value: number) => number(value) + ' 条/秒'

export function clock(at: string, seconds: number): string {
  const total = Number(at.slice(0, 2)) * 3600 + Number(at.slice(3)) * 60 + Math.ceil(seconds)
  const days = Math.floor(total / 86400)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (days ? `+${days}天 ` : '') + pad(Math.floor(total / 3600) % 24) + ':' +
    pad(Math.floor(total / 60) % 60) + (total % 60 ? ':' + pad(total % 60) : '')
}

export function forecast(p: LivePlan) {
  const duration = p.minutes * 60
  const capacity = p.perGroup * p.groups
  const written = Math.min(capacity, p.cap ?? capacity)
  const net = written - p.inflow
  const required = p.backlog === 0 ? 0 : p.inflow + Math.ceil(p.backlog / duration)
  const shortfall = Math.max(0, required - written)
  const capGap = p.cap === null ? 0 : Math.max(0, required - p.cap)
  const minGroups = Math.ceil(required / p.perGroup)
  const seconds = p.backlog === 0 ? 0 : net > 0 ? p.backlog / net : null
  const remaining = Math.max(0, p.backlog - net * duration)
  const met = seconds !== null && seconds <= duration
  const eta = seconds === null ? '无法清空' : clock(p.at, seconds)
  const deadline = clock(p.at, duration)
  const target = `${deadline} 预计余 ${count(remaining)} 条`
  const status = !p.backlog ? '起点已清空' : met ? '按时清空' : '无法按时清空'
  let advice = `按时至少需要 ${number(minGroups)} 组，写入达到 ${rate(required)}。`
  if (!p.backlog) advice = net < 0 ? '起点没有积压，但当前流入超过写入，将产生新积压。' : '当前没有积压，无需增加组数。'
  else if (capGap) advice = `写入上限还差 ${rate(capGap)}，仅加组数无效。上限需达到 ${rate(required)}，同时至少 ${number(minGroups)} 组。`
  else if (shortfall) advice = `处理能力还差 ${rate(shortfall)}。` + advice
  return { written, net, required, shortfall, capGap, minGroups, seconds, remaining, met, eta, deadline, target, status, advice }
}

export function assumptions(p: Assumptions): Assumptions {
  return { minutes: p.minutes, groups: p.groups, inflow: p.inflow, cap: p.cap }
}

// A deliberately small local command language. Unmatched questions belong in the regular composer.
export function changeAssumptions(current: Assumptions, line: string): Assumptions | undefined {
  const next = assumptions(current)
  const parts = line.trim().replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1').split(/[，,、；;\n]+/)
  if (parts.length > 4 || line.length > 100) return undefined
  for (const raw of parts) {
    const part = raw.replace(/\s+/g, '').replace(/^(?:把|将)/, '')
    if (/^(?:取消(?:写入)?上限|无上限|(?:写入)?上限(?:取消|不限|无))$/.test(part)) {
      next.cap = null
      continue
    }
    const match = /^(目标|组数|并发|流入|写入上限|上限)?(?:改为|改成|调到|设为|到|=|为)?(\d+)(分钟|分|组|条\/秒|条每秒|条)?$/.exec(part)
    if (!match) return undefined
    const [, name, digits, unit] = match
    const value = Number(digits)
    if (name === '目标' || (!name && unit?.startsWith('分'))) {
      if ((unit && !unit.startsWith('分')) || !inRange(value, LIMIT.minutes, 1)) return undefined
      next.minutes = value
    } else if (name === '组数' || name === '并发' || (!name && unit === '组')) {
      if ((unit && unit !== '组') || !inRange(value, LIMIT.groups, 1)) return undefined
      next.groups = value
    } else {
      if (!name || (unit && !unit.startsWith('条')) || !inRange(value, LIMIT.rate)) return undefined
      if (name === '流入') next.inflow = value
      else next.cap = value
    }
  }
  return next
}

export function fitTarget(plan: LivePlan, minutes: number): Assumptions {
  const next = { ...assumptions(plan), minutes }
  const result = forecast({ ...plan, minutes })
  if (!result.capGap && inRange(result.minGroups, LIMIT.groups, 1)) next.groups = result.minGroups
  return next
}

function selectedRates(p: LivePlan) {
  return `${p.groups} 组、流入 ${rate(p.inflow)}、` +
    (p.cap === null ? '无写入上限' : `写入上限 ${rate(p.cap)}`) + `，目标 ${p.minutes} 分钟。`
}

export function assumptionText(p: LivePlan) {
  return `${p.at} 积压 ${number(p.backlog)} 条，单组 ${rate(p.perGroup)}，按 ${selectedRates(p)}`
}

export function evidence(point: Sample) {
  return `${point.at} ${point.event ?? '采样'}，积压 ${count(point.backlog)} 条，流入 ${rate(point.inflow)}，写入 ${rate(point.written)}。`
}

export interface Handover {
  recipient: string
  audience: '值班同学' | '项目负责人'
  note: string
}

export function privateDraft(draft: Handover) {
  const text = (draft.recipient + '\n' + draft.note).normalize('NFKC').replaceAll('条/秒', '条每秒')
  return /[\\/@]|(?:token|secret|password|bearer|api[_-]?key|密钥|口令|密码)|(?:^|[^a-z])(?:ou|oc|cli|on|om)_|[a-z0-9_-]{24,}|\d{11,}/i.test(text)
}

export function handoverLines(p: LivePlan, point: Sample | undefined, draft: Handover) {
  const f = forecast(p)
  const technical = draft.audience === '值班同学'
  const lines = [
    `${technical ? '处置交接' : '影响与预期'} · 给${draft.recipient.trim() || draft.audience}`,
    `推演输入｜${p.at} 积压 ${count(p.backlog)} 条，单组 ${rate(p.perGroup)}。`,
    point?.source === 'user' ? '引用（用户提供）｜' + evidence(point) : '引用｜没有可用的历史采样。',
    '假设｜' + selectedRates(p),
    `推演｜${f.status}，${f.seconds === null ? '净速率非正' : '预计清空 ' + f.eta}。 ${f.target}。`,
    technical ? `速率｜预计写入 ${rate(f.written)}，净消化 ${rate(f.net)}。` : '',
    '建议｜' + f.advice,
    draft.note.trim() ? '备注｜' + draft.note.trim() : '',
    '仅本地按恒定速率推演，未发送、未执行变更。',
  ]
  return lines.filter(Boolean)
}
