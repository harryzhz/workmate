import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeReleasePlan,
  detectBumpLevel,
  isShippablePath,
  verifyWorkspaceVersions,
} from '../../../scripts/release-plan.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const INSTALL_SH = resolve(REPO_ROOT, 'scripts/install.sh')
const INSTALL_PS1 = resolve(REPO_ROOT, 'scripts/install.ps1')
const RELEASE_WORKFLOW = resolve(REPO_ROOT, '.github/workflows/release.yml')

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

  it('plans automatic patch/minor/major releases on main push while skipping release commits and docs-only changes', () => {
    expect(isShippablePath('packages/ui/src/state.ts')).toBe(true)
    expect(isShippablePath('packages/ui/tests/bridge-state-swr.spec.ts')).toBe(false)
    expect(isShippablePath('docs/guidelines/ui.md')).toBe(false)
    expect(isShippablePath('scripts/pack-bundle.mjs')).toBe(true)

    expect(detectBumpLevel(['fix: bug'])).toBe('patch')
    expect(detectBumpLevel(['feat: add feature [minor]'])).toBe('minor')
    expect(detectBumpLevel(['feat!: breaking\n\nBREAKING CHANGE: api'])).toBe('major')

    const autoPatch = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'fix: speed up UI views (#3)',
      existingTags: ['v0.1.0'],
      pkgVersion: '0.1.0',
      changedFiles: ['packages/ui/src/state.ts'],
      commitMessages: ['fix: speed up UI views (#3)'],
    })
    expect(autoPatch).toMatchObject({
      shouldRelease: true,
      mode: 'auto',
      version: '0.1.1',
      tag: 'v0.1.1',
      prevTag: 'v0.1.0',
      reason: 'auto_main_merge',
    })

    const skipReleaseCommit = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'chore(release): v0.1.1 [skip ci]',
      existingTags: ['v0.1.0'],
      pkgVersion: '0.1.1',
      changedFiles: ['package.json'],
    })
    expect(skipReleaseCommit.shouldRelease).toBe(false)
    expect(skipReleaseCommit.reason).toBe('release_commit_or_skipped')

    const skipDocsOnly = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'docs: update readme',
      existingTags: ['v0.1.0'],
      pkgVersion: '0.1.0',
      changedFiles: ['README.md', 'docs/guidelines/development.md'],
    })
    expect(skipDocsOnly.shouldRelease).toBe(false)
    expect(skipDocsOnly.reason).toBe('no_shippable_changes')

    const manualMinor = computeReleasePlan({
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      manualBump: 'minor',
      existingTags: ['v0.1.1'],
      pkgVersion: '0.1.1',
    })
    expect(manualMinor).toMatchObject({
      shouldRelease: true,
      mode: 'auto',
      version: '0.2.0',
      tag: 'v0.2.0',
    })

    const workflowYml = readFileSync(RELEASE_WORKFLOW, 'utf8')
    expect(workflowYml).toContain('branches:\n      - main')
    expect(workflowYml).toContain('workflow_dispatch:')
    expect(workflowYml).toContain('scripts/release-plan.mjs')
  })
})
