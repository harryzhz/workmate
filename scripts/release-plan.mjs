#!/usr/bin/env node
/**
 * Release version verifier & bump helper for the WorkMate monorepo.
 *
 * Usage:
 *   node scripts/release-plan.mjs --check
 *   node scripts/release-plan.mjs --check --tag v0.1.0
 *   node scripts/release-plan.mjs --bump 0.2.0
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const VERSIONED_PACKAGE_PATHS = [
  'package.json',
  'packages/brand/package.json',
  'packages/channels/lark/package.json',
  'packages/runtimes/shared-stdio/package.json',
  'packages/runtimes/codex/package.json',
  'packages/runtimes/acp/package.json',
  'packages/runtimes/plugin/package.json',
  'packages/workbench/package.json',
  'packages/ui/package.json',
  'packages/cli/package.json',
]

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export function verifyWorkspaceVersions(rootDir = repoRoot, expectedTag) {
  const versions = new Map()
  for (const rel of VERSIONED_PACKAGE_PATHS) {
    const pkg = JSON.parse(readFileSync(resolve(rootDir, rel), 'utf8'))
    if (!SEMVER_RE.test(pkg.version || '')) {
      throw new Error(`Invalid version in ${rel}: ${pkg.version}`)
    }
    versions.set(rel, pkg.version)
  }
  const rootVer = versions.get('package.json')
  const mismatched = [...versions.entries()].filter(([, ver]) => ver !== rootVer)
  if (mismatched.length > 0) {
    throw new Error(
      `Workspace version mismatch (root=${rootVer}): ${mismatched.map(([p, v]) => `${p}=${v}`).join(', ')}`,
    )
  }
  if (expectedTag) {
    const normalized = expectedTag.replace(/^v/, '')
    if (normalized !== rootVer) {
      throw new Error(`Git tag ${expectedTag} does not match package.json version ${rootVer}`)
    }
  }
  return { version: rootVer, packageCount: versions.size }
}

export function bumpWorkspaceVersions(nextVersion, rootDir = repoRoot) {
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`Invalid SemVer version: ${nextVersion}`)
  }
  for (const rel of VERSIONED_PACKAGE_PATHS) {
    const full = resolve(rootDir, rel)
    const pkg = JSON.parse(readFileSync(full, 'utf8'))
    pkg.version = nextVersion
    writeFileSync(full, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  }
  return nextVersion
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const bumpIdx = args.indexOf('--bump')
  if (bumpIdx >= 0 && args[bumpIdx + 1]) {
    const ver = bumpWorkspaceVersions(args[bumpIdx + 1])
    console.log(`Updated all ${VERSIONED_PACKAGE_PATHS.length} workspace manifests to v${ver}`)
  } else {
    const tagIdx = args.indexOf('--tag')
    const tag = tagIdx >= 0 ? args[tagIdx + 1] : undefined
    const res = verifyWorkspaceVersions(repoRoot, tag)
    console.log(`Verified ${res.packageCount} workspace manifests at v${res.version}`)
  }
}
