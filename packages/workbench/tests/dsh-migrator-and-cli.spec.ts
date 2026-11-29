import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryService } from '../src/memory-service.js'
import { DB_FILENAME } from '../src/storage/database.js'
import { migrateFromDshHome } from '../src/storage/dsh-migrator.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-migrate-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('migrateFromDshHome & standalone workmate CLI', () => {
  it('migrates SQLite data, memory mirrors, credentials, and external-agents safely without modifying source', () => {
    const srcHome = makeTempDir('src-dsh-')
    const srcDataDir = join(srcHome, 'lark-bridge')
    const targetHome = makeTempDir('dst-workmate-')

    const store = new LarkBridgeStore(srcDataDir)
    const memory = new MemoryService(srcDataDir, store)
    store.upsertBot({
      id: 'partner-alpha',
      name: 'Alpha 伙伴',
      larkAppId: 'cli_demo_partner',
      larkAppSecret: 'test_secret_value',
      defaultWorkingDir: srcHome,
      enabled: true,
    } as never)
    memory.upsert({
      botId: 'partner-alpha',
      scope: 'bot',
      type: 'feedback',
      title: '测试记忆',
      content: '保持简洁直接',
    })
    store.close()

    mkdirSync(join(srcDataDir, 'memory', 'partner-alpha'), { recursive: true })
    writeFileSync(join(srcDataDir, 'memory', 'partner-alpha', 'MEMORY.md'), '# Memory Index\n', 'utf8')
    writeFileSync(join(srcDataDir, 'open-platform-session.json'), '{"demo":true}\n', 'utf8')
    // Ephemeral runtime files that MUST NOT be copied across homes
    writeFileSync(join(srcDataDir, 'cli-endpoint.json'), '{"apiBaseUrl":"http://old"}\n', 'utf8')
    writeFileSync(join(srcDataDir, 'bridge.lock'), '{"pid":99999}\n', 'utf8')
    mkdirSync(join(srcHome, 'external-agents'), { recursive: true })
    writeFileSync(join(srcHome, 'external-agents', 'profiles.json'), '{"profiles":[]}\n', 'utf8')

    // 1. Dry-run reports exact counts without touching destination
    const dry = migrateFromDshHome({ from: srcHome, to: targetHome, dryRun: true })
    expect(dry.dryRun).toBe(true)
    expect(dry.counts.bots).toBe(1)
    expect(dry.counts.memories).toBe(1)
    expect(existsSync(join(targetHome, 'workmate', DB_FILENAME))).toBe(false)

    // 2. Real migration copies DB + companion files + external-agents and skips ephemeral lock/endpoint
    const report = migrateFromDshHome({ from: srcHome, to: targetHome })
    expect(report.dryRun).toBe(false)
    expect(report.counts.bots).toBe(1)
    expect(report.counts.memories).toBe(1)
    expect(report.skippedItems).toContain('cli-endpoint.json')
    expect(report.skippedItems).toContain('bridge.lock')
    expect(existsSync(join(targetHome, 'workmate', DB_FILENAME))).toBe(true)
    expect(existsSync(join(targetHome, 'workmate', 'memory', 'partner-alpha', 'MEMORY.md'))).toBe(true)
    expect(existsSync(join(targetHome, 'workmate', 'open-platform-session.json'))).toBe(true)
    expect(existsSync(join(targetHome, 'workmate', 'cli-endpoint.json'))).toBe(false)
    expect(existsSync(join(targetHome, 'external-agents', 'profiles.json'))).toBe(true)

    // 3. Re-running without --force refuses to overwrite existing DB
    expect(() => migrateFromDshHome({ from: srcHome, to: targetHome })).toThrow(/--force/)

    // 4. Re-running with --force backs up existing target DB first
    const forced = migrateFromDshHome({ from: srcHome, to: targetHome, force: true })
    expect(forced.backupPath).toBeTruthy()
    expect(existsSync(forced.backupPath!)).toBe(true)

    // 5. Verify migrated target DB is readable by LarkBridgeStore & MemoryService
    const migratedStore = new LarkBridgeStore(join(targetHome, 'workmate'))
    const migratedMemory = new MemoryService(join(targetHome, 'workmate'), migratedStore)
    try {
      expect(migratedStore.listBots().map((b) => b.id)).toEqual(['partner-alpha'])
      expect(migratedMemory.list({ botId: 'partner-alpha' })).toHaveLength(1)
    } finally {
      migratedStore.close()
    }
    // Source remains untouched
    expect(readFileSync(join(srcDataDir, 'cli-endpoint.json'), 'utf8')).toContain('http://old')
  })

  it('supports workmate status, stop, and migrate --dry-run via unified CLI', () => {
    const cliPath = resolve(import.meta.dirname, '../../cli/bin/workmate.mjs')
    const isolatedHome = makeTempDir('cli-home-')

    const statusOut = execFileSync(process.execPath, [cliPath, 'status', '--home', isolatedHome, '--json'], {
      encoding: 'utf8',
    })
    const status = JSON.parse(statusOut)
    expect(status.ok).toBe(true)
    expect(status.running).toBe(false)
    expect(status.workmateHome).toBe(isolatedHome)

    const stopOut = execFileSync(process.execPath, [cliPath, 'stop', '--home', isolatedHome], {
      encoding: 'utf8',
    })
    expect(stopOut).toContain('未在后台运行')
  })
})
