#!/usr/bin/env node
/**
 * Unified WorkMate CLI (`workmate`).
 *
 * Host service lifecycle & migration commands:
 *   workmate start|up|web [--port 3980] [--host auto|127.0.0.1|<IP>] [--home <dir>] [-d|--daemon] [--no-open]
 *   workmate stop [--home <dir>] [--timeout 10]
 *   workmate restart [same options as start]
 *   workmate status [--home <dir>] [--show-token] [--json]
 *   workmate logs [--tail 80] [--home <dir>]
 *   workmate open [--home <dir>] [--print-only]
 *   workmate migrate [--from ~/.dsh] [--to ~/.workmate] [--dry-run] [--force] [--no-sessions] [--disable-bots] [--json]
 *   workmate home [--home <dir>]
 *
 * Digital partner & console helper commands:
 *   context, bots, chats, members, users, send, silence, approval, ask, history, message,
 *   memory, workday, reminder, worktree, schedule, db, lifecycle, plugin, doctor
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrateFromDshHome, runDbCliCommand } from '@workmate/workbench/db-cli'
import { runWorkmateCutover } from './cutover.mjs'
import { runIdentityShim } from './identity-shim.mjs'
import { runWorkmateHelperCli } from './workmate-helper.mjs'

const WORKMATE_PACKAGE_NAME = '@harryzhz/workmate'
const DEFAULT_PORT = 3980
const DAEMON_META_FILENAME = 'workmate-daemon.json'

const TOP_HELP = `workmate — WorkMate 数字伙伴控制台统一 CLI

独立服务启停与管理：
  workmate start|up|web [--port 3980] [--host auto|127.0.0.1|<IP>] [--home <目录>] [-d|--daemon] [--no-open]
  workmate stop [--home <目录>] [--timeout 10]
  workmate restart [--port 3980] [--host auto|127.0.0.1|<IP>] [--home <目录>]
  workmate status [--home <目录>] [--show-token] [--json]
  workmate logs [--tail 80] [--home <目录>]
  workmate open [--home <目录>] [--print-only]
  workmate migrate [--from ~/.dsh] [--to ~/.workmate] [--dry-run] [--force] [--no-sessions] [--disable-bots] [--json]
  workmate cutover [--from ~/.dsh] [--to ~/.workmate] [--host <IP>] [--port <端口>] [--old-label <label>] [--new-label <label>] [--cleanup-global|--no-cleanup-global] [--json]
  workmate home [--home <目录>]

控制台全量管理 CLI（支持本机终端及经授权的管理员交互会话）：
  workmate bot <list|get|auto-create|import|create|update|enable|disable|toggle|reconnect|sync-profile|sync-chats|dream|delete>
  workmate group <list|get|sync|update|reset|collab>
  workmate team <list|get|create|update|delete|bind|unbind|adopt-group|preview>
  workmate auth <status|open-platform|user|job>
  workmate identity <status|enable|disable|config|me|tool|member|auth|audit>
  workmate runtime <list|models|concurrency|profile>
  workmate session <list|preview|unbind|sweep|dream|triage>
  workmate template <list|reset>
  workmate prompt generate --kind <role|listener> --desc "<描述>"
  workmate ops <cockpit|events|observability|peer-collab|checkpoint|diagnostics|clear-split-brain|viewer|console-login>

数字伙伴协作与运维命令：
  workmate context | bots | chats | members | users | send | silence | history | message
  workmate peer <list|status|handoff|ask|stop>
  workmate approval <request|list>
  workmate ask --question <问题> [--option <选项> ...] [--multi-select] [--required] | --questions-file <路径|-> | list
  workmate memory <list|search|get|facets|upsert|update|supersede|verify|forget|delete>
  workmate reminder <list|create|update|cancel|run|delete>
  workmate schedule <list|create|update|delete|bind|unbind|run|history|clear-ended>
  workmate worktree <create|list>
  workmate workday [YYYY-MM-DD] [--next]
  workmate page check < reply.md
  workmate db <status|migrate|verify|backup|export|rollback|compact>
  workmate lifecycle <status|drain|resume-intake>
  workmate plugin <status|check|update|force-drain>
  workmate doctor [--json]

提示：运行 \`workmate --help-all\` 查看完整辅助子命令参数。`

function resolveWorkmateHome(override) {
  const raw = override?.trim() || process.env.WORKMATE_HOME?.trim() || process.env.DSH_HOME?.trim()
  if (raw) return resolve(raw.replace(/^~(?=\/|$)/, homedir()))
  return join(homedir(), '.workmate')
}

function detectLanIpv4() {
  const ifaces = networkInterfaces()
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address
    }
  }
  return '127.0.0.1'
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

function daemonMetaPath(workmateHome) {
  return join(workmateHome, DAEMON_META_FILENAME)
}

function readDaemonMeta(workmateHome) {
  const file = daemonMetaPath(workmateHome)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    // Ignore corrupted metadata.
  }
  return null
}

function writeDaemonMeta(workmateHome, meta) {
  mkdirSync(workmateHome, { recursive: true })
  writeFileSync(daemonMetaPath(workmateHome), `${JSON.stringify(meta, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function removeDaemonMeta(workmateHome) {
  rmSync(daemonMetaPath(workmateHome), { force: true })
}

function extractLaunchUrlFromLog(logFile) {
  if (!existsSync(logFile)) return undefined
  const text = readFileSync(logFile, 'utf8')
  const matches = [...text.matchAll(/https?:\/\/[^\s"'<>]+\?token=[^\s"'<>]+/g)]
  return matches.at(-1)?.[0]
}

function redactLaunchUrl(url) {
  if (!url) return undefined
  return url.replace(/([?&]token=)[^&\s]+/i, '$1***')
}

function locatePackageRoot() {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..'),          // dist/workmate.mjs -> repo root
    resolve(here, '../../..'),    // packages/cli/bin/workmate.mjs -> repo root
  ]
  for (const dir of candidates) {
    const pkgFile = join(dir, 'package.json')
    if (!existsSync(pkgFile)) continue
    try {
      const parsed = JSON.parse(readFileSync(pkgFile, 'utf8'))
      if (parsed?.name === WORKMATE_PACKAGE_NAME) {
        return realpathSync(dir)
      }
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(`无法定位 ${WORKMATE_PACKAGE_NAME} 安装目录`)
}

export function resolveKernelBinaryCandidates(packageRoot, homeDir = homedir()) {
  const binName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
  return [
    // Prefer the kernel installed alongside WorkMate over any legacy global `~/.local/bin/dsh`.
    resolve(packageRoot, '../../.bin', binName), // ~/.local/share/workmate/node_modules/@harryzhz/workmate -> ../../.bin/dsh
    join(homeDir, '.local', 'share', 'workmate', 'node_modules', '.bin', binName),
    join(packageRoot, 'packages/cli/node_modules/.bin', binName),
    join(packageRoot, 'node_modules/.bin', binName),
    join(homeDir, '.local', 'bin', binName),
  ]
}

export function locateKernelBinary(packageRoot, options = {}) {
  const homeDir = options.homeDir ?? homedir()
  const localCandidates = resolveKernelBinaryCandidates(packageRoot, homeDir)
  for (const bin of localCandidates) {
    if (existsSync(bin)) return bin
  }
  if (options.skipPathProbe) {
    throw new Error('未找到 WorkMate 运行内核（@deepseek-ai/dsh）。请先执行 pnpm install 或运行安装脚本。')
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['dsh'], {
    encoding: 'utf8',
  })
  if (probe.status === 0) {
    const found = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (found && existsSync(found)) return found
  }
  throw new Error('未找到 WorkMate 运行内核（@deepseek-ai/dsh）。请先执行 pnpm install 或运行安装脚本。')
}

export function evaluateNodeVersionCompatibility(nodeVersion = process.versions.node) {
  const clean = String(nodeVersion || '').trim().replace(/^v/, '')
  const [rawMajor, rawMinor, rawPatch] = clean.split('.')
  const major = Number(rawMajor)
  const minor = Number(rawMinor)
  const patch = Number(String(rawPatch || '0').replace(/[^0-9].*$/, '')) || 0
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return { supported: true, recommended: true, version: clean }
  }
  const hasSqlite = major > 22 || (major === 22 && minor >= 13)
  const recommended =
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) ||
    major > 26
  return { supported: hasSqlite, recommended, version: clean }
}

function assertOrWarnNodeCompatibility() {
  const check = evaluateNodeVersionCompatibility(process.versions.node)
  if (!check.supported) {
    throw new Error(
      `当前 Node.js 版本 v${check.version} 过低（缺少内置 node:sqlite）。请升级至 Node.js >= 24.22.3（推荐）或 >= 26.13.1。`,
    )
  }
  if (!check.recommended) {
    console.warn(
      `[workmate] 提示：当前 Node.js 版本为 v${check.version}，最新内核（@deepseek-ai/dsh 0.2.3-alpha.3）推荐 Node.js >= 24.22.3（24.x）或 >= 26.13.1。`,
    )
  }
}

function isRemoteReleaseSpec(spec) {
  return typeof spec === 'string' && /^https?:\/\/.+\.tgz(?:$|[?#])/i.test(spec.trim())
}

function isPackagedInstallRoot(packageRoot) {
  // Source repository always contains `packages/workbench`; packaged installs live under `node_modules/@harryzhz/workmate`.
  if (existsSync(join(packageRoot, 'packages', 'workbench'))) return false
  return /[\\/]node_modules[\\/]@harryzhz[\\/]workmate$/i.test(packageRoot)
}

function applyGithubProxy(url, env = process.env) {
  const proxy = env?.GITHUB_PROXY?.trim().replace(/\/+$/, '')
  if (!proxy) return url
  return `${proxy}/${url}`
}

export function resolveDefaultReleaseSpec(packageRoot, env = process.env) {
  let baseUrl = 'https://github.com/harryzhz/workmate/releases/latest/download/workmate.tgz'
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
    if (version && /^\d+\.\d+\.\d+/.test(version)) {
      baseUrl = `https://github.com/harryzhz/workmate/releases/download/v${version}/harryzhz-workmate-${version}.tgz`
    }
  } catch {
    // Ignore version read error.
  }
  return applyGithubProxy(baseUrl, env)
}

const CANONICAL_PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/**
 * Keep profile `pnpm-workspace.yaml` aligned with DSH's `initProfile`:
 * `autoInstallPeers: false` prevents pnpm from installing duplicate `@deepseek-ai/*`
 * peer packages (such as `@deepseek-ai/dsh-session`) into `<profile>/node_modules`,
 * which otherwise causes cross-version ES private-field failures like
 * `TypeError: Receiver must be an instance of class Session`.
 */
function ensureProfilePnpmWorkspace(profileDir) {
  const wsPath = join(profileDir, 'pnpm-workspace.yaml')
  if (!existsSync(wsPath)) {
    writeFileSync(wsPath, CANONICAL_PROFILE_PNPM_WORKSPACE, 'utf8')
    return true
  }
  const current = readFileSync(wsPath, 'utf8')
  let next = current
  if (/^[ \t]*nodeLinker[ \t]*:/m.test(next)) {
    next = next.replace(/^[ \t]*nodeLinker[ \t]*:.*$/m, 'nodeLinker: hoisted')
  } else {
    next = `${next.replace(/\s*$/, '')}\nnodeLinker: hoisted\n`
  }
  if (/^[ \t]*autoInstallPeers[ \t]*:/m.test(next)) {
    next = next.replace(/^[ \t]*autoInstallPeers[ \t]*:.*$/m, 'autoInstallPeers: false')
  } else {
    next = `${next.replace(/\s*$/, '')}\nautoInstallPeers: false\n`
  }
  if (next !== current) {
    writeFileSync(wsPath, next, 'utf8')
    return true
  }
  return false
}

function ensureWorkmateProfile(workmateHome, profileName, packageRoot, options = {}) {
  const profileDir = join(workmateHome, 'profiles', profileName)
  mkdirSync(profileDir, { recursive: true })
  ensureProfilePnpmWorkspace(profileDir)

  const pkgPath = join(profileDir, 'package.json')
  let pkg = {
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', WORKMATE_PACKAGE_NAME],
      },
    },
  }
  if (existsSync(pkgPath)) {
    try {
      const existing = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (existing && typeof existing === 'object') {
        pkg = existing
      }
    } catch {
      // Rewrite clean manifest below.
    }
  }

  pkg.private = true
  const existingDep = pkg.dependencies?.[WORKMATE_PACKAGE_NAME]
  const installedPkgPath = join(profileDir, 'node_modules', '@harryzhz', 'workmate', 'package.json')
  const preserveRemoteRelease =
    !options.forceLink && isRemoteReleaseSpec(existingDep) && existsSync(installedPkgPath)
  const desiredReleaseSpec =
    !options.forceLink && (options.releaseSpec || (isPackagedInstallRoot(packageRoot) ? resolveDefaultReleaseSpec(packageRoot) : undefined))

  const existingBundles = Array.isArray(pkg.dsh?.profile?.bundles)
    ? pkg.dsh.profile.bundles.filter((b) => typeof b === 'string')
    : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  if (!existingBundles.includes('@deepseek-ai/dsh-base')) {
    existingBundles.unshift('@deepseek-ai/dsh-base')
  }
  if (!existingBundles.includes('@deepseek-ai/dsh-web-app')) {
    existingBundles.splice(1, 0, '@deepseek-ai/dsh-web-app')
  }
  if (!existingBundles.includes(WORKMATE_PACKAGE_NAME)) {
    existingBundles.push(WORKMATE_PACKAGE_NAME)
  }
  pkg.dsh = {
    ...(pkg.dsh ?? {}),
    profile: {
      ...(pkg.dsh?.profile ?? {}),
      bundles: existingBundles,
    },
  }

  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, '[]\n', 'utf8')
  }

  // For packaged installs (not local dev repos), install via `dsh plugin add <releaseSpec>`
  // so the profile tracks a GitHub Release tarball (enabling lossless hot-reload updates)
  // and isolates `@deepseek-ai/*` peers via `autoInstallPeers: false`.
  if (preserveRemoteRelease) {
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    return profileDir
  }

  if (desiredReleaseSpec && options.kernelBin) {
    // Write base manifest first (without `link:` spec), then let `dsh plugin add` install cleanly.
    const nextDeps = { ...(pkg.dependencies ?? {}) }
    delete nextDeps[WORKMATE_PACKAGE_NAME]
    pkg.dependencies = nextDeps
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    ensureProfilePnpmWorkspace(profileDir)
    const addRes = spawnSync(
      options.kernelBin,
      ['plugin', '--profile', profileName, 'add', desiredReleaseSpec],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          WORKMATE_HOME: workmateHome,
          DSH_HOME: workmateHome,
        },
      },
    )
    ensureProfilePnpmWorkspace(profileDir)
    if (addRes.status === 0 && existsSync(installedPkgPath)) {
      return profileDir
    }
    console.warn(
      `[workmate] 从 Release 安装到 profile 失败（exit=${addRes.status ?? 'err'}），将回退到本地路径挂载。`,
    )
  }

  pkg.dependencies = {
    ...(pkg.dependencies ?? {}),
    [WORKMATE_PACKAGE_NAME]: `link:${packageRoot}`,
  }
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const scopeDir = join(profileDir, 'node_modules', '@harryzhz')
  mkdirSync(scopeDir, { recursive: true })
  const linkPath = join(scopeDir, 'workmate')
  let needsLink = true
  if (existsSync(linkPath)) {
    try {
      const stat = lstatSync(linkPath)
      if (stat.isSymbolicLink() && realpathSync(linkPath) === packageRoot) {
        needsLink = false
      } else if (stat.isSymbolicLink()) {
        unlinkSync(linkPath)
      } else {
        rmSync(linkPath, { recursive: true, force: true })
      }
    } catch {
      try {
        rmSync(linkPath, { recursive: true, force: true })
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
  if (needsLink) {
    symlinkSync(packageRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  }

  return profileDir
}

function parseServiceArgs(args) {
  let port
  let host
  let home
  let profile = 'web'
  let noOpen = false
  let daemon = false
  let showToken = false
  let json = false
  let printOnly = false
  let tail = 80
  let timeoutSec = 10
  let from
  let to
  let dryRun = false
  let force = false
  let noSessions = false
  let disableBots = false
  const passthrough = []

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--port' && args[i + 1]) {
      port = args[++i]
    } else if (token.startsWith('--port=')) {
      port = token.slice('--port='.length)
    } else if (token === '--host' && args[i + 1]) {
      host = args[++i]
    } else if (token.startsWith('--host=')) {
      host = token.slice('--host='.length)
    } else if (token === '--home' && args[i + 1]) {
      home = args[++i]
    } else if (token.startsWith('--home=')) {
      home = token.slice('--home='.length)
    } else if (token === '--profile' && args[i + 1]) {
      profile = args[++i]
    } else if (token.startsWith('--profile=')) {
      profile = token.slice('--profile='.length)
    } else if (token === '--from' && args[i + 1]) {
      from = args[++i]
    } else if (token.startsWith('--from=')) {
      from = token.slice('--from='.length)
    } else if (token === '--to' && args[i + 1]) {
      to = args[++i]
    } else if (token.startsWith('--to=')) {
      to = token.slice('--to='.length)
    } else if (token === '--tail' && args[i + 1]) {
      tail = Math.max(1, Number(args[++i]) || 80)
    } else if (token.startsWith('--tail=')) {
      tail = Math.max(1, Number(token.slice('--tail='.length)) || 80)
    } else if (token === '--timeout' && args[i + 1]) {
      timeoutSec = Math.max(1, Number(args[++i]) || 10)
    } else if (token.startsWith('--timeout=')) {
      timeoutSec = Math.max(1, Number(token.slice('--timeout='.length)) || 10)
    } else if (token === '--no-open') {
      noOpen = true
    } else if (token === '-d' || token === '--daemon') {
      daemon = true
    } else if (token === '--show-token') {
      showToken = true
    } else if (token === '--json') {
      json = true
    } else if (token === '--print-only') {
      printOnly = true
    } else if (token === '--dry-run') {
      dryRun = true
    } else if (token === '--force') {
      force = true
    } else if (token === '--no-sessions') {
      noSessions = true
    } else if (token === '--disable-bots') {
      disableBots = true
    } else {
      passthrough.push(token)
    }
  }

  const rawHost = host ?? 'auto'
  const resolvedHost =
    rawHost === 'auto' ? detectLanIpv4() : rawHost === 'loopback' ? '127.0.0.1' : rawHost

  return {
    port: String(port ?? DEFAULT_PORT),
    explicitPort: port,
    host: resolvedHost,
    explicitHost: host,
    home,
    profile,
    noOpen,
    daemon,
    showToken,
    json,
    printOnly,
    tail,
    timeoutSec,
    from,
    to,
    dryRun,
    force,
    noSessions,
    disableBots,
    passthrough,
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function runStart(args, forceDaemon = false) {
  const opts = parseServiceArgs(args)
  const daemonMode = forceDaemon || opts.daemon
  const workmateHome = resolveWorkmateHome(opts.home)
  assertOrWarnNodeCompatibility()
  const packageRoot = locatePackageRoot()
  const kernelBin = locateKernelBinary(packageRoot)

  const existing = readDaemonMeta(workmateHome)
  if (existing && isPidAlive(existing.pid)) {
    console.log(`WorkMate 已在运行中 (PID ${existing.pid})`)
    console.log(`  访问地址: ${existing.launchUrl || `http://${existing.host}:${existing.port}`}`)
    console.log(`  数据目录: ${workmateHome}`)
    return
  }

  ensureWorkmateProfile(workmateHome, opts.profile, packageRoot, { kernelBin })

  const kernelArgs = [
    '--profile',
    opts.profile,
    '--host',
    opts.host,
    '--port',
    opts.port,
    ...(opts.noOpen || daemonMode ? ['--no-open'] : []),
    ...opts.passthrough,
  ]

  const childEnv = {
    ...process.env,
    WORKMATE_HOME: workmateHome,
    DSH_HOME: workmateHome,
  }

  if (daemonMode) {
    const logsDir = join(workmateHome, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const logFile = join(logsDir, 'workmate.log')
    writeFileSync(logFile, '', 'utf8')
    const outFd = openSync(logFile, 'a')

    const child = spawn(kernelBin, kernelArgs, {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: childEnv,
    })
    closeSync(outFd)
    child.unref()

    const startedAt = new Date().toISOString()
    let launchUrl
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      launchUrl = extractLaunchUrlFromLog(logFile)
      if (launchUrl) break
      if (!isPidAlive(child.pid)) {
        const tailLog = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-1000) : ''
        throw new Error(`WorkMate 后台启动失败（进程提前退出）。\n日志:\n${tailLog}`)
      }
      await sleep(300)
    }

    const meta = {
      pid: child.pid,
      host: opts.host,
      port: Number(opts.port),
      profile: opts.profile,
      startedAt,
      logFile,
      ...(launchUrl ? { launchUrl } : {}),
    }
    writeDaemonMeta(workmateHome, meta)

    console.log(`WorkMate 已在后台启动 (PID ${child.pid})`)
    console.log(`  数据目录: ${workmateHome}`)
    console.log(`  访问地址: ${launchUrl || `http://${opts.host}:${opts.port}`}`)
    console.log(`  日志文件: ${logFile}`)
    return
  }

  console.log(`WorkMate 正在启动...`)
  console.log(`  数据目录: ${workmateHome}`)
  console.log(`  访问地址: http://${opts.host}:${opts.port}`)

  const child = spawn(kernelBin, kernelArgs, {
    stdio: 'inherit',
    env: childEnv,
  })

  const forwardSignal = (sig) => {
    if (!child.killed) child.kill(sig)
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  const code = await new Promise((resolveExit) => {
    child.on('exit', (exitCode, signal) => {
      if (signal) resolveExit(1)
      else resolveExit(exitCode ?? 0)
    })
  })
  process.exit(code)
}

async function stopDaemon(workmateHome, timeoutSec = 10) {
  const meta = readDaemonMeta(workmateHome)
  if (!meta || !Number.isInteger(meta.pid)) {
    return { stopped: false, reason: 'not_running', meta: null }
  }
  const pid = meta.pid
  if (!isPidAlive(pid)) {
    removeDaemonMeta(workmateHome)
    return { stopped: false, reason: 'stale_pid', pid, meta }
  }

  const sendSig = (sig) => {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, sig)
        return
      } catch {
        // Fallback to direct PID if not a process group leader.
      }
    }
    try {
      process.kill(pid, sig)
    } catch {
      // Already exited.
    }
  }

  sendSig('SIGTERM')
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) break
    await sleep(200)
  }
  if (isPidAlive(pid)) {
    sendSig('SIGKILL')
    await sleep(300)
  }

  removeDaemonMeta(workmateHome)
  return { stopped: true, pid, meta }
}

async function runStop(args) {
  const opts = parseServiceArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const res = await stopDaemon(workmateHome, opts.timeoutSec)
  if (res.stopped) {
    console.log(`WorkMate 已停止 (PID ${res.pid})`)
  } else if (res.reason === 'stale_pid') {
    console.log(`已清理过期进程记录 (PID ${res.pid} 未在运行)`)
  } else {
    console.log(`WorkMate 当前未在后台运行（数据目录：${workmateHome}）`)
  }
}

async function runRestart(args) {
  const opts = parseServiceArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const prev = readDaemonMeta(workmateHome)
  await stopDaemon(workmateHome, opts.timeoutSec)

  const nextArgs = [...args]
  if (!opts.explicitPort && prev?.port) {
    nextArgs.push('--port', String(prev.port))
  }
  if (!opts.explicitHost && prev?.host) {
    nextArgs.push('--host', String(prev.host))
  }
  await runStart(nextArgs, true)
}

function probeManagedServiceMeta(workmateHome) {
  const dataDir = join(workmateHome, 'workmate')
  let pid
  let startedAt
  const lockFile = join(dataDir, 'bridge.lock')
  if (existsSync(lockFile)) {
    try {
      const parsed = JSON.parse(readFileSync(lockFile, 'utf8'))
      if (Number.isInteger(parsed?.pid) && isPidAlive(parsed.pid)) {
        pid = parsed.pid
        if (typeof parsed.startedAtMs === 'number') {
          startedAt = new Date(parsed.startedAtMs).toISOString()
        }
      }
    } catch {
      // Ignore corrupt lock file.
    }
  }

  let host
  let port
  let url
  const epFile = join(dataDir, 'cli-endpoint.json')
  if (existsSync(epFile)) {
    try {
      const ep = JSON.parse(readFileSync(epFile, 'utf8'))
      const rawBase = typeof ep?.publicBaseUrl === 'string' && ep.publicBaseUrl ? ep.publicBaseUrl : ep?.apiBaseUrl
      if (rawBase) {
        const parsedUrl = new URL(rawBase)
        host = parsedUrl.hostname
        port = Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80)
        url = parsedUrl.origin
      }
    } catch {
      // Ignore malformed endpoint file.
    }
  }

  const stdoutLog = join(workmateHome, 'logs', 'workmate.stdout.log')
  const daemonLog = join(workmateHome, 'logs', 'workmate.log')
  const logFile = existsSync(stdoutLog) ? stdoutLog : existsSync(daemonLog) ? daemonLog : undefined
  if (!pid) return null
  return {
    pid,
    ...(host ? { host } : {}),
    ...(port ? { port } : {}),
    ...(url ? { url } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(logFile ? { logFile } : {}),
    managed: 'service',
  }
}

async function runStatus(args) {
  const opts = parseServiceArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const daemonMeta = readDaemonMeta(workmateHome)
  const daemonRunning = Boolean(daemonMeta?.pid && isPidAlive(daemonMeta.pid))
  const meta = daemonRunning ? daemonMeta : probeManagedServiceMeta(workmateHome) ?? daemonMeta
  const running = Boolean(meta?.pid && isPidAlive(meta.pid))
  const dataDir = join(workmateHome, 'workmate')
  let dbStatus = null
  try {
    if (
      existsSync(join(dataDir, 'workmate.db')) ||
      existsSync(join(dataDir, 'lark-bridge.db')) ||
      existsSync(join(dataDir, 'bridge.db'))
    ) {
      dbStatus = runDbCliCommand('status', { 'data-dir': dataDir })
    }
  } catch {
    // Ignore offline db inspection errors.
  }

  const launchUrl = meta?.launchUrl || (meta?.logFile ? extractLaunchUrlFromLog(meta.logFile) : undefined)
  const listenUrl =
    meta?.url || (meta?.host && meta?.port ? `http://${meta.host}:${meta.port}` : undefined)
  const payload = {
    ok: true,
    running,
    workmateHome,
    dataDir,
    ...(meta
      ? {
          pid: meta.pid,
          ...(meta.host ? { host: meta.host } : {}),
          ...(meta.port ? { port: meta.port } : {}),
          ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
          ...(meta.logFile ? { logFile: meta.logFile } : {}),
          ...(listenUrl ? { url: listenUrl } : {}),
          ...(launchUrl ? { launchUrl: opts.showToken ? launchUrl : redactLaunchUrl(launchUrl) } : {}),
        }
      : {}),
    ...(dbStatus ? { db: dbStatus } : {}),
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  console.log(`WorkMate 服务状态: ${running ? `运行中 (PID ${meta.pid})` : '未运行'}`)
  console.log(`  数据目录: ${workmateHome}`)
  if (meta) {
    if (listenUrl) console.log(`  监听地址: ${listenUrl}`)
    if (launchUrl) {
      console.log(`  访问链接: ${opts.showToken ? launchUrl : redactLaunchUrl(launchUrl)}`)
    }
    if (meta.startedAt) console.log(`  启动时间: ${meta.startedAt}`)
    if (meta.logFile) console.log(`  日志文件: ${meta.logFile}`)
  }
  const counts = dbStatus?.stats?.tableCounts ?? dbStatus?.counts
  if (counts) {
    console.log(
      `  数据统计: 数字伙伴 ${counts.bots ?? 0} · 协作空间 ${counts.groups ?? 0} · 记忆 ${counts.memory_entries ?? counts.memories ?? 0} · 提醒 ${counts.reminders ?? 0}`,
    )
  }
}

function runLogs(args) {
  const opts = parseServiceArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const meta = readDaemonMeta(workmateHome)
  const daemonLog = join(workmateHome, 'logs', 'workmate.log')
  const stdoutLog = join(workmateHome, 'logs', 'workmate.stdout.log')
  const logFile =
    meta?.logFile ||
    (existsSync(daemonLog) ? daemonLog : existsSync(stdoutLog) ? stdoutLog : daemonLog)
  if (!existsSync(logFile)) {
    console.log(`暂无日志文件：${logFile}`)
    return
  }
  const lines = readFileSync(logFile, 'utf8').split(/\r?\n/)
  const tailLines = lines.slice(-opts.tail).join('\n')
  console.log(tailLines)
}

function runOpen(args) {
  const opts = parseServiceArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const meta = readDaemonMeta(workmateHome)
  const url =
    meta?.launchUrl ||
    (meta?.logFile ? extractLaunchUrlFromLog(meta.logFile) : undefined) ||
    (meta?.host && meta?.port ? `http://${meta.host}:${meta.port}` : undefined)
  if (!url) {
    throw new Error(`未找到运行中的 WorkMate 访问链接，请先执行 \`workmate start -d\``)
  }
  console.log(url)
  if (opts.printOnly) return
  const opener =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const openerArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  spawn(opener, openerArgs, { detached: true, stdio: 'ignore' }).unref()
}

function runMigrate(args) {
  const opts = parseServiceArgs(args)
  const report = migrateFromDshHome({
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.to || opts.home ? { to: opts.to || opts.home } : {}),
    dryRun: opts.dryRun,
    force: opts.force,
    includeSessions: !opts.noSessions,
    disableBots: opts.disableBots,
  })
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(report.dryRun ? 'WorkMate 数据迁移预演（未写入任何文件）：' : 'WorkMate 数据迁移完成：')
  console.log(`  源数据目录: ${report.sourceDataDir}`)
  console.log(`  目标目录  : ${report.targetDataDir}`)
  console.log(
    `  迁移记录  : 数字伙伴 ${report.counts.bots} · 协作空间 ${report.counts.groups} · 记忆 ${report.counts.memories} · 提醒 ${report.counts.reminders} · 会话绑定 ${report.counts.bindings}`,
  )
  console.log(`  迁移条目  : ${report.copiedItems.join(', ')}`)
  if (report.backupPath) {
    console.log(`  旧库备份  : ${report.backupPath}`)
  }
}

async function runCutover(args) {
  let from
  let to
  let explicitHost
  let explicitPort
  let oldLabel
  let newLabel
  let cleanupGlobal
  let skipDrain = false
  let drainTimeoutSec = 45
  let healthTimeoutSec = 45
  let notifyBot
  let notifyChat
  let logFile
  let json = false

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]
    if (t === '--from' && args[i + 1]) from = args[++i]
    else if (t.startsWith('--from=')) from = t.slice('--from='.length)
    else if (t === '--to' && args[i + 1]) to = args[++i]
    else if (t.startsWith('--to=')) to = t.slice('--to='.length)
    else if (t === '--host' && args[i + 1]) explicitHost = args[++i]
    else if (t.startsWith('--host=')) explicitHost = t.slice('--host='.length)
    else if (t === '--port' && args[i + 1]) explicitPort = args[++i]
    else if (t.startsWith('--port=')) explicitPort = t.slice('--port='.length)
    else if (t === '--old-label' && args[i + 1]) oldLabel = args[++i]
    else if (t.startsWith('--old-label=')) oldLabel = t.slice('--old-label='.length)
    else if (t === '--new-label' && args[i + 1]) newLabel = args[++i]
    else if (t.startsWith('--new-label=')) newLabel = t.slice('--new-label='.length)
    else if (t === '--cleanup-global') cleanupGlobal = true
    else if (t === '--no-cleanup-global') cleanupGlobal = false
    else if (t === '--skip-drain') skipDrain = true
    else if (t === '--drain-timeout' && args[i + 1]) drainTimeoutSec = Math.max(5, Number(args[++i]) || 45)
    else if (t === '--health-timeout' && args[i + 1]) healthTimeoutSec = Math.max(10, Number(args[++i]) || 45)
    else if (t === '--notify-bot' && args[i + 1]) notifyBot = args[++i]
    else if (t === '--notify-chat' && args[i + 1]) notifyChat = args[++i]
    else if (t === '--log-file' && args[i + 1]) logFile = args[++i]
    else if (t === '--json') json = true
  }

  assertOrWarnNodeCompatibility()
  const packageRoot = locatePackageRoot()
  const kernelBin = locateKernelBinary(packageRoot)
  const result = await runWorkmateCutover({
    from,
    to,
    explicitHost,
    explicitPort,
    oldLabel,
    newLabel,
    cleanupGlobal,
    skipDrain,
    drainTimeoutSec,
    healthTimeoutSec,
    notifyBot,
    notifyChat,
    logFile,
    packageRoot,
    kernelBin,
    ensureWorkmateProfile,
    migrateFromDshHome,
    detectLanIpv4,
    startDaemonFallback: async ({ home, host, port }) => {
      await runStart(['--home', home, '--host', host, '--port', String(port), '-d'], true)
    },
    stopDaemonFallback: async ({ home }) => {
      await stopDaemon(home, 10)
    },
  })
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0]

  if (cmd === '_identity-shim') {
    const code = await runIdentityShim(argv[1], argv.slice(2))
    process.exitCode = code
    return
  }

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(TOP_HELP)
    return
  }

  if (cmd === '--help-all') {
    await runWorkmateHelperCli(['--help'])
    return
  }

  if (cmd === 'up' || cmd === 'web' || cmd === 'start') {
    await runStart(argv.slice(1))
    return
  }

  if (cmd === 'stop') {
    await runStop(argv.slice(1))
    return
  }

  if (cmd === 'restart') {
    await runRestart(argv.slice(1))
    return
  }

  if (cmd === 'status') {
    await runStatus(argv.slice(1))
    return
  }

  if (cmd === 'logs') {
    runLogs(argv.slice(1))
    return
  }

  if (cmd === 'open') {
    runOpen(argv.slice(1))
    return
  }

  if (cmd === 'migrate') {
    runMigrate(argv.slice(1))
    return
  }

  if (cmd === 'cutover') {
    await runCutover(argv.slice(1))
    return
  }

  if (cmd === 'home') {
    const opts = parseServiceArgs(argv.slice(1))
    console.log(resolveWorkmateHome(opts.home))
    return
  }

  await runWorkmateHelperCli(argv)
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isDirectCliInvocation()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
