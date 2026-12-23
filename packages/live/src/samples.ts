import type { CandidateSample, Sample } from './index.js'

const clock = /(?<!\d)(?<!\d:)((?:[01]\d|2[0-3]):[0-5]\d)(?!\d|:\d)/
const eventName = /^(降速|告警|回升|采样)$/
const field = /^(积压|流入|实际写入|写入)(?:为|是|[:=])?(每秒)?(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(万)?(条(?:\/秒)?)?$/

function readRecord(at: string, raw: string): Sample | undefined {
  if (raw.length > 160 || /\d\s+\d/.test(raw)) return undefined
  const parts = raw.replace(/\s+/g, '').replace(/^[:，,]/, '').split(/[，、]|,(?=\D)/)
  const event = eventName.exec(parts[0]!)?.[1] as Sample['event']
  if (event) parts.shift()
  if (parts.length !== 3) return undefined
  const values = new Map<string, number>()
  for (const part of parts) {
    const match = field.exec(part)
    if (!match) return undefined
    const [, label, perSecond, amount, wan, unit] = match
    const isRate = perSecond !== undefined || unit === '条/秒'
    if (label === '积压' && isRate) return undefined
    if (label !== '积压' && unit === '条' && !isRate) return undefined
    const key = label === '实际写入' ? '写入' : label!
    values.set(key, Number(amount!.replaceAll(',', '')) * (wan ? 10000 : 1))
  }
  if (values.size !== 3) return undefined
  return { source: 'user', at, backlog: values.get('积压')!, inflow: values.get('流入')!, written: values.get('写入')!,
    ...(event ? { event } : {}) }
}

// Only accept a small record grammar. A heading governs the following list across sentence
// and line breaks. A new explicit same-day measurement starts its own independent list.
const sameDay = /^(?:这是|以下是|以下为)?(?:今天|今日|同日|当日|当天)(?:的)?(?:实测|实际|真实)?(?:历史)?(?:采样|记录|数据)?(?:为|如下)?[:，,]?$/
const heading = /^(?:历史采样|采样|实测(?:采样|记录|数据)?)(?:为|如下)?[:，,]?$/
const otherDate = /昨[天日]|前[天日]|明[天日]|次日|上周|跨日|隔日|\d{1,4}[年月日]|\d{1,4}[-/]\d{1,2}/
const hypothetical = /模拟|示例|举例|假设|假如|虚构|预测|预估|预计|推测|非实测|不是|并非|演示|参考|引用|勿|不作|无效/
const unitNote = /^(?:速率|流入和写入)(?:均)?(?:单位)?(?:为|是|:)?条\/秒$/

function sourceRecords(question: string, origin: string) {
  const verified = new Map<string, Sample | undefined>()
  let group: Sample[] = []
  // A bare reading may continue an accepted list. Weak headings such as “采样” cannot
  // override a qualification. Only an explicit same-day measurement can reopen it.
  let scope: 'records' | 'question' | 'unknown' = 'records'
  let excludedDay = false
  let hypotheticalGroup = false
  function finish() {
    for (const point of group) {
      // Duplicate same-day clocks are ambiguous, even if one value would match the model.
      verified.set(point.at, verified.has(point.at) ? undefined : point)
    }
    group = []
  }

  const input = question.replaceAll('：', ':').replace(/[,，、](?=\s*(?:今天|今日|昨天|昨日|同日|当日))/g, '；')
  for (const clause of input.split(/[;；。！!\r\n]+|(?<=[？?])/)) {
    const text = clause.trim()
    if (!text) continue
    const match = clock.exec(text)
    const prefix = (match ? text.slice(0, match.index) : text).replace(/\s+/g, '')
    const point = match && readRecord(match[1]!, text.slice(match.index + match[0].length))
    // Never reinterpret a dated origin using the browser's current day.
    const dated = otherDate.test(text)
    const sameDayHeading = sameDay.test(prefix)
    const today = sameDayHeading && /今天|今日/.test(prefix)
    if (match?.[1] === origin && !point && (dated || (excludedDay && !today))) return new Map<string, Sample>()
    if (sameDayHeading) {
      if (today && excludedDay) {
        excludedDay = false
        scope = 'records'
      }
      if (/实测|实际|真实/.test(prefix)) {
        hypotheticalGroup = false
        scope = 'records'
      }
    } else if (heading.test(prefix)) {
      if (scope === 'question') scope = 'records'
    } else if (prefix) {
      if (!match && unitNote.test(prefix)) continue
      const simulated = hypothetical.test(text)
      // A forward heading belongs to the next list. An unsupported trailing qualification
      // invalidates the pending list, even if separated by punctuation or a newline.
      const forward = /^(?:以下|下列|接下来)/.test(prefix)
      const request = (/[？?]$/.test(text) || /^请.*(?:推演|估算|计算|回放)/.test(text)) && !dated && !simulated
      if (!point && !forward && !request) group = []
      finish()
      excludedDay ||= dated
      hypotheticalGroup ||= simulated
      scope = request ? 'question' : 'unknown'
      continue
    }
    if (!match || scope !== 'records' || excludedDay || hypotheticalGroup) continue
    if (point) group.push(point)
    else if (hypothetical.test(text) || otherDate.test(text)) {
      group = []
      scope = 'unknown'
    }
  }
  finish()
  return verified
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
