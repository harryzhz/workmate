import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  MAX_COLLAB_MAX_HOPS,
  MIN_COLLAB_MAX_HOPS,
  renderQrPngFromSvgDataUrl,
} from '@workmate/channel-lark'
import qrcode from 'qrcode-terminal'

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Recursively merges `patch` onto `base` without mutating either object.
 * Plain objects are merged key-by-key; arrays and primitives replace wholesale;
 * `undefined` entries in `patch` are skipped so omitted flags never clobber values.
 */
export function deepMergePatch(base, patch) {
  if (!isPlainObject(patch)) {
    return patch === undefined ? base : patch
  }
  const out = isPlainObject(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMergePatch(out[key], value)
    } else {
      out[key] = value
    }
  }
  return out
}

export function toArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

export function parseCsvList(raw) {
  const items = []
  const seen = new Set()
  for (const entry of toArray(raw)) {
    for (const part of String(entry).split(',')) {
      const trimmed = part.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      items.push(trimmed)
    }
  }
  return items
}

export function parseTriBool(flags, onKey, offKey) {
  const onVal = flags[onKey]
  const offVal = offKey ? flags[offKey] : undefined
  if (onVal === true && offVal === true) {
    throw new Error(`--${onKey} 与 --${offKey} 不能同时使用`)
  }
  if (offVal === true) return false
  if (onVal === true) return true
  if (typeof onVal === 'string') {
    const norm = onVal.trim().toLowerCase()
    if (norm === 'true' || norm === '1' || norm === 'on' || norm === 'yes') return true
    if (norm === 'false' || norm === '0' || norm === 'off' || norm === 'no') return false
    throw new Error(`--${onKey} 仅支持 true/false`)
  }
  return undefined
}

export const COLLAB_HOP_RANGE = { min: MIN_COLLAB_MAX_HOPS, max: MAX_COLLAB_MAX_HOPS }

export function parseIntOption(raw, flagName, { min, max } = {}) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const num = Number(raw)
  if (!Number.isInteger(num)) {
    throw new Error(`--${flagName} 必须是整数`)
  }
  if (min !== undefined && num < min) {
    throw new Error(`--${flagName} 不能小于 ${min}`)
  }
  if (max !== undefined && num > max) {
    throw new Error(`--${flagName} 不能大于 ${max}`)
  }
  return num
}

export function readTextOption(flags, textKey, fileKey) {
  if (flags[fileKey]) {
    return readFileSync(resolve(String(flags[fileKey])), 'utf8')
  }
  if (flags[textKey] !== undefined) {
    return String(flags[textKey])
  }
  return undefined
}

export async function readJsonPatchFromFlags(flags, readPipedStdin, options = {}) {
  const jsonKey = options.jsonKey ?? 'patch-json'
  const fileKey = options.fileKey ?? 'patch-file'
  let rawText
  if (flags[fileKey]) {
    const filePath = String(flags[fileKey]).trim()
    rawText = filePath === '-' ? await readPipedStdin() : readFileSync(resolve(filePath), 'utf8')
  } else if (flags[jsonKey] !== undefined) {
    rawText = String(flags[jsonKey])
  } else {
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`无效的 JSON 补丁：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error('JSON 补丁顶层必须是对象（{ ... }）')
  }
  return parsed
}

export function saveQrFromJob(job, qrOutFlag) {
  if (!job?.qrSvgDataUrl && !job?.verificationUrl) return undefined
  if (qrOutFlag) {
    const outPath = resolve(String(qrOutFlag))
    mkdirSync(dirname(outPath), { recursive: true })
    if (outPath.toLowerCase().endsWith('.svg') && job.qrSvgDataUrl) {
      const prefix = 'data:image/svg+xml;utf8,'
      const svg = job.qrSvgDataUrl.startsWith(prefix)
        ? decodeURIComponent(job.qrSvgDataUrl.slice(prefix.length))
        : job.qrSvgDataUrl
      writeFileSync(outPath, svg, 'utf8')
      return outPath
    }
    if (job.qrSvgDataUrl) {
      const png = renderQrPngFromSvgDataUrl(job.qrSvgDataUrl)
      writeFileSync(outPath, png)
      return outPath
    }
  }
  return undefined
}

function renderTerminalQrIfPossible(payload) {
  if (!payload || !process.stderr.isTTY) return
  try {
    qrcode.generate(payload, { small: true }, (ascii) => {
      process.stderr.write(`\n${ascii}\n`)
    })
  } catch {
    // Best-effort terminal QR preview.
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export async function pollAuthJob({
  endpoint,
  apiRequest,
  adminHeaders,
  jobId,
  initialJob,
  qrOut,
  timeoutSec = 180,
  intervalMs = 1500,
}) {
  const deadline = Date.now() + Math.max(5, timeoutSec) * 1000
  let lastStatus = ''
  let lastStep = ''
  let savedQrPath
  let printedQr = false

  const handleJobSnapshot = (job) => {
    if (!job) return
    if (job.status !== lastStatus || job.stepMessage !== lastStep) {
      lastStatus = job.status
      lastStep = job.stepMessage || ''
      if (lastStep) {
        process.stderr.write(`[workmate] ${job.status}: ${lastStep}\n`)
      }
    }
    if (!savedQrPath && qrOut && job.qrSvgDataUrl) {
      savedQrPath = saveQrFromJob(job, qrOut)
      if (savedQrPath) {
        process.stderr.write(`[workmate] 二维码已保存：${savedQrPath}\n`)
      }
    }
    if (!printedQr && job.status === 'waiting_scan') {
      printedQr = true
      if (job.verificationUrl) {
        process.stderr.write(`[workmate] 验证链接：${job.verificationUrl}\n`)
        renderTerminalQrIfPossible(job.verificationUrl)
      }
    }
  }

  let current = initialJob
  handleJobSnapshot(current)

  while (
    current &&
    current.status !== 'succeeded' &&
    current.status !== 'failed' &&
    current.status !== 'expired'
  ) {
    if (Date.now() >= deadline) {
      return {
        timedOut: true,
        job: current,
        ...(savedQrPath ? { qrPath: savedQrPath } : {}),
      }
    }
    await sleep(intervalMs)
    const polled = await apiRequest(
      endpoint,
      'GET',
      `/auth/jobs/${encodeURIComponent(jobId)}`,
      undefined,
      adminHeaders(),
    )
    current = polled.job
    handleJobSnapshot(current)
  }

  return {
    timedOut: false,
    job: current,
    ...(savedQrPath ? { qrPath: savedQrPath } : {}),
  }
}
