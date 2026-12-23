import type { CandidateSample, Sample } from './index.js'

const clock = /(?<!\d)(?<!\d:)((?:[01]\d|2[0-3]):[0-5]\d)(?!\d|:\d)/
const eventName = /^(降速|告警|回升|采样)$/
const field = /^(积压|流入|实际写入|写入)(?:为|是|[:=])?(每秒)?(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(万)?(条(?:\/秒)?)?$/

interface Reading {
  position: number
  sample: Sample
  explicitRates: boolean
}

// A complete reading with a rate in the count field is unusable, but is not a
// declaration changing the units of other readings. Unrecognized prose is different.
function readRecord(at: string, raw: string, position: number): Reading | 'invalid-count' | undefined {
  if (raw.length > 160 || /\d\s+\d/.test(raw)) return undefined
  const parts = raw.replace(/\s+/g, '').replace(/^[:，,]/, '').split(/[，、]|,(?=\D)/)
  const event = eventName.exec(parts[0]!)?.[1] as Sample['event']
  if (event) parts.shift()
  if (parts.length !== 3) return undefined
  const values = new Map<string, number>()
  let rates = 0
  let invalidCount = false
  for (const part of parts) {
    const match = field.exec(part)
    if (!match) return undefined
    const [, label, perSecond, amount, wan, unit] = match
    const isRate = perSecond !== undefined || unit === '条/秒'
    if (label === '积压' && isRate) invalidCount = true
    if (label !== '积压' && unit === '条' && !isRate) return undefined
    if (isRate) rates++
    const key = label === '实际写入' ? '写入' : label!
    values.set(key, Number(amount!.replaceAll(',', '')) * (wan ? 10000 : 1))
  }
  if (values.size !== 3) return undefined
  if (invalidCount) return 'invalid-count'
  return {
    position,
    explicitRates: rates === 2,
    sample: { source: 'user', at, backlog: values.get('积压')!, inflow: values.get('流入')!,
      written: values.get('写入')!, ...(event ? { event } : {}) },
  }
}

// Recognize complete clauses, not keywords within arbitrary instructions. Only these
// presentation requests and list labels have no effect on the evidence requirements.
const request = /^(?:请)?(?:(?:帮我)?(?:估算|推演|计算|回放)(?:一下)?|给出(?:能调参数的)?推演(?:并带上历史)?)[？?]?$/
const heading = /^(?:历史采样|采样|实测(?:采样|记录|数据)?)(?:为|如下)?[:，,]?$/
const measured = /^(?:这是|以下是|以下为)?(?:今天|今日|同日|当日|当天)的?(?:实测|实际|真实)(?:历史)?(?:采样|记录|数据)?(?:为|如下)?[:，,]?$/
const today = /^(?:今天|今日)的?(?:采样|记录|数据)?[:，,]?$/
const priorDay = /^(?:昨天|昨日)的?(?:实测)?(?:记录|数据|采样)?[:，,]?$/
const simulated = /^(?:(?:以下|下列|下面一组|下一组)(?:为|是)?)?(?:模拟|预估)(?:值|记录|数据|采样)?[:，,]?$/
const unitNote = /^(?:速率|流入和写入)(?:均)?(?:单位)?(?:为|是|:)?条\/秒$/

interface Context {
  readonly reported: boolean
  readonly sameDay: boolean
  readonly allowBareRates: boolean
}

type Records = Map<string, Sample | undefined>
type GroupWithdrawal = 'all' | 'last' | { first: number }
type Withdrawal = GroupWithdrawal | { at: string }

const correction = /^(?:(?:以下|下面|下列|接下来)(?:是|为)?)?(?:更正|修正|勘误)(?:如下)?[:，,]?/
const groupTarget = /^(?:请)?(?:只|仅)?(撤回|撤销|作废)?(?:最后一组|刚才这组|刚才那组|上一组|这一组|这组|前([0-9]{1,4}|[一二两三四五六七八九十])组)(?:的?(?:数据|记录|采样))?:?(.*)$/
const negative = /^(?:均|都|全部)?(?:作废|撤回|不实|(?:是|为)(?:模拟|演练)(?:值|数据|记录|采样)?)$/
const keepOthers = /^(?:其他|其余)(?:保持|保留|不变|保持不变)$/
const namedAction = /^(?:请)?(?:只|仅)?(?:撤回|撤销|作废)$/
const namedTarget = /^(?:的?(?:采样|记录|数据))?$/
const retrospective = /以上|上述|上面|前面|之前|此前|这些|其中|(?:前|后|第|有|某|哪|刚才)[^，,:]{0,6}(?:组|条记录|个采样)|^(?:所有|全部|均为|都是)/
const invalidate = /撤回|撤销|作废|全撤|不实|不作数|不要引用|勿作为实测/

// A preamble cannot determine direction. Accept a narrow scope only when the
// whole correction is accounted for, including any trailing qualifications.
function withdrawal(text: string): Withdrawal | undefined {
  const group = groupTarget.exec(text)
  if (group) {
    const [, action, count, rest = ''] = group
    const [status = '', ...notes] = (action ? rest : rest.replace(/^[，,]/, '')).split(/[，,]/)
    if (!notes.every(note => keepOthers.test(note) || /^(?:没有|不是|并非)实测$/.test(note))) return 'all'
    if (!negative.test(status) && !(action && !status)) return 'all'
    if (!count) return 'last'
    const first = /^\d+$/.test(count) ? Number(count) : '一二三四五六七八九十'.indexOf(count.replace('两', '二')) + 1
    return first > 0 ? { first } : 'all'
  }
  const [target = '', ...notes] = text.split(/[，,]/)
  const match = clock.exec(target)
  if (match && notes.every(note => keepOthers.test(note))) {
    const before = target.slice(0, match.index)
    const after = target.slice(match.index + match[0].length)
    if (namedAction.test(before) && namedTarget.test(after)) return { at: match[0] }
    const status = after.replace(/^的?(?:采样|记录|数据)/, '')
    if (/^(?:上面的?|只|仅)?$/.test(before) && negative.test(status)) return { at: match[0] }
  }
  if (retrospective.test(text) || invalidate.test(text)) return 'all'
  return undefined
}

// Group numbers refer to the user's lists, including excluded lists and clocks
// absent from the answer. Cutoffs avoid rescanning the turn for each correction.
class SourceGroups {
  private readonly groups: Reading[][] = []
  private readonly withdrawnBefore = new Map<string, number>()
  private firstKept = 0

  append(readings: Reading[], context: Context) {
    const eligible = context.reported && context.sameDay
      ? readings.filter(r => context.allowBareRates || r.explicitRates)
      : []
    this.groups.push(eligible)
  }

  // A clock correction cuts off earlier readings, even inside a still-open list.
  withdrawAt(at: string, position: number) {
    this.withdrawnBefore.set(at, position)
  }

  withdrawGroups(scope: GroupWithdrawal) {
    const end = this.groups.length
    if (scope === 'last') {
      if (end) this.groups[end - 1] = []
    } else if (scope === 'all') {
      this.firstKept = end
    } else {
      this.firstKept = Math.max(this.firstKept, Math.min(scope.first, end))
    }
  }

  records(): Records {
    const records: Records = new Map()
    for (let i = this.firstKept; i < this.groups.length; i++) {
      for (const { sample, position } of this.groups[i]!) {
        if (position < (this.withdrawnBefore.get(sample.at) ?? 0)) continue
        // A surviving duplicate is ambiguous regardless of the model's value.
        records.set(sample.at, records.has(sample.at) ? undefined : sample)
      }
    }
    return records
  }
}

// A current observation has its own time and labelled measurements. A bare request
// about a deadline is not a new observation, even when it mentions the start time.
const originLabel = /^(?:(?:起点|起算时间|现在|当前)(?:为|是|:)?)?(?:今天|今日)?$/
const backlog = /^积压[\d,]{1,13}万?条?$/
const rate = /^(单组|每组|流入)(?:每秒[\d,]{1,11}条|[\d,]{1,11}条\/秒)$/
const goal = /^(?:按最少组数)?能(?:按时|在\d{1,4}分钟内)清空吗[？?]$/

function currentObservation(body: string) {
  const fields = body.split(/[，、]|,(?=\D)/)
  if (!backlog.test(fields.shift()!)) return undefined
  const rates = new Set<string>()
  for (const part of fields) {
    if (goal.test(part) || part === '无写入上限') continue
    const label = rate.exec(part)?.[1]
    if (!label) return undefined
    rates.add(label)
  }
  return rates.has('流入') && (rates.has('单组') || rates.has('每组')) ? 'complete' : 'partial'
}

// A comma or colon can carry a correction over a line break. A new declaration
// after a measurement starts its own clause, unlike the commas between fields.
function clauses(question: string) {
  return question.replaceAll('：', ':')
    .replace(/([，,、:])[ \t]*[\r\n]+/g, '$1')
    .replace(/[,，、](?=\s*(?:今天|今日|昨天|昨日|同日|当日))/g, '；')
    .replace(/(?<=[秒条\d])[,，](?=\s*(?:以下|下列|接下来|更正|前|以上|上述|只撤回|仅最后))/g, '；')
    .split(/[;；。！!\r\n]+|(?<=[？?])/)
}

function sourceRecords(question: string, origin: string): Records {
  const groups = new SourceGroups()
  let group: Reading[] | undefined
  let context: Context = { reported: true, sameDay: true, allowBareRates: true }
  const excluded: Readonly<Context> = { reported: false, sameDay: false, allowBareRates: false }
  function finish() {
    if (group) groups.append(group, context)
    group = undefined
  }
  function exclude() {
    context = excluded
    finish()
  }

  for (const [position, clause] of clauses(question).entries()) {
    const statement = clause.replace(/\s+/g, '')
    const text = statement.replace(correction, '')
    if (!text || request.test(text) || heading.test(text) || keepOthers.test(text)) continue
    const scope = withdrawal(text) ?? (text !== statement && !simulated.test(text) ? 'all' : undefined)
    if (typeof scope === 'object' && 'at' in scope) {
      groups.withdrawAt(scope.at, position)
      continue
    }
    if (scope) {
      finish()
      groups.withdrawGroups(scope)
      context = excluded
      continue
    }
    if (unitNote.test(text)) {
      if (context.reported && context.sameDay) context = { ...context, allowBareRates: true }
      continue
    }
    const match = clock.exec(clause)
    const prefix = match ? clause.slice(0, match.index).replace(/\s+/g, '') : text
    const body = match ? clause.slice(match.index + match[0].length) : ''
    // Stating the clock separately is neutral. A previous-day anchor still rules out
    // a match with today's samples, even if the same clock appears in both lists.
    if (match?.[1] === origin && originLabel.test(prefix) && /^(?:起算|开始)?$/.test(body.trim()) &&
        (context.sameDay || today.test(prefix))) continue
    const point = match ? readRecord(match[1]!, body, position) : undefined
    const current = match?.[1] === origin && /^(?:现在|当前)$/.test(prefix)
    const observation = current ? currentObservation(body.replace(/\s+/g, '')) : undefined
    if (observation === 'partial') continue
    if (match && !point && !observation) {
      if (match[1] === origin && !current) return new Map()
      exclude()
      continue
    }
    if (measured.test(prefix) || observation === 'complete') {
      // A fresh same-day measurement can establish provenance, never the rate unit.
      finish()
      context = { ...context, reported: true, sameDay: true }
    } else if (today.test(prefix)) {
      if (!context.sameDay) finish()
      context = { ...context, sameDay: true }
    } else if (priorDay.test(prefix) || simulated.test(prefix)) {
      finish()
      context = priorDay.test(prefix) ? { ...context, sameDay: false } : { ...context, reported: false }
    } else if (prefix && !heading.test(prefix)) {
      // Unrecognized metadata can qualify an entire list, including a trailing disclaimer.
      if (point) finish()
      exclude()
      continue
    }
    if (point) {
      group ??= []
      if (point !== 'invalid-count') group.push(point)
    }
  }
  finish()
  return groups.records()
}

export function verifiedSamples(candidates: CandidateSample[], question: string, origin: string): Sample[] {
  if (!candidates.length || !question || question.length > 32768) return []
  const records = sourceRecords(question, origin)
  return candidates.flatMap(p => {
    const source = records.get(p.at)
    if (!source || source.backlog !== p.backlog || source.inflow !== p.inflow ||
        source.written !== p.written || (p.event && p.event !== (source.event ?? '采样'))) return []
    return [source]
  })
}
