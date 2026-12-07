#!/usr/bin/env node
/**
 * Repository privacy & secret hygiene checker (zero external dependencies).
 *
 * Scans tracked/untracked worktree files (default), staged index (`--staged`),
 * or Git commit history (`--history [range]`) for:
 *  - forbidden sensitive filenames (`.env`, private keys, runtime credential stores, tarballs)
 *  - common secret/key/token patterns, incoming webhook URLs, and hardcoded credential assignments
 *  - production-length Lark/Feishu entity IDs (`cli_`, `ou_`, `oc_`, `on_`, `om_`, `t-`, `u-`)
 *  - personal host absolute paths (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`)
 *  - private/intranet host suffixes and non-public npm registry URLs in `pnpm-lock.yaml`
 *  - optional local gitignored denylist (`.local/privacy-denylist.txt`, automatically inherited
 *    from the primary repository root when running inside a `git worktree`, or `PRIVACY_DENYLIST_FILE`)
 *
 * Usage:
 *   node scripts/check-privacy.mjs [--staged | --history [range]] [--require-denylist] [--repo <dir>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const selfRelPath = 'scripts/check-privacy.mjs'

const FORBIDDEN_FILE_PATTERNS = [
  { name: 'dotenv file', regex: /(^|\/)\.env(\..+)?$/i, allow: /(^|\/)\.env\.example$/i },
  { name: 'private key or certificate', regex: /\.(pem|key|p12|pfx|jks|keystore)$/i },
  {
    name: 'runtime credential/state cache',
    regex:
      /(^|\/)(open-platform-session|user-oauth-tokens|cli-endpoint|workmate-daemon|state|config\.snapshot)\.json$|(^|\/)\.credentials\.ya?ml$|(^|\/)lark-bridge-state[^/]*\.json$|(^|\/)(bridge\.lock|operator-token)$|\.(db|db-wal|db-shm|sqlite|sqlite3)$/i,
  },
  { name: 'release tarball', regex: /\.tgz$/i },
]

const SKIP_CONTENT_FILES = new Set([
  selfRelPath,
  'packages/ui/src/assets/lark-emoji.ts',
])

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|pdf|zip|gz|tgz|tar|br|zst)$/i

const ALLOWED_DEMO_USERS = new Set(['demo', 'user', 'example', 'runner', 'ubuntu', 'vscode', 'test'])

const PLACEHOLDER_SECRET_WORDS =
  /^(?:your|replace|test|mock|dummy|fake|sample|example|placeholder|super|secret|value|token|key|sec)(?:[-_](?:your|replace|test|mock|dummy|fake|sample|example|placeholder|super|secret|value|token|key|sec))*$/i

const CONTENT_RULES = [
  {
    name: 'private key block',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    name: 'provider API key or access token',
    regex:
      /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{24,}|pypi-[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g,
  },
  {
    name: 'incoming webhook URL',
    regex:
      /https:\/\/(?:open\.(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{16,}|hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+)/g,
  },
  {
    name: 'JWT token',
    regex: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    name: 'production-length Lark/Feishu ID',
    regex: /\b(?:cli_[a-f0-9]{12,}|(?:ou|oc|on|om)_[a-f0-9]{20,}|[tu]-[A-Za-z0-9._-]{24,})\b/g,
  },
  {
    name: 'hardcoded credential assignment',
    regex:
      /\b(?:larkAppSecret|app_secret|client_secret|api_key|access_token|refresh_token|encrypt_key|verification_token)\s*[:=]\s*['"]([A-Za-z0-9+/=._-]{16,})['"]/gi,
    filter: (match) => {
      const val = match[1] || ''
      return !PLACEHOLDER_SECRET_WORDS.test(val)
    },
  },
  {
    name: 'private intranet domain',
    regex: /\b[a-z0-9-]+\.(?:corp|intranet|lan|localdomain|home\.arpa)\b/gi,
  },
  {
    name: 'personal host home path',
    regex:
      /(?:\/Users\/([A-Za-z0-9._-]+)(?:\/|$)|\/home\/([A-Za-z0-9._-]+)(?:\/|$)|[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)(?:\\|$))/g,
    filter: (match) => {
      const user = (match[1] || match[2] || match[3] || '').toLowerCase()
      return Boolean(user) && !ALLOWED_DEMO_USERS.has(user)
    },
  },
]

function parseCliArgs(argv) {
  let mode = 'worktree'
  let historyRange = ''
  let requireDenylist = process.env.PRIVACY_REQUIRE_DENYLIST === '1'
  let repoRoot = defaultRepoRoot

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--staged') {
      mode = 'staged'
    } else if (arg === '--history') {
      mode = 'history'
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        historyRange = next
        i += 1
      }
    } else if (arg.startsWith('--history=')) {
      mode = 'history'
      historyRange = arg.slice('--history='.length)
    } else if (arg === '--require-denylist') {
      requireDenylist = true
    } else if (arg === '--repo' && argv[i + 1]) {
      repoRoot = resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--repo=')) {
      repoRoot = resolve(arg.slice('--repo='.length))
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node scripts/check-privacy.mjs [--staged | --history [range]] [--require-denylist] [--repo <dir>]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { mode, historyRange, requireDenylist, repoRoot }
}

function safeRealpath(target) {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

/**
 * Resolve the primary repository root when running inside a linked `git worktree`
 * so `.local/privacy-denylist.txt` placed in the main checkout applies automatically.
 */
function resolvePrimaryRepoRoot(repoRoot) {
  try {
    const commonDirRaw = execFileSync(
      'git',
      ['-C', repoRoot, 'rev-parse', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    if (!commonDirRaw) return null
    const commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(repoRoot, commonDirRaw)
    if (basename(commonDir) === '.git') {
      return dirname(commonDir)
    }
  } catch {
    // Ignore when not inside a git worktree.
  }
  return null
}

function resolveDenylistCandidates(repoRoot) {
  const configured = process.env.PRIVACY_DENYLIST_FILE?.trim()
  if (configured) {
    return [isAbsolute(configured) ? configured : resolve(repoRoot, configured)]
  }
  const candidates = [resolve(repoRoot, '.local/privacy-denylist.txt')]
  const primaryRoot = resolvePrimaryRepoRoot(repoRoot)
  if (primaryRoot) {
    candidates.push(resolve(primaryRoot, '.local/privacy-denylist.txt'))
  }
  const seen = new Set()
  const unique = []
  for (const p of candidates) {
    const key = safeRealpath(p)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(p)
  }
  return unique
}

function parseDenylistFile(filePath) {
  const rules = []
  const label = basename(filePath)
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim()
    if (!raw || raw.startsWith('#')) continue
    const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(raw)
    if (regexMatch) {
      const flags = regexMatch[2].includes('g') ? regexMatch[2] : `${regexMatch[2]}g`
      rules.push({ name: `local denylist (${label}:${i + 1})`, regex: new RegExp(regexMatch[1], flags) })
    } else {
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      rules.push({ name: `local denylist (${label}:${i + 1})`, regex: new RegExp(escaped, 'gi') })
    }
  }
  return rules
}

function loadLocalDenylist(repoRoot) {
  const rules = []
  const loadedFiles = []
  for (const filePath of resolveDenylistCandidates(repoRoot)) {
    if (!existsSync(filePath)) continue
    loadedFiles.push(filePath)
    rules.push(...parseDenylistFile(filePath))
  }
  return { rules, loadedFiles }
}

function checkForbiddenFilename(relPath, violations, prefix = '') {
  for (const rule of FORBIDDEN_FILE_PATTERNS) {
    if (rule.regex.test(relPath) && !(rule.allow && rule.allow.test(relPath))) {
      violations.push(`${prefix}${relPath} [forbidden file: ${rule.name}]`)
    }
  }
}

function checkLockfile(relPath, text, violations, prefix = '') {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const urlMatches = line.match(/https?:\/\/[^\s'",}]+/g)
    if (!urlMatches) continue
    for (const url of urlMatches) {
      if (!url.startsWith('https://registry.npmjs.org/')) {
        violations.push(`${prefix}${relPath}:${i + 1} [non-public lockfile registry URL] ${url}`)
      }
    }
  }
}

function scanTextFile(relPath, text, rules, violations, prefix = '') {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    for (const rule of rules) {
      rule.regex.lastIndex = 0
      let match
      while ((match = rule.regex.exec(line)) !== null) {
        if (rule.filter && !rule.filter(match)) continue
        const preview = match[0].length > 48 ? `${match[0].slice(0, 24)}...` : match[0]
        violations.push(`${prefix}${relPath}:${i + 1} [${rule.name}] ${preview}`)
        if (match[0].length === 0) break
      }
    }
  }
}

function scanBuffer(relPath, raw, rules, violations, prefix = '') {
  if (SKIP_CONTENT_FILES.has(relPath)) return
  if (raw.subarray(0, 8192).includes(0)) return
  const text = raw.toString('utf8')
  if (basename(relPath) === 'pnpm-lock.yaml') {
    checkLockfile(relPath, text, violations, prefix)
    return
  }
  scanTextFile(relPath, text, rules, violations, prefix)
}

function scanWorktree(repoRoot, activeRules, violations) {
  const tracked = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
  const untracked = execFileSync(
    'git',
    ['-C', repoRoot, 'ls-files', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
  const files = [...new Set([...tracked, ...untracked])].sort()

  for (const relPath of files) {
    checkForbiddenFilename(relPath, violations)
    if (SKIP_CONTENT_FILES.has(relPath)) continue
    const absPath = resolve(repoRoot, relPath)
    if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
    scanBuffer(relPath, readFileSync(absPath), activeRules, violations)
  }
  return `${files.length} files scanned`
}

function scanStaged(repoRoot, activeRules, violations) {
  const files = execFileSync(
    'git',
    ['-C', repoRoot, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)

  for (const relPath of files) {
    checkForbiddenFilename(relPath, violations, '[staged] ')
    if (SKIP_CONTENT_FILES.has(relPath)) continue
    const shown = spawnSync('git', ['-C', repoRoot, 'show', `:${relPath}`], {
      maxBuffer: 64 * 1024 * 1024,
    })
    if (shown.status !== 0 || !shown.stdout) continue
    scanBuffer(relPath, shown.stdout, activeRules, violations, '[staged] ')
  }
  return `${files.length} staged file(s) scanned`
}

function scanHistory(repoRoot, historyRange, activeRules, violations) {
  const revArgs = historyRange ? [historyRange] : ['--branches', '--tags']

  const logRes = spawnSync(
    'git',
    ['-C', repoRoot, 'log', ...revArgs, '--format=%x1e%H%x1f%B'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (logRes.status !== 0) {
    throw new Error(`git log failed for range "${historyRange || '--branches --tags'}": ${logRes.stderr}`)
  }
  const commitEntries = logRes.stdout.split('\x1e').filter(Boolean)
  for (const entry of commitEntries) {
    const sep = entry.indexOf('\x1f')
    if (sep < 0) continue
    const sha = entry.slice(0, sep).trim()
    const msg = entry.slice(sep + 1)
    scanTextFile('commit-message', msg, activeRules, violations, `[commit ${sha.slice(0, 8)}] `)
  }

  const listRes = spawnSync(
    'git',
    ['-C', repoRoot, '-c', 'core.quotepath=false', 'rev-list', '--objects', ...revArgs],
    { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
  )
  if (listRes.status !== 0) {
    throw new Error(`git rev-list failed: ${listRes.stderr}`)
  }
  const oidToPath = new Map()
  for (const line of listRes.stdout.split('\n')) {
    const sp = line.indexOf(' ')
    if (sp < 0) continue
    const oid = line.slice(0, sp)
    const relPath = line.slice(sp + 1)
    if (!relPath || oidToPath.has(oid)) continue
    checkForbiddenFilename(relPath, violations, `[blob ${oid.slice(0, 8)}] `)
    if (SKIP_CONTENT_FILES.has(relPath) || BINARY_EXT_RE.test(relPath)) continue
    oidToPath.set(oid, relPath)
  }

  let scannedBlobs = 0
  if (oidToPath.size > 0) {
    const batch = spawnSync('git', ['-C', repoRoot, 'cat-file', '--batch'], {
      input: `${[...oidToPath.keys()].join('\n')}\n`,
      maxBuffer: 512 * 1024 * 1024,
    })
    if (batch.status !== 0) {
      throw new Error(`git cat-file --batch failed: ${batch.stderr?.toString('utf8') ?? ''}`)
    }
    const buf = batch.stdout
    let offset = 0
    while (offset < buf.length) {
      const nl = buf.indexOf(10, offset)
      if (nl < 0) break
      const header = buf.subarray(offset, nl).toString('utf8')
      offset = nl + 1
      const parts = header.split(' ')
      if (parts[1] === 'missing') continue
      const oid = parts[0]
      const type = parts[1]
      const size = Number(parts[2])
      const content = buf.subarray(offset, offset + size)
      offset += size + 1
      if (type !== 'blob') continue
      scannedBlobs += 1
      const relPath = oidToPath.get(oid)
      if (!relPath) continue
      scanBuffer(relPath, content, activeRules, violations, `[blob ${oid.slice(0, 8)}] `)
    }
  }

  return `${commitEntries.length} commit(s) and ${scannedBlobs} blob(s) scanned`
}

function main() {
  const { mode, historyRange, requireDenylist, repoRoot } = parseCliArgs(process.argv.slice(2))
  const { rules: localRules } = loadLocalDenylist(repoRoot)
  if (requireDenylist && localRules.length === 0) {
    console.error(
      'Privacy check failed: --require-denylist is enabled, but no local denylist rules were found (.local/privacy-denylist.txt or PRIVACY_DENYLIST_FILE).',
    )
    process.exit(1)
  }

  const activeRules = [...CONTENT_RULES, ...localRules]
  const violations = []
  const summary =
    mode === 'staged'
      ? scanStaged(repoRoot, activeRules, violations)
      : mode === 'history'
        ? scanHistory(repoRoot, historyRange, activeRules, violations)
        : scanWorktree(repoRoot, activeRules, violations)

  if (violations.length > 0) {
    console.error(`Privacy check failed with ${violations.length} finding(s):`)
    for (const item of violations) {
      console.error(`  - ${item}`)
    }
    process.exit(1)
  }

  const localHint =
    localRules.length > 0
      ? ` (+${localRules.length} local denylist rule(s))`
      : ' (no local denylist loaded)'
  console.log(`Privacy check passed (${summary}${localHint}).`)
}

main()
