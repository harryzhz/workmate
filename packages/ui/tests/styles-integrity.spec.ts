import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureLarkUiStyles } from '../src/styles.js'

const UI_SRC_DIR = resolve(import.meta.dirname, '..', 'src')

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full))
    } else if (entry.name.endsWith('.tsx')) {
      files.push(full)
    }
  }
  return files
}

function captureInjectedCss(): string {
  const appended: Array<{ id?: string; textContent?: string }> = []
  vi.stubGlobal('document', {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '' }),
    head: {
      appendChild: (node: { id?: string; textContent?: string }) => {
        appended.push(node)
        return node
      },
    },
  })
  ensureLarkUiStyles()
  expect(appended).toHaveLength(1)
  return appended[0].textContent ?? ''
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('UI stylesheet integrity', () => {
  it('defines every fb-* CSS class referenced in TSX className expressions', () => {
    const css = captureInjectedCss()
    const defined = new Set([...css.matchAll(/\.(fb-[a-z0-9_-]+)/gi)].map((m) => m[1]))
    const missing: Array<{ cls: string; file: string }> = []

    for (const file of collectSourceFiles(UI_SRC_DIR)) {
      const content = readFileSync(file, 'utf8')
      // Match className="..." or className={...} single/multi-line expressions (up to 300 chars)
      for (const attr of content.matchAll(/className\s*=\s*(?:"([^"]+)"|'([^']+)'|\{([^}]{1,300})\})/g)) {
        const expr = attr[1] ?? attr[2] ?? attr[3] ?? ''
        // Extract string literals inside JSX expressions or full static class lists
        const literals = attr[3]
          ? [...expr.matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1])
          : [expr]
        for (const lit of literals) {
          for (const token of lit.replace(/\$\{[^}]*\}?/g, ' ').split(/\s+/)) {
            if (!/^fb-[a-z0-9_-]+$/i.test(token) || token.endsWith('-')) continue
            if (!defined.has(token)) {
              missing.push({ cls: token, file: file.replace(`${UI_SRC_DIR}/`, '') })
            }
          }
        }
      }
    }

    expect(missing).toEqual([])
  })

  it('orders shared .fb-schedule-dialog shell rules before specialized dialog overrides', () => {
    const css = captureInjectedCss()
    const baseIdx = css.indexOf('.fb-schedule-dialog.fb-schedule-dialog')
    const memoryIdx = css.indexOf('.fb-memory-dialog.fb-memory-dialog')
    const createBotIdx = css.indexOf('.fb-create-bot-dialog.fb-create-bot-dialog')

    expect(baseIdx).toBeGreaterThan(-1)
    expect(memoryIdx).toBeGreaterThan(baseIdx)
    expect(createBotIdx).toBeGreaterThan(baseIdx)

    expect(css).toContain('.fb-schedule-dialog-head')
    expect(css).toContain('.fb-schedule-dialog-title')
    expect(css).toContain('.fb-schedule-dialog-sub')
    expect(css).toContain('.fb-schedule-dialog-body')
    expect(css).toContain('.fb-schedule-dialog-foot')
    expect(css).toContain('.fb-schedule-dialog-foot button')
    expect(css).toContain('.fb-history-empty .fb-dialog-error { margin-right: 0; }')
  })
})
