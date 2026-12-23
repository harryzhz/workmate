import type { CandidateSample, Sample } from './index.js'

const time = /(?<!\d)(?<!\d:)((?:[01]\d|2[0-3]):[0-5]\d)(?!\d|:\d)/g
const field = /^(积压|流入|实际写入|写入)(?:为|是|[:=])?(?:每秒)?(\d{1,10})(万)?(?:条(?:\/秒)?)?$/
const eventName = /^(降速|告警|回升|采样)$/

// Accept complete labelled records only. Never join numbers across neighbouring timestamps,
// infer a missing measurement, or take an event name from the assistant.
function readRecord(at: string, raw: string): Sample | undefined {
  const record = raw.split(/[;；。！？!?\r\n]/, 1)[0]!
  if (/\d\s+\d/.test(record)) return undefined
  const line = record.replace(/\s+/g, '').replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1')
    .replace(/^[:，,]/, '')
  if (line.length > 160) return undefined
  const parts = line.split(/[,，、]/)
  const event = eventName.exec(parts[0]!)?.[1] as Sample['event']
  if (event) parts.shift()
  if (parts.length !== 3) return undefined
  const values = new Map<string, number>()
  for (const part of parts) {
    const match = field.exec(part)
    if (!match) return undefined
    const key = match[1] === '实际写入' ? '写入' : match[1]!
    values.set(key, Number(match[2]) * (match[3] ? 10000 : 1))
  }
  if (values.size !== 3) return undefined
  return { source: 'user', at, backlog: values.get('积压')!, inflow: values.get('流入')!, written: values.get('写入')!,
    ...(event ? { event } : {}) }
}

export function verifiedSamples(candidates: CandidateSample[], question: string): Sample[] {
  if (!candidates.length || !question || question.length > 32768) return []
  const input = question.replaceAll('：', ':')
  const records = new Map<string, Sample | undefined>()
  const times = [...input.matchAll(time)]
  for (const [index, match] of times.entries()) {
    const at = match[1]!
    const start = match.index! + match[0].length
    const prefix = input.slice(Math.max(0, match.index! - 80), match.index).split(/[。！？!?\r\n]/).at(-1)!
    if (/假设|假如|虚构|模拟|预计|预测|示例/.test(prefix)) continue
    const point = readRecord(at, input.slice(start, times[index + 1]?.index))
    if (!point) continue
    // A repeated clock time is ambiguous. Never select whichever happens to agree with the model.
    records.set(at, records.has(at) ? undefined : point)
  }
  return candidates.flatMap(p => {
    const source = records.get(p.at)
    if (!source || source.backlog !== p.backlog || source.inflow !== p.inflow ||
        source.written !== p.written || (p.event && p.event !== (source.event ?? '采样'))) return []
    return [source]
  })
}
