#!/usr/bin/env node
/**
 * Unified WorkMate CLI (`workmate`).
 *
 * Host lifecycle commands:
 *   workmate up|web|start [--port 3980] [--host auto|127.0.0.1|<IP>] [--home <dir>] [--no-open] [--profile web]
 *   workmate home
 *
 * Digital teammate & workbench helper commands (auto-detects current session context):
 *   context, bots, chats, members, users, send, silence, history, message,
 *   memory, workday, reminder, worktree, schedule, db, lifecycle, plugin, doctor
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWorkmateHelperCli } from './workmate-helper.mjs'

const WORKMATE_PACKAGE_NAME = '@harryzhz/workmate'
const DEFAULT_PORT = 3980

const TOP_HELP = `workmate — WorkMate 数字同事工作台统一 CLI

服务启动与宿主管理：
  workmate up [--port 3980] [--host auto|127.0.0.1|<IP>] [--home <目录>] [--no-open] [--profile web]
  workmate web [同 up]
  workmate home [--home <目录>]

数字同事协作与运维命令：
  workmate context | bots | chats | members | users | send | silence | history | message
  workmate memory <list|search|get|upsert|supersede|forget>
  workmate reminder <list|create|update|cancel|run>
  workmate schedule <list|create|update|delete|bind|run>
  workmate worktree <create|list>
  workmate workday [YYYY-MM-DD] [--next]
  workmate db <status|migrate|verify|backup|export|rollback|compact>
  workmate lifecycle <status|drain|resume-intake>
  workmate plugin <status|check|update>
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

function locateKernelBinary(packageRoot) {
  const localCandidates = [
    join(packageRoot, 'packages/cli/node_modules/.bin/dsh'),
    join(packageRoot, 'node_modules/.bin/dsh'),
  ]
  for (const bin of localCandidates) {
    if (existsSync(bin)) return bin
  }
  // Fall back to system/global kernel binary on PATH.
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['dsh'], {
    encoding: 'utf8',
  })
  if (probe.status === 0) {
    const found = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (found && existsSync(found)) return found
  }
  throw new Error('未找到 WorkMate 运行内核（@deepseek-ai/dsh）。请先执行 pnpm install 或安装运行内核。')
}

function ensureWorkmateProfile(workmateHome, profileName, packageRoot) {
  const profileDir = join(workmateHome, 'profiles', profileName)
  mkdirSync(profileDir, { recursive: true })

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
  pkg.dependencies = {
    ...(pkg.dependencies ?? {}),
    [WORKMATE_PACKAGE_NAME]: `link:${packageRoot}`,
  }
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
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, '[]\n', 'utf8')
  }

  // Ensure profile node_modules/@harryzhz/workmate points directly to packageRoot.
  const scopeDir = join(profileDir, 'node_modules', '@harryzhz')
  mkdirSync(scopeDir, { recursive: true })
  const linkPath = join(scopeDir, 'workmate')
  let needsLink = true
  if (existsSync(linkPath)) {
    try {
      const stat = lstatSync(linkPath)
      if (stat.isSymbolicLink() && realpathSync(linkPath) === packageRoot) {
        needsLink = false
      } else {
        unlinkSync(linkPath)
      }
    } catch {
      try {
        unlinkSync(linkPath)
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

function parseUpArgs(args) {
  let port = String(DEFAULT_PORT)
  let host = 'auto'
  let home
  let profile = 'web'
  let noOpen = false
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
    } else if (token === '--no-open') {
      noOpen = true
    } else {
      passthrough.push(token)
    }
  }

  const resolvedHost =
    host === 'auto' ? detectLanIpv4() : host === 'loopback' ? '127.0.0.1' : host

  return { port, host: resolvedHost, home, profile, noOpen, passthrough }
}

async function runUp(args) {
  const opts = parseUpArgs(args)
  const workmateHome = resolveWorkmateHome(opts.home)
  const packageRoot = locatePackageRoot()
  const kernelBin = locateKernelBinary(packageRoot)

  ensureWorkmateProfile(workmateHome, opts.profile, packageRoot)

  const kernelArgs = [
    '--profile',
    opts.profile,
    '--host',
    opts.host,
    '--port',
    opts.port,
    ...(opts.noOpen ? ['--no-open'] : []),
    ...opts.passthrough,
  ]

  console.log(`WorkMate 正在启动...`)
  console.log(`  数据目录: ${workmateHome}`)
  console.log(`  访问地址: http://${opts.host}:${opts.port}`)

  const child = spawn(kernelBin, kernelArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      WORKMATE_HOME: workmateHome,
      DSH_HOME: workmateHome,
    },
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

async function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0]

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(TOP_HELP)
    return
  }

  if (cmd === '--help-all') {
    await runWorkmateHelperCli(['--help'])
    return
  }

  if (cmd === 'up' || cmd === 'web' || cmd === 'start') {
    await runUp(argv.slice(1))
    return
  }

  if (cmd === 'home') {
    const opts = parseUpArgs(argv.slice(1))
    console.log(resolveWorkmateHome(opts.home))
    return
  }

  await runWorkmateHelperCli(argv)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
