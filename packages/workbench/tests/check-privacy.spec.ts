import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const CHECK_PRIVACY_SCRIPT = resolve(REPO_ROOT, 'scripts/check-privacy.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('wm-privacy-repo-')
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.name', 'Demo Tester'])
  git(repoDir, ['config', 'user.email', 'demo@example.com'])
  writeFileSync(join(repoDir, '.gitignore'), '.local/\n.worktrees/\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  git(repoDir, ['add', '.gitignore', 'README.md'])
  git(repoDir, ['commit', '-m', 'chore: initial commit'])
  return repoDir
}

function runPrivacy(args: readonly string[], envOverrides?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PRIVACY_DENYLIST_FILE
  delete env.PRIVACY_REQUIRE_DENYLIST
  if (envOverrides) {
    Object.assign(env, envOverrides)
  }
  return spawnSync(process.execPath, [CHECK_PRIVACY_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/check-privacy.mjs', () => {
  it('fails --require-denylist when no local denylist is present and inherits primary repo denylist inside git worktrees', () => {
    const repoDir = initTempGitRepo()

    const missing = runPrivacy(['--repo', repoDir, '--require-denylist'])
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('--require-denylist')

    mkdirSync(join(repoDir, '.local'), { recursive: true })
    writeFileSync(
      join(repoDir, '.local', 'privacy-denylist.txt'),
      '# comment line\nacme_internal_platform\n/\\bsecret_codename_\\d+\\b/i\n',
      'utf8',
    )

    const cleanMain = runPrivacy(['--repo', repoDir, '--require-denylist'])
    expect(cleanMain.status).toBe(0)
    expect(cleanMain.stdout).toContain('+2 local denylist rule(s)')

    const wtDir = join(repoDir, '.worktrees', 'feat-demo')
    git(repoDir, ['worktree', 'add', '-b', 'feat/demo', wtDir, 'main'])
    writeFileSync(join(wtDir, 'notes.txt'), 'uses acme_internal_platform api\n', 'utf8')

    const dirtyWt = runPrivacy(['--repo', wtDir, '--require-denylist'])
    expect(dirtyWt.status).toBe(1)
    expect(dirtyWt.stderr).toContain('notes.txt:1')
    expect(dirtyWt.stderr).toContain('acme_internal_platform')
  })

  it('scans staged index blobs with --staged rather than unstaged working tree edits', () => {
    const repoDir = initTempGitRepo()
    mkdirSync(join(repoDir, '.local'), { recursive: true })
    writeFileSync(join(repoDir, '.local', 'privacy-denylist.txt'), 'forbidden_tool_x\n', 'utf8')

    const target = join(repoDir, 'app.ts')
    writeFileSync(target, 'export const ok = true\n', 'utf8')
    git(repoDir, ['add', 'app.ts'])
    // Unstaged dirty edit should not fail --staged
    writeFileSync(target, 'export const bad = "forbidden_tool_x"\n', 'utf8')
    expect(runPrivacy(['--repo', repoDir, '--staged', '--require-denylist']).status).toBe(0)

    // Staging the dirty edit must fail --staged
    git(repoDir, ['add', 'app.ts'])
    const stagedFail = runPrivacy(['--repo', repoDir, '--staged', '--require-denylist'])
    expect(stagedFail.status).toBe(1)
    expect(stagedFail.stderr).toContain('[staged] app.ts:1')
  })

  it('detects historical blob leaks and commit-message leaks with --history', () => {
    const repoDir = initTempGitRepo()
    mkdirSync(join(repoDir, '.local'), { recursive: true })
    writeFileSync(join(repoDir, '.local', 'privacy-denylist.txt'), 'internal_svc_alpha\n', 'utf8')

    const filePath = join(repoDir, 'cfg.txt')
    writeFileSync(filePath, 'endpoint=internal_svc_alpha\n', 'utf8')
    git(repoDir, ['add', 'cfg.txt'])
    git(repoDir, ['commit', '-m', 'feat: add config'])

    // Later remove it from HEAD; worktree check passes, but --history must still catch it
    writeFileSync(filePath, 'endpoint=public_example\n', 'utf8')
    git(repoDir, ['add', 'cfg.txt'])
    git(repoDir, ['commit', '-m', 'chore: remove endpoint'])

    expect(runPrivacy(['--repo', repoDir, '--require-denylist']).status).toBe(0)
    const histBlobFail = runPrivacy(['--repo', repoDir, '--history', '--require-denylist'])
    expect(histBlobFail.status).toBe(1)
    expect(histBlobFail.stderr).toContain('cfg.txt:1')

    // Also catch commit messages in an explicit range
    const baseSha = git(repoDir, ['rev-parse', 'HEAD'])
    writeFileSync(filePath, 'endpoint=clean_v2\n', 'utf8')
    git(repoDir, ['add', 'cfg.txt'])
    git(repoDir, ['commit', '-m', 'fix: support internal_svc_alpha retry'])
    const histMsgFail = runPrivacy([
      '--repo',
      repoDir,
      '--history',
      `${baseSha}..HEAD`,
      '--require-denylist',
    ])
    expect(histMsgFail.status).toBe(1)
    expect(histMsgFail.stderr).toContain('commit-message:1')
  })

  it('flags incoming Feishu webhook URLs and common registry/GitLab tokens', () => {
    const repoDir = initTempGitRepo()
    const webhookUrl = ['https://open.feishu.cn', '/open-apis/bot/v2/hook/', 'a1b2c3d4e5f6g7h8i9j0'].join('')
    const gitlabToken = ['glpat-', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('')
    const npmToken = ['npm_', '1234567890abcdef1234567890ab'].join('')
    writeFileSync(
      join(repoDir, 'leak.txt'),
      `hook=${webhookUrl}\ngl=${gitlabToken}\nnpm=${npmToken}\n`,
      'utf8',
    )

    const res = runPrivacy(['--repo', repoDir])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('incoming webhook URL')
    expect(res.stderr).toContain('leak.txt:2 [provider API key or access token]')
    expect(res.stderr).toContain('leak.txt:3 [provider API key or access token]')
  })
})
