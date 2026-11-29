import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyWorkspaceVersions } from '../../../scripts/release-plan.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const INSTALL_SH = resolve(REPO_ROOT, 'scripts/install.sh')
const INSTALL_PS1 = resolve(REPO_ROOT, 'scripts/install.ps1')

describe('WorkMate install scripts & release plan', () => {
  it('install.sh passes bash -n syntax check and supports --help and --dry-run with --github-proxy', () => {
    execFileSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' })

    const helpOut = execFileSync('bash', [INSTALL_SH, '--help'], { encoding: 'utf8' })
    expect(helpOut).toContain('WorkMate 一键安装脚本')
    expect(helpOut).toContain('--github-proxy')

    const dryOut = execFileSync(
      'bash',
      [INSTALL_SH, '--dry-run', '--version', 'v0.1.0', '--github-proxy', 'https://mirror.example.com/'],
      { encoding: 'utf8' },
    )
    expect(dryOut).toContain('https://mirror.example.com/https://github.com/harryzhz/workmate/releases/download/v0.1.0/workmate.tgz')
    expect(dryOut).toContain('[dry-run]')
  })

  it('install.sh and install.ps1 keep repo slug, package name, and tarball URL in sync', () => {
    const sh = readFileSync(INSTALL_SH, 'utf8')
    const ps1 = readFileSync(INSTALL_PS1, 'utf8')
    expect(sh).toContain('harryzhz/workmate')
    expect(ps1).toContain('harryzhz/workmate')
    expect(sh).toContain('@harryzhz/workmate')
    expect(ps1).toContain('@harryzhz/workmate')
    expect(sh).toContain('workmate.tgz')
    expect(ps1).toContain('workmate.tgz')
  })

  it('keeps all workspace package.json versions aligned via release-plan.mjs', () => {
    const res = verifyWorkspaceVersions(REPO_ROOT)
    expect(res.packageCount).toBe(10)
    expect(res.version).toMatch(/^\d+\.\d+\.\d+/)
  })
})
