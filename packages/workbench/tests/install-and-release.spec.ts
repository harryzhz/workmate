import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SUPERSEDED_MAIN_PUSH_REASON,
  VERSIONED_PACKAGE_PATHS,
  computeReleasePlan,
  detectBumpLevel,
  isMainPushSuperseded,
  isShippablePath,
  verifyWorkspaceVersions,
} from '../../../scripts/release-plan.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const INSTALL_SH = resolve(REPO_ROOT, 'scripts/install.sh')
const INSTALL_PS1 = resolve(REPO_ROOT, 'scripts/install.ps1')
const RELEASE_PLAN_SCRIPT = resolve(REPO_ROOT, 'scripts/release-plan.mjs')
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
    expect(VERSIONED_PACKAGE_PATHS).toContain('packages/errors/package.json')
    expect(res.packageCount).toBe(12)
    expect(res.version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('stages every versioned manifest including Live and leaves unrelated changes out of the release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workmate-release-index-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    const plan = (...args: string[]) => execFileSync(process.execPath, ['scripts/release-plan.mjs', ...args], {
      cwd: dir, encoding: 'utf8', stdio: 'pipe',
    })
    try {
      git('init', '--quiet')
      mkdirSync(join(dir, 'scripts'))
      copyFileSync(RELEASE_PLAN_SCRIPT, join(dir, 'scripts/release-plan.mjs'))
      for (const file of VERSIONED_PACKAGE_PATHS) {
        mkdirSync(dirname(join(dir, file)), { recursive: true })
        writeFileSync(join(dir, file), JSON.stringify({ version: '0.1.0' }))
      }
      writeFileSync(join(dir, 'unrelated.txt'), 'do not stage')
      plan('--apply', '0.1.1')
      expect(() => plan('--stage-manifests', '--tag', 'v0.1.2')).toThrow(/does not match/)
      expect(git('diff', '--cached', '--name-only')).toBe('')
      plan('--stage-manifests', '--tag', 'v0.1.1')
      expect(git('diff', '--cached', '--name-only').split('\n')).toEqual([...VERSIONED_PACKAGE_PATHS].sort())
      expect(JSON.parse(git('show', ':packages/apps/package.json')).version).toBe('0.1.1')
      expect(readFileSync(RELEASE_WORKFLOW, 'utf8')).toContain('node scripts/release-plan.mjs --stage-manifests --tag "$RELEASE_TAG"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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

  it('skips superseded push:main runs while preserving workflow_dispatch, tag releases, and non-canceling concurrency', () => {
    // 1. push:main where origin/main has advanced past headSha -> gracefully skip
    const supersededPush = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'fix(workbench): first merged PR',
      existingTags: ['v0.1.123'],
      pkgVersion: '0.1.123',
      changedFiles: ['packages/workbench/src/reminder-service.ts'],
      commitMessages: ['fix(workbench): first merged PR'],
      headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      remoteMainSha: '9999888877776666555544443333222211110000',
    })
    expect(supersededPush).toEqual({
      shouldRelease: false,
      mode: 'none',
      reason: SUPERSEDED_MAIN_PUSH_REASON,
    })

    // 2. push:main where remoteMainSha matches headSha (case/whitespace insensitive) -> release normally
    const currentPush = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'fix(workbench): latest merged PR',
      existingTags: ['v0.1.123'],
      pkgVersion: '0.1.123',
      changedFiles: ['packages/workbench/src/reminder-service.ts'],
      commitMessages: ['fix(workbench): latest merged PR'],
      headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      remoteMainSha: '  AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555 \n',
    })
    expect(currentPush).toMatchObject({
      shouldRelease: true,
      mode: 'auto',
      version: '0.1.124',
      tag: 'v0.1.124',
      reason: 'auto_main_merge',
    })

    // 3. workflow_dispatch and tag pushes are NEVER suppressed by a differing remoteMainSha
    const manualDispatch = computeReleasePlan({
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      manualBump: 'patch',
      existingTags: ['v0.1.123'],
      pkgVersion: '0.1.123',
      headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      remoteMainSha: '9999888877776666555544443333222211110000',
    })
    expect(manualDispatch).toMatchObject({
      shouldRelease: true,
      mode: 'auto',
      version: '0.1.124',
      tag: 'v0.1.124',
      reason: 'manual_dispatch',
    })

    const tagPush = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/tags/v0.2.0',
      existingTags: ['v0.1.123'],
      pkgVersion: '0.2.0',
      headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      remoteMainSha: '9999888877776666555544443333222211110000',
    })
    expect(tagPush).toMatchObject({
      shouldRelease: true,
      mode: 'tag',
      version: '0.2.0',
      tag: 'v0.2.0',
      reason: 'manual_tag',
    })

    // 4. Empty remoteMainSha / non-main branch stay non-superseded, and docs-only push still skips as no_shippable_changes
    expect(
      isMainPushSuperseded({
        eventName: 'push',
        ref: 'refs/heads/main',
        headSha: 'aaaa',
        remoteMainSha: '',
      }),
    ).toBe(false)
    expect(
      isMainPushSuperseded({
        eventName: 'push',
        ref: 'refs/heads/feature',
        headSha: 'aaaa',
        remoteMainSha: 'bbbb',
      }),
    ).toBe(false)
    const docsOnlyCurrent = computeReleasePlan({
      eventName: 'push',
      ref: 'refs/heads/main',
      headSubject: 'docs: refresh guide',
      existingTags: ['v0.1.123'],
      pkgVersion: '0.1.123',
      changedFiles: ['README.md'],
      headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      remoteMainSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    })
    expect(docsOnlyCurrent).toEqual({
      shouldRelease: false,
      mode: 'none',
      reason: 'no_shippable_changes',
    })

    // 5. CLI --check-superseded & --github-output contract
    const tempDir = mkdtempSync(join(tmpdir(), 'release-plan-test-'))
    try {
      const ghOutput = join(tempDir, 'github-output.txt')
      const cliOut = execFileSync(
        process.execPath,
        [
          RELEASE_PLAN_SCRIPT,
          '--check-superseded',
          '--event',
          'push',
          '--ref',
          'refs/heads/main',
          '--head-sha',
          '1111111111111111111111111111111111111111',
          '--remote-main-sha',
          '2222222222222222222222222222222222222222',
          '--github-output',
          ghOutput,
        ],
        { encoding: 'utf8' },
      )
      expect(JSON.parse(cliOut)).toMatchObject({
        superseded: true,
        reason: SUPERSEDED_MAIN_PUSH_REASON,
      })
      expect(readFileSync(ghOutput, 'utf8')).toContain('superseded=true')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }

    // 6. Workflow preserves cancel-in-progress: false and guards both Plan and Commit/Publish checkpoints
    const workflowYml = readFileSync(RELEASE_WORKFLOW, 'utf8')
    expect(workflowYml).toContain('cancel-in-progress: false')
    expect(workflowYml.match(/git ls-remote origin refs\/heads\/main/g)?.length).toBeGreaterThanOrEqual(2)
    expect(workflowYml).toContain('--remote-main-sha "$REMOTE_MAIN_SHA"')
    expect(workflowYml).toContain("steps.plan.outputs.should_release == 'true' && steps.commit.outputs.superseded != 'true'")
  })
})
