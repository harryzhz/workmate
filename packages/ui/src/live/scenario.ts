import type { LivePlan } from '@workmate/live'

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
