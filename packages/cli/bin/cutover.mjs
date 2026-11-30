/**
 * Seamless DSH (`dsh-lark-bridge`) -> WorkMate cutover coordinator.
 *
 * Designed to execute in a detached process that survives stopping the legacy
 * DSH host. Performs:
 *  1. Discover legacy LaunchAgent plist (macOS) or live PID + preserve host & port
 *  2. Gracefully drain active turns via legacy operator endpoint
 *  3. Unload/stop legacy service and wait for clean exit
 *  4. Snapshot & migrate full state (SQLite VACUUM INTO, sessions, storages,
 *     external-agents, credentials, cordis.patch.yml, e2e-meta.json)
 *  5. Install & boot WorkMate LaunchAgent (or background daemon) on the same host & port
 *  6. Verify HTTP 200 + SQLite health + enabled bots connected; rollback automatically on failure
 *  7. Clean up legacy LaunchAgent plist, legacy `lark-bridge` CLI, and legacy `lark-bridge` skill
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function expandHome(raw) {
  return resolve(String(raw || '').trim().replace(/^~(?=\/|$)/, homedir()))
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function unescapeXml(value) {
  return String(value)
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

const MANAGED_LAUNCHAGENT_ENV_KEYS = new Set([
  'WORKMATE_HOME',
  'DSH_HOME',
  'HOME',
  'LANG',
  'PATH',
  'WORKMATE_ENDPOINT_FILE',
  'LARK_BRIDGE_ENDPOINT_FILE',
])

function resolveSourceDataDir(sourceHome) {
  const larkDir = join(sourceHome, 'lark-bridge')
  if (existsSync(larkDir)) return larkDir
  const workmateDir = join(sourceHome, 'workmate')
  if (existsSync(workmateDir)) return workmateDir
  return larkDir
}

/**
 * Parse key fields from a macOS LaunchAgent plist XML (`Label`, `DSH_HOME`, `--host`, `--port`, `EnvironmentVariables`).
 */
export function parseDshLaunchAgentPlist(xml) {
  const labelMatch = xml.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/)
  const dshHomeMatch = xml.match(/<key>DSH_HOME<\/key>\s*<string>([^<]+)<\/string>/)
  const workmateHomeMatch = xml.match(/<key>WORKMATE_HOME<\/key>\s*<string>([^<]+)<\/string>/)
  const progArgsMatch = xml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)
  const args = progArgsMatch
    ? [...progArgsMatch[1].matchAll(/<string>([^<]+)<\/string>/g)].map((m) => unescapeXml(m[1]))
    : []
  let host
  let port
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--host' && args[i + 1]) host = args[++i]
    else if (args[i] === '--port' && args[i + 1]) port = Number(args[++i])
  }
  const envDictMatch = xml.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)
  const envVars = {}
  if (envDictMatch) {
    for (const pair of envDictMatch[1].matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
      const key = unescapeXml(pair[1]).trim()
      if (key) envVars[key] = unescapeXml(pair[2])
    }
  }
  const pathMatch = xml.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/)
  return {
    label: labelMatch?.[1] ? unescapeXml(labelMatch[1]).trim() : undefined,
    dshHome:
      (dshHomeMatch?.[1] ? unescapeXml(dshHomeMatch[1]).trim() : undefined) ||
      (workmateHomeMatch?.[1] ? unescapeXml(workmateHomeMatch[1]).trim() : undefined),
    host,
    port: Number.isFinite(port) && port > 0 ? port : undefined,
    envPath: envVars.PATH?.trim() || (pathMatch?.[1] ? unescapeXml(pathMatch[1]).trim() : undefined),
    envVars,
    args,
  }
}

/**
 * Scan `~/Library/LaunchAgents/*.plist` for a legacy DSH web LaunchAgent bound to `sourceHome`.
 */
export function findLegacyLaunchAgent(sourceHome, explicitLabel, launchAgentsDir) {
  const dir = launchAgentsDir ?? join(homedir(), 'Library', 'LaunchAgents')
  if (!existsSync(dir)) return null
  const resolvedSource = resolve(sourceHome)

  if (explicitLabel) {
    const plistPath = join(dir, `${explicitLabel}.plist`)
    if (existsSync(plistPath)) {
      const parsed = parseDshLaunchAgentPlist(readFileSync(plistPath, 'utf8'))
      return { plistPath, ...parsed, label: parsed.label || explicitLabel }
    }
    return null
  }

  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.plist')) continue
    const plistPath = join(dir, entry)
    try {
      const xml = readFileSync(plistPath, 'utf8')
      const parsed = parseDshLaunchAgentPlist(xml)
      const looksLikeDsh =
        /dsh-web/i.test(entry) ||
        parsed.args.some((arg) => /(?:^|[\\/])dsh(?:\.cmd)?$/i.test(arg))
      if (looksLikeDsh && parsed.dshHome && resolve(parsed.dshHome) === resolvedSource) {
        return { plistPath, ...parsed, label: parsed.label || entry.replace(/\.plist$/, '') }
      }
    } catch {
      // Ignore unreadable plist files.
    }
  }
  return null
}

/**
 * Derive default WorkMate LaunchAgent label from legacy DSH label.
 */
export function deriveWorkmateLabel(oldLabel, targetHome) {
  if (oldLabel) {
    if (oldLabel.includes('dsh-web')) {
      return oldLabel.replace('dsh-web', 'workmate')
    }
    return `${oldLabel}.workmate`
  }
  const base = basename(targetHome).replace(/^\.+/, '')
  return base === 'workmate' ? 'com.harryzhz.workmate' : `com.harryzhz.${base}`
}

export function renderWorkmateLaunchAgentPlist(options) {
  const {
    label,
    kernelBin,
    workmateHome,
    host,
    port,
    basePathEnv,
    extraEnvVars,
    nodeBinDir: explicitNodeBinDir,
  } = options

  const workmateBinDir = join(workmateHome, 'workmate', 'bin')
  const localBin = join(homedir(), '.local', 'bin')
  const nodeBinDir = explicitNodeBinDir || dirname(process.execPath)
  const fallbackPath = [
    workmateBinDir,
    nodeBinDir,
    localBin,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].join(':')

  const filteredBasePath = basePathEnv
    ? basePathEnv
        .split(':')
        .filter((part) => part && !part.endsWith('/lark-bridge/bin'))
        .join(':')
    : fallbackPath
  // Keep `nodeBinDir` ahead of `~/.local/bin` so `#!/usr/bin/env node` resolves the verified Node runtime.
  const combinedPath = [
    ...new Set([workmateBinDir, nodeBinDir, localBin, ...filteredBasePath.split(':')].filter(Boolean)),
  ].join(':')

  const preservedEnvLines = []
  if (extraEnvVars && typeof extraEnvVars === 'object') {
    for (const [key, value] of Object.entries(extraEnvVars)) {
      if (!key || MANAGED_LAUNCHAGENT_ENV_KEYS.has(key) || typeof value !== 'string') continue
      preservedEnvLines.push(`    <key>${escapeXml(key)}</key>`)
      preservedEnvLines.push(`    <string>${escapeXml(value)}</string>`)
    }
  }

  const logsDir = join(workmateHome, 'logs')
  const stdoutLog = join(logsDir, 'workmate.stdout.log')
  const stderrLog = join(logsDir, 'workmate.stderr.log')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(kernelBin)}</string>
    <string>--profile</string>
    <string>web</string>
    <string>--no-open</string>
    <string>--host</string>
    <string>${escapeXml(host)}</string>
    <string>--port</string>
    <string>${escapeXml(String(port))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WORKMATE_HOME</key>
    <string>${escapeXml(workmateHome)}</string>
    <key>DSH_HOME</key>
    <string>${escapeXml(workmateHome)}</string>
    <key>HOME</key>
    <string>${escapeXml(homedir())}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
    <key>PATH</key>
    <string>${escapeXml(combinedPath)}</string>${preservedEnvLines.length > 0 ? `\n${preservedEnvLines.join('\n')}` : ''}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
</dict>
</plist>
`
}

async function drainLegacyService(sourceHome, timeoutMs, log) {
  const dataDir = resolveSourceDataDir(sourceHome)
  const epFile = join(dataDir, 'cli-endpoint.json')
  const opFile = join(dataDir, 'operator-token')
  if (!existsSync(epFile) || !existsSync(opFile)) {
    log('未检测到旧服务 endpoint/operator-token，跳过在线排空。')
    return
  }
  let ep
  let opToken
  try {
    ep = JSON.parse(readFileSync(epFile, 'utf8'))
    opToken = readFileSync(opFile, 'utf8').trim()
  } catch {
    return
  }
  if (!ep?.apiBaseUrl || !opToken) return

  const headers = {
    'content-type': 'application/json',
    'x-lark-bridge-operator': opToken,
    'x-workmate-operator': opToken,
  }
  try {
    const drainRes = await fetch(`${ep.apiBaseUrl}/lifecycle/drain`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'workmate-cutover' }),
      signal: AbortSignal.timeout(5000),
    })
    if (!drainRes.ok) {
      log(`旧服务排空接口返回 HTTP ${drainRes.status}，继续切换。`)
      return
    }
    log('已通知旧服务进入排空模式，等待在途任务结束…')
  } catch {
    log('旧服务当前不可达，跳过在线排空。')
    return
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const stRes = await fetch(`${ep.apiBaseUrl}/lifecycle/status`, {
        headers,
        signal: AbortSignal.timeout(3000),
      })
      if (stRes.ok) {
        const st = await stRes.json()
        if ((st?.totalInFlight ?? 0) === 0) {
          log('旧服务在途任务已全部排空。')
          return
        }
      }
    } catch {
      return
    }
    await sleep(1000)
  }
  log(`排空等待达到上限（${Math.round(timeoutMs / 1000)}s），继续停机切换。`)
}

function readLockPid(dataDir) {
  const lockFile = join(dataDir, 'bridge.lock')
  if (!existsSync(lockFile)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8'))
    return Number.isInteger(parsed?.pid) ? parsed.pid : undefined
  } catch {
    return undefined
  }
}

async function waitForPidExit(pid, timeoutMs) {
  if (!pid || !isPidAlive(pid)) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await sleep(250)
  }
  return !isPidAlive(pid)
}

async function stopLegacyProcess(sourceHome, legacyAgent, log) {
  const oldPid = readLockPid(resolveSourceDataDir(sourceHome))
  if (process.platform === 'darwin' && legacyAgent?.plistPath) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    log(`正在卸载旧 LaunchAgent: ${legacyAgent.label}`)
    spawnSync('launchctl', ['bootout', `gui/${uid}`, legacyAgent.plistPath], { stdio: 'ignore' })
    spawnSync('launchctl', ['bootout', `gui/${uid}/${legacyAgent.label}`], { stdio: 'ignore' })
  }
  if (oldPid && isPidAlive(oldPid)) {
    const exited = await waitForPidExit(oldPid, 8000)
    if (!exited) {
      log(`向旧进程 PID ${oldPid} 发送 SIGTERM…`)
      try {
        process.kill(oldPid, 'SIGTERM')
      } catch {
        // Already exited.
      }
      const exitedAfterTerm = await waitForPidExit(oldPid, 8000)
      if (!exitedAfterTerm) {
        log(`旧进程 PID ${oldPid} 未响应 SIGTERM，发送 SIGKILL。`)
        try {
          process.kill(oldPid, 'SIGKILL')
        } catch {
          // Ignore.
        }
        await waitForPidExit(oldPid, 3000)
      }
    }
  }
  // Brief pause for socket release.
  await sleep(600)
}

function getNewEndpoint(targetHome) {
  const epFile = join(targetHome, 'workmate', 'cli-endpoint.json')
  if (!existsSync(epFile)) return null
  try {
    return JSON.parse(readFileSync(epFile, 'utf8'))
  } catch {
    return null
  }
}

async function probeLegacyServiceBaseline(sourceHome) {
  const dataDir = resolveSourceDataDir(sourceHome)
  const epFile = join(dataDir, 'cli-endpoint.json')
  if (!existsSync(epFile)) return {}
  let ep
  try {
    ep = JSON.parse(readFileSync(epFile, 'utf8'))
  } catch {
    return {}
  }

  let host
  let port
  const rawBase = typeof ep?.publicBaseUrl === 'string' && ep.publicBaseUrl ? ep.publicBaseUrl : ep?.apiBaseUrl
  if (rawBase) {
    try {
      const parsed = new URL(rawBase)
      host = parsed.hostname
      const parsedPort = Number(parsed.port)
      if (Number.isFinite(parsedPort) && parsedPort > 0) port = parsedPort
    } catch {
      // Ignore malformed URL.
    }
  }

  let connectedBotIds
  if (ep?.apiBaseUrl && ep?.token) {
    try {
      const res = await fetch(`${ep.apiBaseUrl}/diagnostics`, {
        headers: { authorization: `Bearer ${ep.token}` },
        signal: AbortSignal.timeout(4000),
      })
      if (res.ok) {
        const diag = await res.json()
        const bots = Array.isArray(diag?.bots) ? diag.bots : []
        connectedBotIds = bots
          .filter((b) => b && b.enabled !== false && b.connected === true && typeof b.botId === 'string')
          .map((b) => b.botId)
      }
    } catch {
      // Legacy service may already be stopped.
    }
  }

  return {
    ...(host ? { host } : {}),
    ...(port ? { port } : {}),
    ...(connectedBotIds !== undefined ? { connectedBotIds } : {}),
  }
}

export function evaluateDiagnosticsHealth(diag, options = {}) {
  const expectedConnectedBotIds = Array.isArray(options.expectedConnectedBotIds)
    ? options.expectedConnectedBotIds
    : undefined
  const storageIntegrityOk = diag?.storage?.integrity?.ok !== false
  const topLevelOk = diag?.ok !== false
  const sqliteOk = topLevelOk && storageIntegrityOk
  const bots = Array.isArray(diag?.bots) ? diag.bots : []
  const enabledBots = bots.filter((b) => b && b.enabled !== false)
  const requiredBots =
    expectedConnectedBotIds !== undefined
      ? enabledBots.filter((b) => expectedConnectedBotIds.includes(b.botId))
      : enabledBots
  const connectedRequiredCount = requiredBots.filter((b) => b.connected === true).length
  const allRequiredConnected = connectedRequiredCount === requiredBots.length
  return {
    ok: sqliteOk && allRequiredConnected,
    sqliteOk,
    totalBots: bots.length,
    enabledCount: enabledBots.length,
    requiredCount: requiredBots.length,
    connectedRequiredCount,
    connectedEnabledCount: enabledBots.filter((b) => b.connected === true).length,
    reason: !sqliteOk
      ? 'SQLite 完整性或服务健康检查未通过'
      : allRequiredConnected
        ? undefined
        : `等待数字伙伴重连（已连 ${connectedRequiredCount}/${requiredBots.length}）`,
  }
}

async function waitForWorkmateHealthy(
  targetHome,
  expectedHost,
  expectedPort,
  timeoutMs,
  log,
  options = {},
) {
  const startedAtMs = typeof options.startedAtMs === 'number' ? options.startedAtMs : 0
  const expectedConnectedBotIds = options.expectedConnectedBotIds
  const deadline = Date.now() + timeoutMs
  let lastReason = '尚未生成 cli-endpoint.json'
  while (Date.now() < deadline) {
    const ep = getNewEndpoint(targetHome)
    if (ep?.apiBaseUrl && ep?.token) {
      const updatedAt = typeof ep.updatedAtMs === 'number' ? ep.updatedAtMs : undefined
      if (startedAtMs > 0 && updatedAt !== undefined && updatedAt < startedAtMs) {
        lastReason = '等待新实例刷新 cli-endpoint.json'
        await sleep(500)
        continue
      }
      if (expectedPort) {
        try {
          const epPort = Number(new URL(ep.apiBaseUrl).port)
          if (Number.isFinite(epPort) && epPort > 0 && epPort !== Number(expectedPort)) {
            lastReason = `等待端口对齐（当前 ${epPort}，期望 ${expectedPort}）`
            await sleep(500)
            continue
          }
        } catch {
          // Ignore malformed URL.
        }
      }
      try {
        const res = await fetch(`${ep.apiBaseUrl}/diagnostics`, {
          headers: { authorization: `Bearer ${ep.token}` },
          signal: AbortSignal.timeout(4000),
        })
        if (res.ok) {
          const diag = await res.json()
          const evalRes = evaluateDiagnosticsHealth(diag, { expectedConnectedBotIds })
          if (evalRes.ok) {
            log(
              `WorkMate 健康自检通过（http://${expectedHost}:${expectedPort}，在线数字伙伴 ${evalRes.connectedEnabledCount}/${evalRes.totalBots}）。`,
            )
            return { ok: true, diagnostics: diag, endpoint: ep }
          }
          lastReason = evalRes.reason || '健康自检未通过'
        } else {
          lastReason = `diagnostics HTTP ${res.status}`
        }
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err)
      }
    }
    await sleep(1000)
  }
  return { ok: false, reason: lastReason }
}

export function cleanupLegacyGlobalArtifacts(options = {}) {
  const homeDir = options.homeDir ?? homedir()
  const removed = []

  const legacyCliPaths = [
    join(homeDir, '.local', 'bin', 'lark-bridge'),
    join(homeDir, '.local', 'bin', 'lark-bridge.cmd'),
  ]
  for (const p of legacyCliPaths) {
    if (existsSync(p)) {
      rmSync(p, { force: true })
      removed.push(p)
    }
  }

  const legacySkillDirs = [
    join(homeDir, '.agents', 'skills', 'lark-bridge'),
    join(homeDir, '.claude', 'skills', 'lark-bridge'),
    join(homeDir, '.codex', 'skills', 'lark-bridge'),
  ]
  for (const dir of legacySkillDirs) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
      removed.push(dir)
    }
  }

  return removed
}

function migrateOptionalE2eMeta(sourceHome, targetHome, newLabel, newPort, newHost) {
  const srcMeta = join(sourceHome, 'e2e-meta.json')
  if (!existsSync(srcMeta)) return false
  try {
    const parsed = JSON.parse(readFileSync(srcMeta, 'utf8'))
    const updated = {
      ...parsed,
      ...(newLabel ? { launchdLabel: newLabel } : {}),
      ...(newHost ? { e2eHost: newHost } : {}),
      ...(newPort ? { e2ePort: Number(newPort), e2eUrl: `http://${newHost || parsed.e2eHost}:${newPort}` } : {}),
    }
    const dstMeta = join(targetHome, 'e2e-meta.json')
    writeFileSync(dstMeta, `${JSON.stringify(updated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(dstMeta, 0o600)
      } catch {
        // Ignore.
      }
    }
    return true
  } catch {
    return false
  }
}

export async function runWorkmateCutover(options) {
  const {
    from,
    to,
    explicitHost,
    explicitPort,
    oldLabel,
    newLabel,
    cleanupGlobal,
    skipDrain = false,
    drainTimeoutSec = 45,
    healthTimeoutSec = 45,
    notifyBot,
    notifyChat,
    logFile,
    packageRoot,
    kernelBin,
    ensureWorkmateProfile,
    migrateFromDshHome,
    detectLanIpv4,
    startDaemonFallback,
    stopDaemonFallback,
  } = options

  const sourceHome = expandHome(from || join(homedir(), '.dsh'))
  const defaultTargetHome =
    sourceHome === resolve(homedir(), '.dsh')
      ? join(homedir(), '.workmate')
      : sourceHome.endsWith('-e2e')
        ? join(dirname(sourceHome), '.workmate-e2e')
        : `${sourceHome}-workmate`
  const targetHome = expandHome(to || defaultTargetHome)
  const shouldCleanupGlobal =
    cleanupGlobal !== undefined ? Boolean(cleanupGlobal) : sourceHome === resolve(homedir(), '.dsh')

  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`
    console.log(line)
    if (logFile) {
      try {
        mkdirSync(dirname(logFile), { recursive: true })
        appendFileSync(logFile, `${line}\n`, 'utf8')
      } catch {
        // Ignore log write failure.
      }
    }
  }

  log(`开始执行 DSH -> WorkMate 自动迁移切换：${sourceHome} -> ${targetHome}`)

  const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
  const legacyAgent =
    process.platform === 'darwin'
      ? findLegacyLaunchAgent(sourceHome, oldLabel, launchAgentsDir)
      : null
  const legacyBaseline = await probeLegacyServiceBaseline(sourceHome)

  const resolvedHost = explicitHost || legacyAgent?.host || legacyBaseline.host || detectLanIpv4()
  const resolvedPort = Number(explicitPort || legacyAgent?.port || legacyBaseline.port || 3980)
  const resolvedNewLabel =
    newLabel || (legacyAgent ? deriveWorkmateLabel(legacyAgent.label, targetHome) : undefined)

  const backupDir = join(
    targetHome,
    'backups',
    `cutover-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  )
  mkdirSync(backupDir, { recursive: true })
  let oldPlistBackup
  if (legacyAgent?.plistPath && existsSync(legacyAgent.plistPath)) {
    oldPlistBackup = join(backupDir, `${legacyAgent.label}.plist`)
    copyFileSync(legacyAgent.plistPath, oldPlistBackup)
    log(`已备份旧 LaunchAgent: ${oldPlistBackup}`)
  }

  // 1. Drain old service cleanly before shutting it down
  if (!skipDrain) {
    await drainLegacyService(sourceHome, drainTimeoutSec * 1000, log)
  }

  // 2. Stop / unload old service so SQLite WAL is quiescent & port is released
  await stopLegacyProcess(sourceHome, legacyAgent, log)

  // 3. Migrate all data atomically
  let migrationReport
  try {
    migrationReport = migrateFromDshHome({
      from: sourceHome,
      to: targetHome,
      force: true,
      includeSessions: true,
      disableBots: false,
    })
    migrateOptionalE2eMeta(sourceHome, targetHome, resolvedNewLabel, resolvedPort, resolvedHost)
    log(
      `数据迁移完成：数字伙伴 ${migrationReport.counts.bots} · 群 ${migrationReport.counts.groups} · 记忆 ${migrationReport.counts.memories} · 提醒 ${migrationReport.counts.reminders} · 会话绑定 ${migrationReport.counts.bindings}`,
    )
  } catch (err) {
    log(`数据迁移失败，正在回滚旧服务: ${err instanceof Error ? err.message : String(err)}`)
    if (process.platform === 'darwin' && legacyAgent?.plistPath && oldPlistBackup) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 501
      copyFileSync(oldPlistBackup, legacyAgent.plistPath)
      spawnSync('launchctl', ['bootstrap', `gui/${uid}`, legacyAgent.plistPath], { stdio: 'ignore' })
      spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${legacyAgent.label}`], { stdio: 'ignore' })
    }
    throw err
  }

  // 4. Prepare WorkMate profile & start new service
  ensureWorkmateProfile(targetHome, 'web', packageRoot, { kernelBin })
  mkdirSync(join(targetHome, 'logs'), { recursive: true })
  rmSync(join(targetHome, 'workmate', 'cli-endpoint.json'), { force: true })
  const newServiceStartedAtMs = Date.now()

  let newPlistPath
  let startedViaDaemonFallback = false
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  if (process.platform === 'darwin' && resolvedNewLabel) {
    newPlistPath = join(launchAgentsDir, `${resolvedNewLabel}.plist`)
    mkdirSync(launchAgentsDir, { recursive: true })
    const plistXml = renderWorkmateLaunchAgentPlist({
      label: resolvedNewLabel,
      kernelBin,
      workmateHome: targetHome,
      host: resolvedHost,
      port: resolvedPort,
      basePathEnv: legacyAgent?.envPath,
      extraEnvVars: legacyAgent?.envVars,
    })
    writeFileSync(newPlistPath, plistXml, 'utf8')
    spawnSync('launchctl', ['bootout', `gui/${uid}/${resolvedNewLabel}`], { stdio: 'ignore' })
    const boot = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, newPlistPath], { encoding: 'utf8' })
    if (boot.status !== 0) {
      log(`launchctl bootstrap warning: ${(boot.stderr || boot.stdout || '').trim()}`)
    }
    spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${resolvedNewLabel}`], { stdio: 'ignore' })
    log(`已启动新 WorkMate LaunchAgent: ${resolvedNewLabel} (http://${resolvedHost}:${resolvedPort})`)
  } else if (typeof startDaemonFallback === 'function') {
    await startDaemonFallback({ home: targetHome, host: resolvedHost, port: resolvedPort })
    startedViaDaemonFallback = true
    log(`已以守护进程模式启动 WorkMate (http://${resolvedHost}:${resolvedPort})`)
  }

  // 5. Verify new service health (with automatic rollback on failure!)
  const health = await waitForWorkmateHealthy(
    targetHome,
    resolvedHost,
    resolvedPort,
    healthTimeoutSec * 1000,
    log,
    {
      startedAtMs: newServiceStartedAtMs,
      ...(legacyBaseline.connectedBotIds !== undefined
        ? { expectedConnectedBotIds: legacyBaseline.connectedBotIds }
        : {}),
    },
  )

  if (!health.ok) {
    log(`WorkMate 健康检查失败（${health.reason}），开始自动回滚旧服务！`)
    if (process.platform === 'darwin' && newPlistPath && resolvedNewLabel) {
      spawnSync('launchctl', ['bootout', `gui/${uid}/${resolvedNewLabel}`], { stdio: 'ignore' })
      rmSync(newPlistPath, { force: true })
    } else if (startedViaDaemonFallback && typeof stopDaemonFallback === 'function') {
      try {
        await stopDaemonFallback({ home: targetHome })
      } catch {
        // Best-effort cleanup of failed WorkMate daemon.
      }
    }
    if (process.platform === 'darwin' && legacyAgent?.plistPath && oldPlistBackup) {
      copyFileSync(oldPlistBackup, legacyAgent.plistPath)
      spawnSync('launchctl', ['bootstrap', `gui/${uid}`, legacyAgent.plistPath], { stdio: 'ignore' })
      spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${legacyAgent.label}`], { stdio: 'ignore' })
      log(`已恢复旧 LaunchAgent: ${legacyAgent.label}`)
    }
    const failResult = {
      ok: false,
      rolledBack: true,
      reason: health.reason,
      sourceHome,
      targetHome,
      completedAt: new Date().toISOString(),
    }
    writeFileSync(join(targetHome, 'workmate', 'cutover-result.json'), `${JSON.stringify(failResult, null, 2)}\n`, 'utf8')
    throw new Error(`WorkMate 切换健康检查失败，已自动回滚旧服务：${health.reason}`)
  }

  // 6. Post-success cleanup (legacy plist + optional legacy global CLI & skill)
  const cleanedItems = []
  if (legacyAgent?.plistPath && existsSync(legacyAgent.plistPath) && legacyAgent.plistPath !== newPlistPath) {
    rmSync(legacyAgent.plistPath, { force: true })
    cleanedItems.push(legacyAgent.plistPath)
    log(`已清理旧 LaunchAgent 配置: ${legacyAgent.plistPath}`)
  }
  if (shouldCleanupGlobal) {
    const removedGlobal = cleanupLegacyGlobalArtifacts()
    cleanedItems.push(...removedGlobal)
    if (removedGlobal.length > 0) {
      log(`已清理旧全局 CLI/Skill: ${removedGlobal.join(', ')}`)
    }
  }

  // Optional Feishu notification via the brand-new WorkMate instance
  if (notifyBot && notifyChat && health.endpoint?.apiBaseUrl && health.endpoint?.token) {
    try {
      await fetch(`${health.endpoint.apiBaseUrl}/agent/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${health.endpoint.token}`,
        },
        body: JSON.stringify({
          botId: notifyBot,
          chatId: notifyChat,
          replyInThread: false,
          title: 'WorkMate 自动迁移完成',
          text: [
            `已自动完成旧版 DSH 飞书桥接到 **WorkMate** 的无感迁移与服务切换：`,
            `- 服务地址：http://${resolvedHost}:${resolvedPort}`,
            `- 迁移记录：数字伙伴 ${migrationReport.counts.bots} · 协作空间 ${migrationReport.counts.groups} · 记忆 ${migrationReport.counts.memories} · 提醒 ${migrationReport.counts.reminders}`,
            `- 清理旧项：${cleanedItems.length > 0 ? `${cleanedItems.length} 项` : '无'}`,
          ].join('\n'),
        }),
        signal: AbortSignal.timeout(8000),
      })
    } catch {
      // Notification failure is non-fatal.
    }
  }

  const result = {
    ok: true,
    sourceHome,
    targetHome,
    host: resolvedHost,
    port: resolvedPort,
    oldLabel: legacyAgent?.label,
    newLabel: resolvedNewLabel,
    counts: migrationReport.counts,
    cleanedItems,
    backupDir,
    completedAt: new Date().toISOString(),
  }
  const resultFile = join(targetHome, 'workmate', 'cutover-result.json')
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  log(`WorkMate 迁移切换全部完成！结果已写入 ${resultFile}`)
  return result
}
