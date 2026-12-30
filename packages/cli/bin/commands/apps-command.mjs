import { MAX_APPS_BYTES } from '@workmate/apps'
import { appsCheckHint, checkApps } from '@workmate/apps/sandbox'

const rejected = (reason, detail) => ({ ok: false, reason, detail, hint: appsCheckHint(reason, detail) })

// Bound memory before decoding. Do not echo parser exceptions, guest source or paths.
export async function checkAppsInput(input) {
  const chunks = []
  let bytes = 0
  for await (const chunk of input) {
    bytes += chunk.length
    if (bytes > MAX_APPS_BYTES) return rejected('oversize')
    chunks.push(chunk)
  }
  let raw
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch (error) {
    if (error instanceof TypeError) return rejected('syntax')
    throw error
  }
  const result = checkApps(raw)
  return result.ok ? { ok: true, repairs: result.repairs } : rejected(result.reason, result.detail)
}
