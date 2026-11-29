#!/usr/bin/env node
/**
 * Build a self-contained npm tarball for `@harryzhz/workmate` under `.local/releases/`.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWorkmateRootBundle } from './prepare-root.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'))
const releaseDir = resolve(repoRoot, '.local/releases')

await buildWorkmateRootBundle()
mkdirSync(releaseDir, { recursive: true })

const out = execFileSync('pnpm', ['pack', '--pack-destination', releaseDir], {
  cwd: repoRoot,
  encoding: 'utf8',
}).trim()

const packedFile = out.split(/\r?\n/).filter(Boolean).pop()
if (!packedFile || !existsSync(packedFile)) {
  throw new Error(`pnpm pack did not produce a tarball: ${out}`)
}

const aliasFile = join(releaseDir, 'workmate.tgz')
if (existsSync(aliasFile)) rmSync(aliasFile, { force: true })
copyFileSync(packedFile, aliasFile)
console.log(`Packed ${pkg.name}@${pkg.version}:`)
console.log(`  - ${packedFile}`)
console.log(`  - ${aliasFile}`)
