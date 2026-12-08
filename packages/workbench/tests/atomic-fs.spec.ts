import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { atomicWritePrivateFile, atomicWriteTextFile } from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wm-atomic-fs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('atomic-fs helpers', () => {
  it('writes private files with strict POSIX permissions and leaves no temp files behind', () => {
    const root = makeTempDir()
    const target = join(root, 'nested', 'secret.txt')
    atomicWritePrivateFile(target, 'top-secret')

    expect(readFileSync(target, 'utf8')).toBe('top-secret')
    expect(readdirSync(join(root, 'nested'))).toEqual(['secret.txt'])
    if (process.platform !== 'win32') {
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, 'nested')).mode & 0o777).toBe(0o700)
    }
  })

  it('supports rapid back-to-back writes within the same millisecond without temp collisions', () => {
    const root = makeTempDir()
    const target = join(root, 'state.json')
    for (let i = 0; i < 20; i += 1) {
      atomicWriteTextFile(target, `v-${i}`, { mode: 0o644 })
    }
    expect(readFileSync(target, 'utf8')).toBe('v-19')
    expect(readdirSync(root)).toEqual(['state.json'])
  })

  it('cleans up temporary files when rename fails (e.g. target path is a directory)', () => {
    const root = makeTempDir()
    const dirTarget = join(root, 'existing-dir')
    atomicWriteTextFile(join(dirTarget, 'keep.txt'), 'ok')

    expect(() => atomicWriteTextFile(dirTarget, 'should-fail')).toThrow()
    expect(readdirSync(root)).toEqual(['existing-dir'])
  })
})
