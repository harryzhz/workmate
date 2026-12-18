import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExternalRuntimeProfile } from '../../types.js'
import type { ExternalRuntimeSpec } from '../config.js'
import { isCustomProxyBaseUrl } from '../profile-model-catalog.js'
import { readAgySettingsFile, resolveRuntimeLaunchPlan } from '../profile-resolver.js'
import { expandUserPath } from '../profile-store.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  clampPct,
  classifyWindowByHint,
  computeAccountFingerprint,
  findRunnableBinary,
  formatCreditBalance,
  normalizePlanName,
  parseTimestampMs,
  sanitizeQuotaError,
  sortQuotaWindows,
  stripPiiText,
} from './helpers.js'
import type {
  RuntimeQuotaGroup,
  RuntimeQuotaProbeOutcome,
  RuntimeQuotaWindow,
  RuntimeSubscriptionQuotaCredits,
} from './types.js'

// Allow headroom for occasional 10s aicode -> CCPA fallback so `agy usage --json`
// finishes (or reports Eligibility check failed for statusLine fallback) before timing out.
const AGY_QUOTA_TIMEOUT_MS = 20_000
const AGY_STATUSLINE_TIMEOUT_MS = 28_000
const AGY_STATUSLINE_KILL_GRACE_MS = 2_500
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const API_AUTH_METHODS = new Set(['gemini-api-key', 'agent-platform'])
const API_MODEL_PROVIDERS = new Set(['gemini', 'vertex', 'agent-platform'])
const AGY_SUCCESS_STATUSES = new Set(['success', 'ok'])
const AGY_PARSE_ERROR_MESSAGE = '无法解析订阅额度返回数据'
const UNAUTHENTICATED_RE =
  /not logged into|not logged in|please sign in|sign in|unauthenticated|login required|no oauth token|missing credentials/i
const ELIGIBILITY_FAILED_RE =
  /eligibility check failed|not currently available in your location/i

const WINDOW_SUFFIX_RE =
  /[-_\s]+(?:5h|5[-_]?hours?|five[-_]?hours?|weekly|week|7d|daily|day|24h|1d|monthly|month|30d)$/i

const STATUSLINE_CAPTURE_PY = [
  'import json, os, sys',
  'out_path = sys.argv[1]',
  'try:',
  '    raw = sys.stdin.read()',
  '    data = json.loads(raw) if raw.strip() else None',
  'except Exception:',
  '    data = None',
  'if isinstance(data, dict) and isinstance(data.get("quota"), dict) and len(data["quota"]) > 0:',
  '    tmp_path = out_path + ".tmp." + str(os.getpid())',
  '    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
  '    try:',
  '        with os.fdopen(fd, "w", encoding="utf-8") as f:',
  '            json.dump(data, f)',
  '    except Exception:',
  '        try:',
  '            os.unlink(tmp_path)',
  '        except OSError:',
  '            pass',
  '        raise',
  '    os.replace(tmp_path, out_path)',
  'sys.stdout.write("ok\\n")',
  'sys.stdout.flush()',
].join('\n')

const STATUSLINE_AGY_PID_PREFIX = '__WORKMATE_AGY_PID__='

const STATUSLINE_PTY_LAUNCHER_PY = [
  'import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time',
  'agy_bin, settings_file, out_file, timeout_s, pid_file = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5]',
  'stop_requested = False',
  'def _handle_stop(_signum, _frame):',
  '    global stop_requested',
  '    stop_requested = True',
  'signal.signal(signal.SIGTERM, _handle_stop)',
  'signal.signal(signal.SIGINT, _handle_stop)',
  'master_fd, slave_fd = pty.openpty()',
  'proc = None',
  'try:',
  '    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))',
  '    proc = subprocess.Popen(',
  '        [agy_bin, "--settings", settings_file],',
  '        stdin=slave_fd,',
  '        stdout=slave_fd,',
  '        stderr=slave_fd,',
  '        cwd=os.path.dirname(out_file),',
  '        start_new_session=True,',
  '        close_fds=True,',
  '    )',
  '    try:',
  '        fd = os.open(pid_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
  '        with os.fdopen(fd, "w", encoding="utf-8") as f:',
  '            f.write(str(proc.pid))',
  '    except OSError:',
  '        pass',
  `    sys.stderr.write("${STATUSLINE_AGY_PID_PREFIX}" + str(proc.pid) + "\\n")`,
  '    sys.stderr.flush()',
  '    os.close(slave_fd)',
  '    slave_fd = -1',
  '    deadline = time.monotonic() + timeout_s',
  '    while not stop_requested and time.monotonic() < deadline:',
  '        if os.path.exists(out_file):',
  '            break',
  '        if proc.poll() is not None:',
  '            break',
  '        try:',
  '            ready, _, _ = select.select([master_fd], [], [], 0.1)',
  '        except (InterruptedError, ValueError, OSError):',
  '            break',
  '        if ready:',
  '            try:',
  '                chunk = os.read(master_fd, 4096)',
  '                if not chunk:',
  '                    break',
  '            except OSError:',
  '                break',
  'finally:',
  '    if slave_fd >= 0:',
  '        try:',
  '            os.close(slave_fd)',
  '        except OSError:',
  '            pass',
  '    if proc is not None and proc.poll() is None:',
  '        try:',
  '            os.killpg(proc.pid, signal.SIGTERM)',
  '        except OSError:',
  '            try:',
  '                proc.terminate()',
  '            except OSError:',
  '                pass',
  '        wait_end = time.monotonic() + 1.5',
  '        while proc.poll() is None and time.monotonic() < wait_end:',
  '            time.sleep(0.05)',
  '        if proc.poll() is None:',
  '            try:',
  '                os.killpg(proc.pid, signal.SIGKILL)',
  '            except OSError:',
  '                try:',
  '                    proc.kill()',
  '                except OSError:',
  '                    pass',
  '        try:',
  '            proc.wait(timeout=1.0)',
  '        except Exception:',
  '            pass',
  '    try:',
  '        os.close(master_fd)',
  '    except OSError:',
  '        pass',
].join('\n')

export interface AgyCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

export type AgyCommandRunner = (options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}) => Promise<AgyCommandResult>

export interface AgyStatusLineFallbackOptions {
  readonly agyBinary: string
  readonly env: NodeJS.ProcessEnv
  readonly baseSettingsFile?: string
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly signal?: AbortSignal
  readonly findBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
}

export type AgyStatusLineFallbackRunner = (
  options: AgyStatusLineFallbackOptions,
) => Promise<Record<string, unknown> | undefined>

export interface AgyQuotaProbeDeps {
  readonly runCommand?: AgyCommandRunner
  readonly runStatusLineFallback?: AgyStatusLineFallbackRunner
  readonly hasOAuthToken?: (env: NodeJS.ProcessEnv) => boolean
  readonly findBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly now?: () => number
}

function resolveAgyUserHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
}

export function resolveAgyOAuthTokenPath(env: NodeJS.ProcessEnv): string {
  return join(resolveAgyUserHome(env), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

function defaultHasAgyOAuthToken(env: NodeJS.ProcessEnv): boolean {
  return existsSync(resolveAgyOAuthTokenPath(env))
}

function stripAntigravitySessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(sanitized)) {
    if (/^ANTIGRAVITY_/i.test(key)) {
      delete sanitized[key]
    }
  }
  return sanitized
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function isAgyApiOrProxyMode(options: {
  readonly authMethodId?: string
  readonly env: NodeJS.ProcessEnv
  readonly settingsMeta?: { readonly modelProvider?: string; readonly hasGcpConfig?: boolean }
}): boolean {
  const auth = options.authMethodId?.trim().toLowerCase()
  if (auth && API_AUTH_METHODS.has(auth)) return true
  if (options.env.GEMINI_API_KEY?.trim()) return true
  if (isCustomProxyBaseUrl(options.env.GOOGLE_GEMINI_BASE_URL)) return true
  const provider = options.settingsMeta?.modelProvider?.trim().toLowerCase()
  if (provider && API_MODEL_PROVIDERS.has(provider)) return true
  if (options.settingsMeta?.hasGcpConfig === true) return true
  return false
}

function runAgyUsageCommand(options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<AgyCommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Antigravity quota probe aborted'),
      )
      return
    }
    const child = spawn(options.command, [...options.args], {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }, 500)
        killTimer.unref?.()
      }
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    child.once('close', () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    })

    const finish = (err: Error | undefined, result?: AgyCommandResult) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(result!)
    }

    const onAbort = () => {
      terminate()
      finish(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error('Antigravity quota probe aborted'),
      )
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, options.timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (err) => finish(err))
    child.on('close', (exitCode) => {
      if (timedOut) {
        finish(new Error(`agy usage timed out after ${options.timeoutMs}ms`))
        return
      }
      finish(undefined, { exitCode, stdout, stderr })
    })
  })
}

function buildStatusLineSettings(
  captureShPath: string,
  baseSettingsFile?: string,
): Record<string, unknown> {
  let base: Record<string, unknown> = {}
  if (baseSettingsFile && existsSync(baseSettingsFile)) {
    try {
      const parsed = asRecord(JSON.parse(readFileSync(baseSettingsFile, 'utf8')))
      if (parsed) base = { ...parsed }
    } catch {
      // Fall back to minimal settings if profile settings file is unreadable.
    }
  }
  return {
    ...base,
    statusLine: {
      type: 'command',
      command: captureShPath,
    },
  }
}

/**
 * Fallback quota collector for environments where headless `agy usage --json` exits with
 * `Eligibility check failed` while interactive `agy` still fetches full quota and emits it
 * through its documented `--settings` + `statusLine` command callback.
 */
export async function runAgyStatusLineFallback(
  options: AgyStatusLineFallbackOptions,
): Promise<Record<string, unknown> | undefined> {
  if (process.platform === 'win32') return undefined
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('Antigravity statusLine fallback aborted')
  }

  const findBinary = options.findBinary ?? findRunnableBinary
  const python3Bin = findBinary('python3', options.env)
  if (!python3Bin) return undefined

  const timeoutMs = options.timeoutMs ?? AGY_STATUSLINE_TIMEOUT_MS
  const killGraceMs = Math.max(50, options.killGraceMs ?? AGY_STATUSLINE_KILL_GRACE_MS)
  const innerTimeoutSec = Math.max(0.5, (timeoutMs - Math.min(2_000, timeoutMs * 0.2)) / 1000)
  const tmpDir = mkdtempSync(join(tmpdir(), 'wm-agy-quota-'))
  let removeScheduledOnClose = false

  const removeTmpDirSafe = () => {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // Best-effort temp cleanup.
    }
  }

  try {
    chmodSync(tmpDir, 0o700)
    const outFile = join(tmpDir, 'quota.json')
    const pidFile = join(tmpDir, 'agy.pid')
    const capturePy = join(tmpDir, 'capture.py')
    const captureSh = join(tmpDir, 'capture.sh')
    const settingsFile = join(tmpDir, 'settings.json')

    writeFileSync(capturePy, `${STATUSLINE_CAPTURE_PY}\n`, { encoding: 'utf8', mode: 0o600 })
    const wrapperScript = `#!/bin/sh\nexec ${shellSingleQuote(python3Bin)} ${shellSingleQuote(capturePy)} ${shellSingleQuote(outFile)}\n`
    writeFileSync(captureSh, wrapperScript, { encoding: 'utf8', mode: 0o700 })
    chmodSync(captureSh, 0o700)

    const mergedSettings = buildStatusLineSettings(captureSh, options.baseSettingsFile)
    writeFileSync(settingsFile, `${JSON.stringify(mergedSettings, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })

    const childEnv: NodeJS.ProcessEnv = {
      ...stripAntigravitySessionEnv(options.env),
      TERM: 'xterm-256color',
    }

    await new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(
          options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('Antigravity statusLine fallback aborted'),
        )
        return
      }
      const child = spawn(
        python3Bin,
        [
          '-c',
          STATUSLINE_PTY_LAUNCHER_PY,
          options.agyBinary,
          settingsFile,
          outFile,
          String(innerTimeoutSec),
          pidFile,
        ],
        {
          cwd: tmpDir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        },
      )
      removeScheduledOnClose = true

      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let trackedAgyPid: number | undefined
      let stderrCarry = ''

      const resolveTrackedAgyPid = (): number | undefined => {
        if (trackedAgyPid !== undefined && trackedAgyPid > 0) return trackedAgyPid
        try {
          if (!existsSync(pidFile)) return undefined
          const raw = readFileSync(pidFile, 'utf8').trim()
          const parsed = Number.parseInt(raw, 10)
          if (Number.isInteger(parsed) && parsed > 0) {
            trackedAgyPid = parsed
            return parsed
          }
        } catch {
          // Best-effort pidfile read during process cleanup.
        }
        return undefined
      }

      const killProcessGroupSafe = (pid: number | undefined, signal: NodeJS.Signals): void => {
        if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return
        try {
          process.kill(-pid, signal)
          return
        } catch {
          // Process group may already be gone; fall back to direct PID signal.
        }
        try {
          process.kill(pid, signal)
        } catch {
          // Process already exited.
        }
      }

      const terminate = () => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM')
          } catch {
            // Process already exited.
          }
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = undefined
            const agyPid = resolveTrackedAgyPid()
            killProcessGroupSafe(agyPid, 'SIGKILL')
            killProcessGroupSafe(child.pid, 'SIGKILL')
            try {
              child.kill('SIGKILL')
            } catch {
              // Process already exited.
            }
          }, killGraceMs)
          killTimer.unref?.()
        }
      }

      const cleanup = () => {
        clearTimeout(timeoutTimer)
        options.signal?.removeEventListener('abort', onAbort)
      }

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve()
      }

      const onAbort = () => {
        terminate()
        finish(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error('Antigravity statusLine fallback aborted'),
        )
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const timeoutTimer = setTimeout(() => {
        terminate()
      }, timeoutMs)
      timeoutTimer.unref?.()

      // Drain pipes continuously; parse inner agy PID marker from launcher stderr so SIGKILL
      // escalation can clean up its separate `start_new_session=True` process group.
      child.stdout?.resume()
      child.stderr?.on('data', (chunk: Buffer) => {
        if (trackedAgyPid !== undefined) return
        stderrCarry = (stderrCarry + chunk.toString('utf8')).slice(-256)
        const match = /__WORKMATE_AGY_PID__=(\d+)/.exec(stderrCarry)
        if (match?.[1]) {
          const parsed = Number.parseInt(match[1], 10)
          if (Number.isInteger(parsed) && parsed > 0) {
            trackedAgyPid = parsed
          }
        }
      })

      child.on('error', () => {
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = undefined
        }
        removeScheduledOnClose = false
        finish()
      })
      child.once('close', (_code, signal) => {
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = undefined
        }
        if (signal === 'SIGKILL') {
          killProcessGroupSafe(resolveTrackedAgyPid(), 'SIGKILL')
        }
        if (settled) {
          removeTmpDirSafe()
          return
        }
        finish()
      })
    })

    if (!existsSync(outFile)) return undefined
    try {
      return asRecord(JSON.parse(readFileSync(outFile, 'utf8')))
    } catch {
      return undefined
    }
  } finally {
    if (!removeScheduledOnClose || !options.signal?.aborted) {
      removeTmpDirSafe()
    }
  }
}

function parseJsonObjectFromStdout(rawStdout: string): Record<string, unknown> | undefined {
  const trimmed = rawStdout.trim()
  if (!trimmed) return undefined
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start === -1 || end <= start) return undefined
    try {
      return asRecord(JSON.parse(trimmed.slice(start, end + 1)))
    } catch {
      return undefined
    }
  }
}

function parseAgyBucket(
  rawBucket: unknown,
  idx: number,
  nowMs: number,
): RuntimeQuotaWindow | undefined {
  const bucket = asRecord(rawBucket)
  if (!bucket) return undefined

  const rawId = asNonEmptyString(bucket.id)
  const rawName = asNonEmptyString(bucket.name)
  const rawWindow = asNonEmptyString(bucket.window)
  const rawDesc = asNonEmptyString(bucket.description)
  const disabled = bucket.disabled === true

  const fallbackLabel = rawName ?? rawWindow ?? rawId ?? `窗口 ${idx + 1}`
  const primaryClassified = classifyWindowByHint([rawWindow, rawName, rawId], fallbackLabel)
  const classified =
    primaryClassified.kind !== 'other' || !rawDesc
      ? primaryClassified
      : classifyWindowByHint([rawDesc], fallbackLabel)

  let remainingPct: number | undefined
  if (!disabled) {
    const frac = asFiniteNumber(bucket.remaining_fraction ?? bucket.remainingFraction)
    const remPct = asFiniteNumber(bucket.remaining_percentage ?? bucket.remainingPercentage)
    const usedPct = asFiniteNumber(bucket.used_percentage ?? bucket.usedPercentage)
    if (frac !== undefined) {
      remainingPct = clampPct(frac <= 1 ? frac * 100 : frac)
    } else if (remPct !== undefined) {
      remainingPct = clampPct(remPct)
    } else if (usedPct !== undefined) {
      remainingPct = clampPct(100 - usedPct)
    }
  }

  let resetsAtMs = parseTimestampMs(bucket.reset_time ?? bucket.resetTime ?? bucket.resets_at)
  if (resetsAtMs === undefined) {
    const resetInSec = asFiniteNumber(bucket.reset_in_seconds ?? bucket.resetInSeconds)
    if (resetInSec !== undefined && resetInSec > 0) {
      resetsAtMs = Math.round(nowMs + resetInSec * 1000)
    }
  }

  const remainingAmount = asFiniteNumber(bucket.remaining_amount ?? bucket.remainingAmount)
  const limitAmount = asFiniteNumber(bucket.limit_amount ?? bucket.limitAmount)

  if (!disabled && remainingPct === undefined && remainingAmount === undefined) {
    return undefined
  }

  return {
    id: rawId || `${classified.kind}_${idx}`,
    kind: classified.kind,
    label: classified.label,
    ...(remainingPct !== undefined ? { remainingPct } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(limitAmount !== undefined ? { limitAmount } : {}),
    ...(disabled ? { disabled: true } : {}),
  }
}

function cleanAgyGroupDescription(raw: unknown): string | undefined {
  const str = asNonEmptyString(raw)
  if (!str) return undefined
  const stripped = stripPiiText(str.replace(/^Models within this group:\s*/i, ''))
  return stripped || undefined
}

interface AgyQuotaEnvelope {
  readonly rawGroups?: readonly unknown[]
  readonly metadataLayers: readonly Record<string, unknown>[]
}

function appendUniqueRecord(
  target: Record<string, unknown>[],
  rec: Record<string, unknown> | undefined,
): void {
  if (rec && !target.includes(rec)) {
    target.push(rec)
  }
}

function resolveAgyQuotaEnvelope(root: Record<string, unknown>): AgyQuotaEnvelope {
  const rootQuota = asRecord(root.quota)
  const commandData = asRecord(asRecord(root.command)?.data)
  const commandDataQuota = asRecord(commandData?.quota)
  const dataRec = asRecord(root.data)
  const dataQuota = asRecord(dataRec?.quota)

  const groupCandidates = [
    rootQuota,
    commandDataQuota,
    commandData,
    dataQuota,
    dataRec,
    root,
  ]
  const groupsContainer = groupCandidates.find(
    (candidate): candidate is Record<string, unknown> =>
      candidate !== undefined && Array.isArray(candidate.groups),
  )
  const quotaObj =
    groupsContainer ?? rootQuota ?? commandDataQuota ?? commandData ?? dataQuota ?? dataRec ?? root

  const metadataLayers: Record<string, unknown>[] = []
  appendUniqueRecord(metadataLayers, root)
  appendUniqueRecord(metadataLayers, commandData)
  appendUniqueRecord(metadataLayers, dataRec)
  appendUniqueRecord(metadataLayers, quotaObj)
  appendUniqueRecord(metadataLayers, rootQuota)
  appendUniqueRecord(metadataLayers, commandDataQuota)
  appendUniqueRecord(metadataLayers, dataQuota)

  return {
    ...(groupsContainer ? { rawGroups: groupsContainer.groups as readonly unknown[] } : {}),
    metadataLayers,
  }
}

function extractErrorMessage(raw: unknown): string | undefined {
  const direct = asNonEmptyString(raw)
  if (direct) return direct
  const rec = asRecord(raw)
  if (!rec) return undefined
  return (
    asNonEmptyString(rec.message) ??
    asNonEmptyString(rec.error) ??
    asNonEmptyString(rec.detail) ??
    asNonEmptyString(rec.description) ??
    asNonEmptyString(rec.reason) ??
    asNonEmptyString(rec.code)
  )
}

function extractAgyEnvelopeError(
  root: Record<string, unknown>,
  stderr = '',
): string | undefined {
  const commandRec = asRecord(root.command)
  const commandData = asRecord(commandRec?.data)
  const dataRec = asRecord(root.data)
  const errorLayers = [root, commandRec, commandData, dataRec].filter(
    (layer): layer is Record<string, unknown> => layer !== undefined,
  )

  for (const layer of errorLayers) {
    const errMsg = extractErrorMessage(layer.error)
    if (errMsg) return errMsg
  }

  const envelopeLayers = [root, commandRec].filter(
    (layer): layer is Record<string, unknown> => layer !== undefined,
  )
  for (const layer of envelopeLayers) {
    const status = asNonEmptyString(layer.status)
    if (!status || AGY_SUCCESS_STATUSES.has(status.toLowerCase())) continue
    for (const msgLayer of errorLayers) {
      const detail =
        asNonEmptyString(msgLayer.message) ??
        asNonEmptyString(msgLayer.detail) ??
        asNonEmptyString(msgLayer.response)
      if (detail) return detail
    }
    return asNonEmptyString(stderr) ?? status
  }

  return undefined
}

function extractAgyPlanAndCredits(
  layers: readonly Record<string, unknown>[],
): {
  readonly planName?: string
  readonly credits?: RuntimeSubscriptionQuotaCredits
} {
  let planName: string | undefined
  let balance: string | undefined
  let unlimited = false

  for (const layer of layers) {
    const creditsRec = asRecord(layer.credits)
    if (!creditsRec) continue
    planName ??= normalizePlanName(creditsRec.plan_name) ?? normalizePlanName(creditsRec.planName)
    balance ??= formatCreditBalance(
      creditsRec.remaining_credits ?? creditsRec.remainingCredits ?? creditsRec.balance,
    )
    if (creditsRec.unlimited === true) unlimited = true
  }

  if (!planName) {
    for (const layer of layers) {
      const accountRec = asRecord(layer.account)
      if (!accountRec) continue
      planName =
        normalizePlanName(accountRec.plan_name) ??
        normalizePlanName(accountRec.planName) ??
        normalizePlanName(accountRec.plan)
      if (planName) break
    }
  }

  if (!planName) {
    for (const layer of layers) {
      planName = normalizePlanName(layer.plan_name) ?? normalizePlanName(layer.planName)
      if (planName) break
    }
  }

  const credits =
    balance !== undefined || unlimited
      ? {
          ...(balance !== undefined ? { balance } : {}),
          ...(unlimited ? { unlimited: true } : {}),
        }
      : undefined

  return {
    ...(planName ? { planName } : {}),
    ...(credits ? { credits } : {}),
  }
}

function extractAgyAccountFingerprint(
  layers: readonly Record<string, unknown>[],
  fallbackAccountKey?: string,
): string | undefined {
  let rawAccountKey: string | undefined
  for (const layer of layers) {
    const accountRec = asRecord(layer.account)
    if (!accountRec) continue
    rawAccountKey =
      asNonEmptyString(accountRec.id) ??
      asNonEmptyString(accountRec.account_id) ??
      asNonEmptyString(accountRec.accountId) ??
      asNonEmptyString(accountRec.email)
    if (rawAccountKey) break
  }
  if (!rawAccountKey) {
    for (const layer of layers) {
      rawAccountKey = asNonEmptyString(layer.email)
      if (rawAccountKey) break
    }
  }
  rawAccountKey ??= fallbackAccountKey
  return rawAccountKey ? computeAccountFingerprint('agy', rawAccountKey) : undefined
}

export function parseAgyQuotaJson(
  rawPayload: unknown,
  options: { readonly nowMs?: number; readonly fallbackAccountKey?: string } = {},
): RuntimeQuotaProbeOutcome | undefined {
  const nowMs = options.nowMs ?? Date.now()
  const root = asRecord(rawPayload)
  if (!root) return undefined

  const { rawGroups, metadataLayers } = resolveAgyQuotaEnvelope(root)
  const groupList = rawGroups ?? []
  const groups: RuntimeQuotaGroup[] = []

  for (let gIdx = 0; gIdx < groupList.length; gIdx += 1) {
    const groupRec = asRecord(groupList[gIdx])
    if (!groupRec) continue
    const rawBuckets = Array.isArray(groupRec.buckets)
      ? groupRec.buckets
      : Array.isArray(groupRec.windows)
        ? groupRec.windows
        : []
    const windows: RuntimeQuotaWindow[] = []
    for (let bIdx = 0; bIdx < rawBuckets.length; bIdx += 1) {
      const parsed = parseAgyBucket(rawBuckets[bIdx], bIdx, nowMs)
      if (parsed) windows.push(parsed)
    }
    if (windows.length === 0) continue

    const rawName = asNonEmptyString(groupRec.name) ?? ''
    const cleanName = stripPiiText(rawName)
    const description = cleanAgyGroupDescription(groupRec.description)
    groups.push({
      id:
        asNonEmptyString(groupRec.id) ??
        (cleanName ? cleanName.toLowerCase().replace(/\s+/g, '-') : `group-${gIdx}`),
      name: cleanName,
      ...(description ? { description } : {}),
      windows: sortQuotaWindows(windows),
    })
  }

  const { planName, credits } = extractAgyPlanAndCredits(metadataLayers)
  if (groups.length === 0 && !credits) {
    return undefined
  }

  const accountFingerprint = extractAgyAccountFingerprint(
    metadataLayers,
    options.fallbackAccountKey,
  )

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    ...(credits ? { credits } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
}

function classifyStatusLineBucketGroup(bucketKey: string): {
  readonly id: string
  readonly name: string
  readonly rank: number
} {
  const trimmed = bucketKey.trim()
  const prefix = trimmed.replace(WINDOW_SUFFIX_RE, '').trim() || trimmed
  const lower = prefix.toLowerCase()

  if (lower === 'gemini' || lower.startsWith('gemini-') || lower.startsWith('gemini_')) {
    return { id: 'gemini', name: 'Gemini Models', rank: 0 }
  }
  if (
    lower === '3p' ||
    lower.startsWith('3p-') ||
    lower.startsWith('3p_') ||
    lower.startsWith('third') ||
    lower.startsWith('claude') ||
    lower.startsWith('gpt')
  ) {
    return { id: 'claude-and-gpt', name: 'Claude & GPT Models', rank: 1 }
  }

  const clean = stripPiiText(prefix).replace(/[-_]+/g, ' ').trim()
  const displayName = clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : 'Models'
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other'
  return { id: slug, name: displayName, rank: 2 }
}

/**
 * Parse structured JSON pushed to Antigravity's `--settings` `statusLine` command callback,
 * grouping bucket keys (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`, ...) into
 * normalized quota groups with zero PII leakage.
 */
export function parseAgyStatusLineJson(
  rawPayload: unknown,
  options: { readonly nowMs?: number; readonly fallbackAccountKey?: string } = {},
): RuntimeQuotaProbeOutcome | undefined {
  const nowMs = options.nowMs ?? Date.now()
  const root = asRecord(rawPayload)
  if (!root) return undefined

  const quotaRec = asRecord(root.quota)
  if (!quotaRec) return undefined
  if (Array.isArray(quotaRec.groups)) {
    return parseAgyQuotaJson(rawPayload, options)
  }

  const bucketsByGroup = new Map<
    string,
    { readonly id: string; readonly name: string; readonly rank: number; readonly windows: RuntimeQuotaWindow[] }
  >()
  let idx = 0
  for (const [bucketKey, rawBucket] of Object.entries(quotaRec)) {
    const bucketRec = asRecord(rawBucket)
    if (!bucketRec) continue
    const parsed = parseAgyBucket(
      {
        ...bucketRec,
        id: asNonEmptyString(bucketRec.id) ?? bucketKey,
        name: asNonEmptyString(bucketRec.name) ?? bucketKey,
      },
      idx,
      nowMs,
    )
    idx += 1
    if (!parsed) continue

    const groupMeta = classifyStatusLineBucketGroup(bucketKey)
    let entry = bucketsByGroup.get(groupMeta.id)
    if (!entry) {
      entry = { ...groupMeta, windows: [] }
      bucketsByGroup.set(groupMeta.id, entry)
    }
    entry.windows.push(parsed)
  }

  const groups: RuntimeQuotaGroup[] = [...bucketsByGroup.values()]
    .sort((a, b) => a.rank - b.rank)
    .map((g) => ({
      id: g.id,
      name: g.name,
      windows: sortQuotaWindows(g.windows),
    }))

  const layers = [root, quotaRec]
  const { planName, credits } = extractAgyPlanAndCredits(layers)
  if (groups.length === 0 && !credits) {
    return undefined
  }

  const accountFingerprint = extractAgyAccountFingerprint(layers, options.fallbackAccountKey)

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    ...(credits ? { credits } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
}

interface AgyFailureContext {
  readonly binary: string
  readonly env: NodeJS.ProcessEnv
  readonly expandedConfigFile?: string
  readonly oauthTokenPath: string
  readonly signal?: AbortSignal
  readonly findBinary: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly hasOAuthToken: (env: NodeJS.ProcessEnv) => boolean
  readonly runStatusLineFallback: AgyStatusLineFallbackRunner
  readonly now: () => number
}

async function handleAgyProbeFailure(
  ctx: AgyFailureContext,
  combinedErr: string,
  displayErr: string,
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  if (UNAUTHENTICATED_RE.test(combinedErr) || !ctx.hasOAuthToken(ctx.env)) {
    return undefined
  }
  if (ELIGIBILITY_FAILED_RE.test(combinedErr)) {
    const fallbackJson = await ctx
      .runStatusLineFallback({
        agyBinary: ctx.binary,
        env: ctx.env,
        ...(ctx.expandedConfigFile ? { baseSettingsFile: ctx.expandedConfigFile } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        findBinary: ctx.findBinary,
      })
      .catch((fallbackErr) => {
        if (ctx.signal?.aborted) throw fallbackErr
        return undefined
      })
    if (fallbackJson) {
      const parsedFallback = parseAgyStatusLineJson(fallbackJson, {
        nowMs: ctx.now(),
        fallbackAccountKey: ctx.oauthTokenPath,
      })
      if (parsedFallback) return parsedFallback
    }
  }
  return {
    status: 'error',
    error: sanitizeQuotaError(displayErr),
    fetchedAtMs: ctx.now(),
  }
}

async function interpretAgyCommandResult(
  res: AgyCommandResult,
  failureCtx: AgyFailureContext,
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  const combinedErr = `${res.stderr}\n${res.stdout}`.trim()
  if (res.exitCode !== 0) {
    const parsedErrJson = parseJsonObjectFromStdout(res.stdout)
    const envelopeErr = parsedErrJson
      ? extractAgyEnvelopeError(parsedErrJson, res.stderr)
      : undefined
    const displayErr =
      res.stderr.trim() || envelopeErr || res.stdout.trim() || `exit ${res.exitCode}`
    return await handleAgyProbeFailure(failureCtx, combinedErr, displayErr)
  }

  const parsedJson = parseJsonObjectFromStdout(res.stdout)
  if (!parsedJson) {
    if (UNAUTHENTICATED_RE.test(combinedErr) || !failureCtx.hasOAuthToken(failureCtx.env)) {
      return undefined
    }
    if (ELIGIBILITY_FAILED_RE.test(combinedErr)) {
      return await handleAgyProbeFailure(failureCtx, combinedErr, combinedErr)
    }
    return {
      status: 'error',
      error: AGY_PARSE_ERROR_MESSAGE,
      fetchedAtMs: failureCtx.now(),
    }
  }

  const envelopeErr = extractAgyEnvelopeError(parsedJson, res.stderr)
  if (envelopeErr) {
    const errCombined = [res.stderr, envelopeErr].filter(Boolean).join('\n').trim()
    return await handleAgyProbeFailure(failureCtx, errCombined, envelopeErr)
  }

  const parsed = parseAgyQuotaJson(parsedJson, {
    nowMs: failureCtx.now(),
    fallbackAccountKey: failureCtx.oauthTokenPath,
  })
  if (parsed) return parsed

  const { rawGroups } = resolveAgyQuotaEnvelope(parsedJson)
  const isRecognizedEmpty = Array.isArray(rawGroups) && rawGroups.length === 0
  if (isRecognizedEmpty || !failureCtx.hasOAuthToken(failureCtx.env)) {
    return undefined
  }
  return {
    status: 'error',
    error: AGY_PARSE_ERROR_MESSAGE,
    fetchedAtMs: failureCtx.now(),
  }
}

export async function probeAgySubscriptionQuota(
  spec: ExternalRuntimeSpec,
  profile?: ExternalRuntimeProfile,
  options: { readonly signal?: AbortSignal } = {},
  deps: AgyQuotaProbeDeps = {},
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  const now = deps.now ?? Date.now
  const findBinary = deps.findBinary ?? findRunnableBinary
  const hasOAuthToken = deps.hasOAuthToken ?? defaultHasAgyOAuthToken
  const runCommand = deps.runCommand ?? runAgyUsageCommand
  const runStatusLineFallback = deps.runStatusLineFallback ?? runAgyStatusLineFallback

  let plan: ReturnType<typeof resolveRuntimeLaunchPlan>
  try {
    plan = resolveRuntimeLaunchPlan(spec, profile)
  } catch {
    return undefined
  }

  const expandedConfigFile = profile?.configFile ? expandUserPath(profile.configFile) : undefined
  const settingsPath =
    expandedConfigFile ??
    join(resolveAgyUserHome(plan.env), '.gemini', 'antigravity-cli', 'settings.json')
  const settingsMeta = readAgySettingsFile(settingsPath)

  if (
    isAgyApiOrProxyMode({
      ...(plan.authMethodId ? { authMethodId: plan.authMethodId } : {}),
      env: plan.env,
      settingsMeta,
    })
  ) {
    return undefined
  }

  const binary = findBinary(plan.command, plan.env)
  if (!binary) return undefined

  const oauthTokenPath = resolveAgyOAuthTokenPath(plan.env)
  const cmdArgs =
    expandedConfigFile && profile?.argsMode !== 'replace'
      ? ['--settings', expandedConfigFile, 'usage', '--json']
      : ['usage', '--json']
  const failureCtx: AgyFailureContext = {
    binary,
    env: plan.env,
    ...(expandedConfigFile ? { expandedConfigFile } : {}),
    oauthTokenPath,
    ...(options.signal ? { signal: options.signal } : {}),
    findBinary,
    hasOAuthToken,
    runStatusLineFallback,
    now,
  }

  try {
    const res = await runCommand({
      command: binary,
      args: cmdArgs,
      env: stripAntigravitySessionEnv(plan.env),
      timeoutMs: AGY_QUOTA_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return await interpretAgyCommandResult(res, failureCtx)
  } catch (err) {
    if (options.signal?.aborted) throw err
    const message = err instanceof Error ? err.message : String(err)
    if (UNAUTHENTICATED_RE.test(message) || !hasOAuthToken(plan.env)) {
      return undefined
    }
    return {
      status: 'error',
      error: sanitizeQuotaError(err),
      fetchedAtMs: now(),
    }
  }
}
