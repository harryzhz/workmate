#!/usr/bin/env node
/**
 * Build a self-contained npm tarball + SHA256SUMS.txt for `@harryzhz/workmate` under `.local/releases/`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWorkmateRootBundle } from './prepare-root.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'))
const releaseDir = resolve(repoRoot, '.local/releases')

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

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

const checksums = [
  `${sha256File(packedFile)}  ${basename(packedFile)}`,
  `${sha256File(aliasFile)}  ${basename(aliasFile)}`,
].join('\n') + '\n'
const checksumFile = join(releaseDir, 'SHA256SUMS.txt')
writeFileSync(checksumFile, checksums, 'utf8')

console.log(`Packed ${pkg.name}@${pkg.version}:`)
console.log(`  - ${packedFile}`)
console.log(`  - ${aliasFile}`)
console.log(`  - ${checksumFile}`)
