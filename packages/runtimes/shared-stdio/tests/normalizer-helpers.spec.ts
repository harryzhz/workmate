import { describe, expect, it } from 'vitest'
import {
  asNumber,
  asRecord,
  asString,
  firstLine,
  isAbsolutePath,
  safeJson,
  unwrapShellCommand,
} from '../src/normalizer-helpers.js'

describe('shared-stdio normalizer helpers', () => {
  it('safely narrows primitive and record payloads', () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 })
    expect(asRecord([1, 2])).toBeUndefined()
    expect(asRecord(null)).toBeUndefined()

    expect(asString('ok')).toBe('ok')
    expect(asString(42)).toBeUndefined()

    expect(asNumber(42)).toBe(42)
    expect(asNumber(Number.NaN)).toBeUndefined()
    expect(asNumber('42')).toBeUndefined()
  })

  it('formats fallback JSON and extracts first lines & absolute paths', () => {
    expect(safeJson({ k: 'v' })).toBe('{"k":"v"}')
    expect(firstLine('line1\r\nline2', 20)).toBe('line1')
    expect(firstLine('abcdef', 3)).toBe('abc')

    expect(isAbsolutePath('/tmp/demo.txt')).toBe(true)
    expect(isAbsolutePath('C:\\work\\demo.txt')).toBe(true)
    expect(isAbsolutePath('relative/path.txt')).toBe(false)
  })

  it('unwraps common POSIX login shell wrappers around agent commands', () => {
    expect(unwrapShellCommand("/bin/zsh -lc 'pnpm test --filter ui'")).toBe(
      'pnpm test --filter ui',
    )
    expect(unwrapShellCommand('/usr/bin/bash -c "git status -sb"')).toBe('git status -sb')
    expect(unwrapShellCommand('sh -lc ls')).toBe('ls')
    expect(unwrapShellCommand('pnpm build')).toBe('pnpm build')
  })
})
