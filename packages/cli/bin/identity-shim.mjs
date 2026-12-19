/**
 * Fast-path member identity shim runner (`workmate _identity-shim <toolName> [...args]`).
 *
 * Placed at the front of external runtime `PATH` (`<dataDir>/identity-shims/<toolName>`).
 * Resolves the active turn's triggering member via local Workbench HTTP API (fail-closed)
 * and spawns the real host binary with that member's isolated environment.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

const SHIM_STACK_ENV = 'WORKMATE_IDENTITY_SHIM_STACK'
const DEFAULT_RESOLVE_TIMEOUT_MS = 25_000

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function stripShimsDirFromPath(rawPath, shimsDir) {
  const parts = (rawPath || '').split(delimiter).filter(Boolean)
  if (!shimsDir) return parts
  const absShims = resolve(shimsDir)
  const realShims = safeRealpath(shimsDir)
  return parts.filter((seg) => {
    const abs = resolve(seg)
    if (abs === absShims) return false
    return safeRealpath(seg) !== realShims
  })
}

export function locateRealBinary(toolName, rawPath, shimsDir) {
  const dirs = stripShimsDirFromPath(rawPath, shimsDir)
  const candidates =
    process.platform === 'win32'
      ? [toolName, `${toolName}.exe`, `${toolName}.cmd`, `${toolName}.bat`]
      : [toolName]
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = join(dir, name)
      if (existsSync(full) && isExecutableFile(full)) {
        return full
      }
    }
  }
  return undefined
}

function readEndpointConfig() {
  const explicit = process.env.WORKMATE_ENDPOINT_FILE?.trim()
  const workmateHome =
    process.env.WORKMATE_HOME?.trim() ||
    process.env.DSH_HOME?.trim() ||
    join(homedir(), '.workmate')
  const endpointFile = explicit || join(workmateHome, 'workmate', 'cli-endpoint.json')
  if (!existsSync(endpointFile)) return undefined
  const parsed = JSON.parse(readFileSync(endpointFile, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || !parsed.apiBaseUrl || !parsed.token) {
    return undefined
  }
  return parsed
}

function detectExternalSessionId(endpoint) {
  const ambientKeys = Array.isArray(endpoint?.ambientSessionEnvKeys)
    ? endpoint.ambientSessionEnvKeys
    : ['ANTIGRAVITY_CONVERSATION_ID']
  for (const key of ambientKeys) {
    const val = process.env[key]?.trim()
    if (val) return val
  }
  return ''
}

function postJson(urlStr, headers, bodyObj, timeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS) {
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(urlStr)
    const isHttps = url.protocol === 'https:'
    const body = JSON.stringify(bodyObj)
    const req = (isHttps ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let payload = {}
          try {
            payload = text ? JSON.parse(text) : {}
          } catch {
            payload = { raw: text }
          }
          resolvePromise({ status: res.statusCode ?? 0, payload })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Identity resolve timed out after ${timeoutMs}ms`))
    })
    req.on('error', rejectPromise)
    req.write(body)
    req.end()
  })
}

function execRealBinary(realBin, args, env) {
  return new Promise((resolveCode) => {
    const child = spawn(realBin, args, {
      env,
      stdio: 'inherit',
    })
    const forwardSigint = () => child.kill('SIGINT')
    const forwardSigterm = () => child.kill('SIGTERM')
    process.on('SIGINT', forwardSigint)
    process.on('SIGTERM', forwardSigterm)
    child.on('error', (err) => {
      process.off('SIGINT', forwardSigint)
      process.off('SIGTERM', forwardSigterm)
      process.stderr.write(`[workmate-identity] 启动 "${realBin}" 失败: ${err.message}\n`)
      resolveCode(127)
    })
    child.on('close', (code, signal) => {
      process.off('SIGINT', forwardSigint)
      process.off('SIGTERM', forwardSigterm)
      if (typeof code === 'number') {
        resolveCode(code)
        return
      }
      resolveCode(signal ? 128 : 1)
    })
  })
}

export async function runIdentityShim(toolName, toolArgs = []) {
  const cleanTool = String(toolName || '').trim()
  if (!cleanTool) {
    process.stderr.write('[workmate-identity] 缺少目标工具名。\n')
    return 2
  }

  const shimsDir = process.env.WORKMATE_IDENTITY_SHIMS_DIR?.trim() || ''
  const realBin = locateRealBinary(cleanTool, process.env.PATH, shimsDir)
  if (!realBin) {
    process.stderr.write(
      `[workmate-identity] 未在宿主机 PATH 中找到真实可执行文件 "${cleanTool}"。\n`,
    )
    return 127
  }

  // Recursion guard: if this exact tool is already active on the call stack, invoke real binary directly.
  const activeStack = (process.env[SHIM_STACK_ENV] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (activeStack.includes(cleanTool)) {
    const cleanedEnv = {
      ...process.env,
      PATH: stripShimsDirFromPath(process.env.PATH, shimsDir).join(delimiter),
      WORKMATE_IDENTITY_BYPASS_SHIMS: '1',
    }
    return execRealBinary(realBin, toolArgs, cleanedEnv)
  }

  let endpoint
  try {
    endpoint = readEndpointConfig()
  } catch (err) {
    process.stderr.write(
      `[workmate-identity] 读取 WorkMate 端点配置失败（fail-closed）：${err.message}\n`,
    )
    return 77
  }
  if (!endpoint) {
    process.stderr.write(
      `[workmate-identity] 未找到运行中的 WorkMate 端点，已按 fail-closed 拦截 "${cleanTool}"，拒绝回退宿主机默认凭证。\n`,
    )
    return 77
  }

  const sessionId = process.env.DSH_SESSION_ID?.trim() || ''
  const sessionProof = process.env.WORKMATE_SESSION_PROOF?.trim() || ''
  const externalSessionId = detectExternalSessionId(endpoint)
  const headers = {
    authorization: `Bearer ${endpoint.token}`,
    ...(sessionId ? { 'x-workmate-session-id': sessionId } : {}),
    ...(sessionProof ? { 'x-workmate-session-proof': sessionProof } : {}),
    ...(externalSessionId ? { 'x-workmate-external-session-id': externalSessionId } : {}),
  }

  let resolved
  try {
    const forwardedArgs = Array.isArray(toolArgs)
      ? toolArgs.slice(0, 64).map((a) => String(a).slice(0, 512))
      : []
    const res = await postJson(
      `${String(endpoint.apiBaseUrl).replace(/\/+$/, '')}/agent/identity/resolve`,
      headers,
      {
        toolName: cleanTool,
        ...(forwardedArgs.length > 0 ? { args: forwardedArgs } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    )
    resolved = res.payload
  } catch (err) {
    process.stderr.write(
      `[workmate-identity] 联系 WorkMate 身份服务失败（fail-closed）：${err.message}\n`,
    )
    return 77
  }

  if (!resolved || resolved.allowed !== true) {
    const code = resolved?.code || 'identity_denied'
    const msg =
      resolved?.message ||
      resolved?.error ||
      `工具 "${cleanTool}" 未通过成员身份校验，已按 fail-closed 拦截。`
    process.stderr.write(`[workmate-identity] ${code}: ${msg}\n`)
    if (resolved?.authHint) {
      process.stderr.write(`[workmate-identity] 授权指引：请在飞书发送 ${resolved.authHint}\n`)
    }
    return 77
  }

  const nextEnv = { ...process.env }
  if (!resolved.passthrough) {
    for (const key of resolved.envUnset || []) {
      delete nextEnv[key]
    }
    Object.assign(nextEnv, resolved.envSet || {})
  }
  // Keep shimsDir in PATH so nested calls to OTHER tools still resolve through their shims,
  // while marking `cleanTool` on the recursion stack so self-invocations bypass the shim cleanly.
  nextEnv[SHIM_STACK_ENV] = [...activeStack, cleanTool].join(',')
  const finalArgs = [...(resolved.prependArgs || []), ...toolArgs]
  return execRealBinary(realBin, finalArgs, nextEnv)
}
