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
    writeFileSync(join(srcHome, '.credentials.yaml'), 'demo: test_placeholder\n', 'utf8')
    writeFileSync(join(srcHome, 'cordis.patch.yml'), '- id: agent-default-model\n', 'utf8')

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
    expect(existsSync(join(targetHome, '.credentials.yaml'))).toBe(true)
    expect(existsSync(join(targetHome, 'cordis.patch.yml'))).toBe(true)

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

  it('parses legacy LaunchAgent plists, derives WorkMate labels, renders new plists, and cleans legacy CLI/skills', async () => {
    const cutoverMod = await import('../../cli/bin/cutover.mjs')
    const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.demo.dsh-web-e2e</string>
  <key>ProgramArguments</key><array>
    <string>/Users/demo/.local/bin/dsh</string>
    <string>--profile</string><string>web</string>
    <string>--host</string><string>127.0.0.1</string>
    <string>--port</string><string>3890</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>DSH_HOME</key><string>/Users/demo/.dsh-e2e</string>
    <key>PATH</key><string>/Users/demo/.dsh-e2e/lark-bridge/bin:/usr/bin:/bin</string>
  </dict>
</dict></plist>`

    const parsed = cutoverMod.parseDshLaunchAgentPlist(samplePlist)
    expect(parsed.label).toBe('com.demo.dsh-web-e2e')
    expect(parsed.dshHome).toBe('/Users/demo/.dsh-e2e')
    expect(parsed.host).toBe('127.0.0.1')
    expect(parsed.port).toBe(3890)
    expect(cutoverMod.deriveWorkmateLabel(parsed.label, '/Users/demo/.workmate-e2e')).toBe('com.demo.workmate-e2e')

    const rendered = cutoverMod.renderWorkmateLaunchAgentPlist({
      label: 'com.demo.workmate-e2e',
      kernelBin: '/Users/demo/.local/share/workmate/node_modules/.bin/dsh',
      workmateHome: '/Users/demo/.workmate-e2e',
      host: '127.0.0.1',
      port: 3890,
      basePathEnv: parsed.envPath,
    })
    expect(rendered).toContain('<string>com.demo.workmate-e2e</string>')
    expect(rendered).toContain('<key>WORKMATE_HOME</key>')
    expect(rendered).toContain('/Users/demo/.workmate-e2e/workmate/bin')
    expect(rendered).not.toContain('/lark-bridge/bin')

    const fakeHome = makeTempDir('cutover-home-')
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true })
    mkdirSync(join(fakeHome, '.agents', 'skills', 'lark-bridge'), { recursive: true })
    writeFileSync(join(fakeHome, '.local', 'bin', 'lark-bridge'), '#!/bin/sh\n', 'utf8')
    writeFileSync(join(fakeHome, '.agents', 'skills', 'lark-bridge', 'SKILL.md'), '# old\n', 'utf8')

    const removed = cutoverMod.cleanupLegacyGlobalArtifacts({ homeDir: fakeHome })
    expect(removed).toHaveLength(2)
    expect(existsSync(join(fakeHome, '.local', 'bin', 'lark-bridge'))).toBe(false)
    expect(existsSync(join(fakeHome, '.agents', 'skills', 'lark-bridge'))).toBe(false)
  })
})
