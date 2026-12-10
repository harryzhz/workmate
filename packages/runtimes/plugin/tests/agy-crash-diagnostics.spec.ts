import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  composeRuntimeCrashRecoveryPrompt,
  extractAgyFatalLogSummary,
  findAgyPidLogFile,
  readAgyExitLogDiagnostics,
  resolveAgyLogLocation,
} from '../src/runtime/agy-crash-diagnostics.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('agy-crash-diagnostics', () => {
  it('resolves log directory across default, --app-data-dir, --gemini-dir, --cli_dir_name, and --log-file', () => {
    const fakeHome = makeTempDir('agy-diag-home-')
    const env = { HOME: fakeHome }

    expect(resolveAgyLogLocation({ env }).logDir).toBe(
      join(fakeHome, '.gemini', 'antigravity-cli', 'log'),
    )
    expect(
      resolveAgyLogLocation({
        args: ['acp', '--stdio', '--app-data-dir', 'dsh-agy-12345678-default'],
        env,
      }).logDir,
    ).toBe(join(fakeHome, '.gemini', 'dsh-agy-12345678-default', 'log'))

    expect(
      resolveAgyLogLocation({
        args: ['acp', '--app_data_dir=custom-pool', '--gemini-dir', join(fakeHome, '.alt-gemini'), '--cli_dir_name', 'cli'],
        env,
      }).logDir,
    ).toBe(join(fakeHome, '.alt-gemini', 'custom-pool', 'cli', 'log'))

    const explicitFile = join(fakeHome, 'override.log')
    expect(
      resolveAgyLogLocation({
        args: ['acp', `--log-file=${explicitFile}`],
        env,
      }).logFile,
    ).toBe(explicitFile)
  })

  it('finds the newest acp-server-*-<pid>.log matching pid and rejects invalid pids', () => {
    const logDir = makeTempDir('agy-diag-logs-')
    const older = join(logDir, 'acp-server-20261208_100000-19944.log')
    const newer = join(logDir, 'acp-server-20261209_154100-19944.log')
    const otherPid = join(logDir, 'acp-server-20261209_154105-99999.log')

    writeFileSync(older, 'old\n')
    writeFileSync(newer, 'new\n')
    writeFileSync(otherPid, 'other\n')
    utimesSync(older, new Date('2026-12-08T10:00:00Z'), new Date('2026-12-08T10:00:00Z'))
    utimesSync(newer, new Date('2026-12-09T15:41:00Z'), new Date('2026-12-09T15:41:00Z'))

    expect(findAgyPidLogFile(logDir, 19944)).toBe(newer)
    expect(findAgyPidLogFile(logDir, 12345)).toBeUndefined()
    expect(findAgyPidLogFile(logDir, 0)).toBeUndefined()
    expect(findAgyPidLogFile(logDir, -1)).toBeUndefined()
  })

  it('extracts EBADF and fatal log tail lines while filtering benign startup noise and omitting host paths', () => {
    const fakeHome = makeTempDir('agy-diag-ebadf-')
    const appDirName = 'dsh-agy-abcdef12-default'
    const logDir = join(fakeHome, '.gemini', appDirName, 'log')
    mkdirSync(logDir, { recursive: true })
    const logName = 'acp-server-20261209_154100-19944.log'
    const logPath = join(logDir, logName)
    writeFileSync(
      logPath,
      [
        'I1209 15:41:00.100000       1 serve.go:30] Starting ACP server (pid 19944)',
        'E1209 15:41:00.200000     100 launcher.go:279] Failed to resolve GeminiDir ".gemini": .gemini must be an absolute path: path is not absolute, falling back to default',
        'I1209 18:27:16.725913  102486 cascade_manager.go:2968] Cancel requested for cascade demo-id (kill_background_tasks=true)',
        'E1209 18:27:16.726022       1 serve.go:53] ACP server run error: read /dev/stdin: bad file descriptor',
        'I1209 18:27:16.779421  141102 server.go:5382] Language server shutting down',
        'Error: read /dev/stdin: bad file descriptor',
      ].join('\n'),
    )

    const diag = readAgyExitLogDiagnostics({
      pid: 19944,
      args: ['acp', '--stdio', '--app-data-dir', appDirName],
      env: { HOME: fakeHome },
    })

    expect(diag).toBeDefined()
    expect(diag).toContain(`[${logName}]`)
    expect(diag).toContain('ACP server run error: read /dev/stdin: bad file descriptor')
    expect(diag).toContain('Error: read /dev/stdin: bad file descriptor')
    expect(diag).not.toContain('Failed to resolve GeminiDir')
    expect(diag).not.toContain(fakeHome)
  })

  it('reads only bounded file tail, returns undefined when tail has only info lines, and includes panic context bounded by maxChars', () => {
    const fakeHome = makeTempDir('agy-diag-large-')
    const appDir = join(fakeHome, '.gemini', 'dsh-agy-00000001-default')
    const logDir = join(appDir, 'log')
    mkdirSync(logDir, { recursive: true })

    // Old error way past the tail window, followed by >20 KiB of normal info lines.
    const infoOnlyFile = join(logDir, 'acp-server-20261210_010000-5555.log')
    const filler = Array.from(
      { length: 400 },
      (_, i) => `I1210 01:00:01.000000 10 server.go:238] normal heartbeat entry #${i} padding-text-for-size`,
    ).join('\n')
    writeFileSync(
      infoOnlyFile,
      `E1210 01:00:00.000000 1 old.go:1] stale error far before tail\n${filler}\n`,
    )
    expect(
      readAgyExitLogDiagnostics({
        pid: 5555,
        appDataDir: appDir,
        maxTailBytes: 4096,
      }),
    ).toBeUndefined()

    // Panic summary preserves up to 2 stack context lines and enforces maxChars.
    const panicSummary = extractAgyFatalLogSummary(
      [
        'I1210 02:00:00.000000 1 server.go:200] running',
        'panic: runtime error: invalid memory address or nil pointer dereference',
        'goroutine 42 [running]:',
        'example.com/pkg/acp.(*Server).Handle(0x0)',
        'example.com/pkg/acp.mainLoop()',
      ].join('\n'),
      140,
    )
    expect(panicSummary).toBeDefined()
    expect(panicSummary).toContain('panic: runtime error:')
    expect(panicSummary).toContain('goroutine 42 [running]:')
    expect(panicSummary!.length).toBeLessThanOrEqual(140)
  })

  it('formats distinct crash recovery prompts for mid-turn vs zero-event recovery', () => {
    const midTurn = composeRuntimeCrashRecoveryPrompt({
      attempt: 1,
      hadPriorEvents: true,
      sameExternalSession: true,
    })
    const zeroEvent = composeRuntimeCrashRecoveryPrompt({
      attempt: 1,
      hadPriorEvents: false,
      sameExternalSession: true,
    })
    expect(midTurn).toContain('<runtime_crash_recovery attempt="1">')
    expect(midTurn).toContain('直接从中断处接着完成本轮用户原始请求')
    expect(zeroEvent).toContain('若历史中尚未落盘，请按下方原始请求直接完成')
  })
})
