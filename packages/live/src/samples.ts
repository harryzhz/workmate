import type { CandidateSample, Sample } from './index.js'

const clock = /(?<!\d)(?<!\d:)((?:[01]\d|2[0-3]):[0-5]\d)(?!\d|:\d)/
const eventName = /^(降速|告警|回升|采样)$/
const field = /^(积压|流入|实际写入|写入)(?:为|是|[:=])?(每秒)?(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(万)?(条(?:\/秒)?)?$/

interface Reading {
  sample: Sample
  explicitRates: boolean
}

// A complete reading with a rate in the count field is unusable, but is not a
// declaration changing the units of other readings. Unrecognized prose is different.
function readRecord(at: string, raw: string): Reading | 'invalid-count' | undefined {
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
const simulated = /^(?:以下为|下列为)?(?:模拟|预估)(?:值|记录|数据|采样)?[:，,]?$/
const unitNote = /^(?:速率|流入和写入)(?:均)?(?:单位)?(?:为|是|:)?条\/秒$/

interface Context {
  reported: boolean
  sameDay: boolean
  allowBareRates: boolean
}

type Records = Map<string, Sample | undefined>

function admit(records: Records, readings: Reading[], context: Context) {
  if (!context.reported || !context.sameDay) return
  for (const { sample, explicitRates } of readings) {
    if (!context.allowBareRates && !explicitRates) continue
    // Resolve ambiguity before comparing with the model, never by choosing the matching value.
    records.set(sample.at, records.has(sample.at) ? undefined : sample)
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

function sourceRecords(question: string, origin: string): Records {
  const records: Records = new Map()
  let group: Reading[] = []
  let context: Context = { reported: true, sameDay: true, allowBareRates: true }
  function exclude() {
    group = []
    context = { reported: false, sameDay: false, allowBareRates: false }
  }
  function finish() {
    admit(records, group, context)
    group = []
  }

  const input = question.replaceAll('：', ':').replace(/[,，、](?=\s*(?:今天|今日|昨天|昨日|同日|当日))/g, '；')
  for (const clause of input.split(/[;；。！!\r\n]+|(?<=[？?])/)) {
    const text = clause.replace(/\s+/g, '')
    if (!text || request.test(text) || heading.test(text)) continue
    if (unitNote.test(text)) {
      if (context.reported && context.sameDay) context.allowBareRates = true
      continue
    }
    const match = clock.exec(clause)
    const prefix = match ? clause.slice(0, match.index).replace(/\s+/g, '') : text
    const body = match ? clause.slice(match.index + match[0].length) : ''
    // Stating the clock separately is neutral. A previous-day anchor still rules out
    // a match with today's samples, even if the same clock appears in both lists.
    if (match?.[1] === origin && originLabel.test(prefix) && /^(?:起算|开始)?$/.test(body.trim()) &&
        (context.sameDay || today.test(prefix))) continue
    const point = match ? readRecord(match[1]!, body) : undefined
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
      if (!context.reported || !context.sameDay || observation === 'complete') finish()
      context = { ...context, reported: true, sameDay: true }
    } else if (today.test(prefix)) {
      if (!context.sameDay) finish()
      context.sameDay = true
    } else if (priorDay.test(prefix) || simulated.test(prefix)) {
      finish()
      if (priorDay.test(prefix)) context.sameDay = false
      else context.reported = false
    } else if (prefix && !heading.test(prefix)) {
      // Unrecognized metadata can qualify an entire list, including a trailing disclaimer.
      if (point || /^(?:以下|下列|接下来)/.test(prefix)) finish()
      exclude()
      continue
    }
    if (point && point !== 'invalid-count') group.push(point)
  }
  finish()
  return records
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
