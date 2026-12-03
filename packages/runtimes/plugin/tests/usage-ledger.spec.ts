import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/dsh-core'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ExternalAgent } from '../src/external-agent.js'
import { executeAcpHandleTurn } from '../src/runtime/acp-runtime.js'
import type { ExternalTurnEvent } from '../src/types.js'
import {
  AgyLiveUsageReconciler,
  decodeProtobufFields,
  findAgyDescendantConversationIds,
  locateAgyConversationAppDataDir,
  parseAgyStepMetadataUsage,
  readAgyUsageLedger,
} from '../src/runtime/agy-usage-ledger.js'
import { readCodexUsageLedger } from '../src/runtime/codex-usage-ledger.js'

function encodeVarint(value: bigint | number): number[] {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  const out: number[] = []
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) byte |= 0x80
    out.push(byte)
  } while (v > 0n)
  return out
}

function encodeVarintField(fieldNumber: number, value: bigint | number): Uint8Array {
  return Uint8Array.from([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)])
}

function encodeBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const header = [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(payload.length)]
  const out = new Uint8Array(header.length + payload.length)
  out.set(header, 0)
  out.set(payload, header.length)
  return out
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function buildStepMetadataBlob(input: {
  readonly timestampSec: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly reasoningTokens?: number
}): Uint8Array {
  const tsMsg = encodeVarintField(1, input.timestampSec)
  const usageParts: Uint8Array[] = [
    encodeVarintField(1, 1468),
    encodeVarintField(2, input.inputTokens),
    encodeVarintField(3, input.outputTokens),
    encodeVarintField(6, 24),
  ]
  if (input.cacheReadTokens) {
    usageParts.push(encodeVarintField(5, input.cacheReadTokens))
  }
  if (input.reasoningTokens) {
    usageParts.push(encodeVarintField(9, input.reasoningTokens))
  }
  return concatBytes(encodeBytesField(1, tsMsg), encodeBytesField(9, concatBytes(...usageParts)))
}

function createAgyConvDb(
  dbPath: string,
  steps: ReadonlyArray<{
    readonly idx: number
    readonly stepType?: number
    readonly metadata: Uint8Array | null
  }>,
): void {
  const db = new DatabaseSync(dbPath)
  db.exec(
    'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 15, metadata BLOB)',
  )
  const stmt = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)')
  for (const s of steps) {
    stmt.run(s.idx, s.stepType ?? 15, s.metadata)
  }
  db.close()
}

function createSummaryDb(
  summaryPath: string,
  rows: ReadonlyArray<{ readonly id: string; readonly parentId: string }>,
): void {
  const db = new DatabaseSync(summaryPath)
  db.exec(
    'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL DEFAULT "")',
  )
  const stmt = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES (?, ?)',
  )
  for (const r of rows) {
    stmt.run(r.id, r.parentId)
  }
  db.close()
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wm-usage-ledger-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Agy usage ledger & live turn reconciler', () => {
  it('decodes 64-bit varints safely and extracts exact disjoint step metadata', () => {
    const bigSec = 1_796_280_000
    const blob = buildStepMetadataBlob({
      timestampSec: bigSec,
      inputTokens: 12_345,
      outputTokens: 2_500,
      cacheReadTokens: 380_000,
      reasoningTokens: 900,
    })

    const fields = decodeProtobufFields(blob)
    expect(fields.map((f) => f.fieldNumber)).toEqual([1, 9])

    const parsed = parseAgyStepMetadataUsage(blob, 0)
    expect(parsed).toEqual({
      timestampMs: bigSec * 1000,
      usage: {
        inputTokens: 12_345,
        outputTokens: 2_500,
        cacheReadTokens: 380_000,
        cacheWriteTokens: 0,
        reasoningTokens: 900,
        totalTokens: 394_845,
      },
    })
  })

  it('aggregates root conversation, compaction steps, and nested subagents while ignoring personal CLI dirs', () => {
    const root = makeTempDir()
    const geminiDir = join(root, '.gemini')
    const isolatedDir = join(geminiDir, 'dsh-agy-deadbeef-default')
    const personalDir = join(geminiDir, 'antigravity-cli')
    const probeDir = join(geminiDir, 'dsh-agy-probe-deadbeef-default-1234')
    mkdirSync(join(isolatedDir, 'conversations'), { recursive: true })
    mkdirSync(join(personalDir, 'conversations'), { recursive: true })
    mkdirSync(join(probeDir, 'conversations'), { recursive: true })

    const rootId = 'conv-root-001'
    const childId = 'conv-sub-001'
    const grandChildId = 'conv-sub-002'

    createSummaryDb(join(isolatedDir, 'conversation_summaries.db'), [
      { id: rootId, parentId: '' },
      { id: childId, parentId: rootId },
      { id: grandChildId, parentId: childId },
      { id: 'unrelated-sub', parentId: 'other-root' },
    ])

    createAgyConvDb(join(isolatedDir, 'conversations', `${rootId}.db`), [
      { idx: 0, stepType: 14, metadata: null },
      {
        idx: 1,
        stepType: 15,
        metadata: buildStepMetadataBlob({
          timestampSec: 1_796_200_000,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 90_000,
          reasoningTokens: 300,
        }),
      },
      {
        idx: 2,
        stepType: 23, // compaction step
        metadata: buildStepMetadataBlob({
          timestampSec: 1_796_200_500,
          inputTokens: 5_000,
          outputTokens: 500,
          cacheReadTokens: 500_000,
          reasoningTokens: 100,
        }),
      },
    ])
    createAgyConvDb(join(isolatedDir, 'conversations', `${childId}.db`), [
      {
        idx: 1,
        metadata: buildStepMetadataBlob({
          timestampSec: 1_796_200_100,
          inputTokens: 8_000,
          outputTokens: 800,
          cacheReadTokens: 100_000,
          reasoningTokens: 200,
        }),
      },
    ])
    createAgyConvDb(join(isolatedDir, 'conversations', `${grandChildId}.db`), [
      {
        idx: 1,
        metadata: buildStepMetadataBlob({
          timestampSec: 1_796_200_200,
          inputTokens: 4_000,
          outputTokens: 200,
          cacheReadTokens: 40_000,
          reasoningTokens: 50,
        }),
      },
    ])
    // Personal CLI dir must never be scanned when locating WorkMate sessions
    createAgyConvDb(join(personalDir, 'conversations', 'personal-only.db'), [
      {
        idx: 1,
        metadata: buildStepMetadataBlob({
          timestampSec: 1_796_200_000,
          inputTokens: 99_999,
          outputTokens: 1,
        }),
      },
    ])

    expect(locateAgyConversationAppDataDir('personal-only', { geminiDir })).toBeUndefined()
    expect(locateAgyConversationAppDataDir('../escape', { geminiDir })).toBeUndefined()
    expect(findAgyDescendantConversationIds(isolatedDir, rootId)).toEqual([childId, grandChildId])

    const full = readAgyUsageLedger(rootId, { geminiDir })
    expect(full).toBeDefined()
    expect(full?.entries).toHaveLength(4)
    expect(full?.totalUsage).toEqual({
      inputTokens: 27_000,
      outputTokens: 2_500,
      cacheReadTokens: 730_000,
      cacheWriteTokens: 0,
      reasoningTokens: 650,
      totalTokens: 759_500,
    })

    // Window filtering excludes steps outside [sinceMs, untilMs)
    const filtered = readAgyUsageLedger(rootId, {
      geminiDir,
      sinceMs: 1_796_200_150_000,
      untilMs: 1_796_200_400_000,
    })
    expect(filtered?.entries).toHaveLength(1)
    expect(filtered?.totalUsage.totalTokens).toBe(44_200)
  })

  it('reconciles steered turns, aborted/timed-out turns, subagents, and SQLite write lag without double-counting', () => {
    let diskCumulative: TokenUsage = {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 900_000,
      cacheWriteTokens: 0,
      reasoningTokens: 2_000,
      totalTokens: 1_010_000,
    }
    const reconciler = new AgyLiveUsageReconciler({
      readLedger: (externalId) => ({
        externalId,
        totalUsage: diskCumulative,
        entries: [],
      }),
    })

    // Turn 1 (resumed session): seeds baseline at 1_010_000 so prior turns are never re-billed.
    // Simulated mid-turn steer: real turn consumed +40M (pre-steer) + 1.1M (post-steer),
    // but ACP only reported the 1.1M post-steer slice.
    const base1 = reconciler.beginTurn('/tmp/agy-app', 'conv-1')
    diskCumulative = {
      inputTokens: 500_000,
      outputTokens: 50_000,
      cacheReadTokens: 41_560_000,
      cacheWriteTokens: 0,
      reasoningTokens: 12_000,
      totalTokens: 42_110_000,
    }
    const turn1 = reconciler.reconcileTurnEnd('/tmp/agy-app', 'conv-1', base1, {
      inputTokens: 20_000,
      outputTokens: 4_000,
      cacheReadTokens: 1_076_000,
      cacheWriteTokens: 0,
      reasoningTokens: 1_000,
      totalTokens: 1_100_000,
    })
    expect(turn1?.totalTokens).toBe(41_100_000)
    expect(turn1?.cacheReadTokens).toBe(40_660_000)

    // Turn 2: times out / aborts so ACP only reports a tiny context fallback (200K, 0 output);
    // ledger has 38M of completed steps + subagent calls.
    const base2 = reconciler.beginTurn('/tmp/agy-app', 'conv-1')
    diskCumulative = {
      inputTokens: 900_000,
      outputTokens: 150_000,
      cacheReadTokens: 79_060_000,
      cacheWriteTokens: 0,
      reasoningTokens: 32_000,
      totalTokens: 80_110_000,
    }
    const turn2 = reconciler.reconcileTurnEnd('/tmp/agy-app', 'conv-1', base2, {
      inputTokens: 200_000,
      outputTokens: 0,
    })
    expect(turn2?.totalTokens).toBe(38_000_000)
    expect(turn2?.outputTokens).toBe(100_000)

    // Turn 3: SQLite lags behind ACP by 500K at Turn 3 end, then catches up on Turn 4.
    // Total reported across Turn 3 + Turn 4 must equal the exact true sum (no double-count!).
    const base3 = reconciler.beginTurn('/tmp/agy-app', 'conv-1')
    // Disk only shows +500K so far, while ACP returned +1_000_000
    diskCumulative = {
      inputTokens: 910_000,
      outputTokens: 155_000,
      cacheReadTokens: 79_545_000,
      cacheWriteTokens: 0,
      reasoningTokens: 33_000,
      totalTokens: 80_610_000,
    }
    const turn3 = reconciler.reconcileTurnEnd('/tmp/agy-app', 'conv-1', base3, {
      inputTokens: 20_000,
      outputTokens: 10_000,
      cacheReadTokens: 970_000,
      cacheWriteTokens: 0,
      reasoningTokens: 2_000,
      totalTokens: 1_000_000,
    })
    expect(turn3?.totalTokens).toBe(1_000_000)

    // Turn 4: disk now reflects Turn 3's lagging 500K + Turn 4's actual 600K = +1.1M over stale disk,
    // which is exactly +600K over Turn 3's advanced watermark!
    const base4 = reconciler.beginTurn('/tmp/agy-app', 'conv-1')
    diskCumulative = {
      inputTokens: 930_000,
      outputTokens: 165_000,
      cacheReadTokens: 80_615_000,
      cacheWriteTokens: 0,
      reasoningTokens: 35_000,
      totalTokens: 81_710_000,
    }
    const turn4 = reconciler.reconcileTurnEnd('/tmp/agy-app', 'conv-1', base4, {
      inputTokens: 10_000,
      outputTokens: 5_000,
      cacheReadTokens: 585_000,
      cacheWriteTokens: 0,
      reasoningTokens: 1_000,
      totalTokens: 600_000,
    })
    expect(turn4?.totalTokens).toBe(600_000)
  })
})

describe('Codex rollout usage ledger', () => {
  it('parses rollout JSONL cumulative deltas with disjoint cache normalization', () => {
    const codexHome = makeTempDir()
    const now = new Date()
    const yyyy = String(now.getFullYear())
    const mm = String(now.getMonth() + 1).padStart(2, '0')
    const dd = String(now.getDate()).padStart(2, '0')
    const dayDir = join(codexHome, 'sessions', yyyy, mm, dd)
    mkdirSync(dayDir, { recursive: true })

    const threadId = '01a23999-test-7777-8888-abcdef123456'
    const t1 = new Date(now.getTime() - 60_000).toISOString()
    const t2 = new Date(now.getTime() - 30_000).toISOString()
    const lines = [
      JSON.stringify({ timestamp: t1, type: 'session_meta', payload: { id: threadId } }),
      JSON.stringify({ timestamp: t1, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
      JSON.stringify({
        timestamp: t1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 24_645,
              cached_input_tokens: 0,
              cache_write_input_tokens: 24_642,
              output_tokens: 108,
              reasoning_output_tokens: 0,
              total_tokens: 24_753,
            },
          },
        },
      }),
      // Duplicate emission of same total_token_usage should be ignored
      JSON.stringify({
        timestamp: t1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 24_645,
              cached_input_tokens: 0,
              cache_write_input_tokens: 24_642,
              output_tokens: 108,
              reasoning_output_tokens: 0,
              total_tokens: 24_753,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: t2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 52_338,
              cached_input_tokens: 24_642,
              cache_write_input_tokens: 27_690,
              output_tokens: 477,
              reasoning_output_tokens: 157,
              total_tokens: 52_815,
            },
          },
        },
      }),
    ]
    writeFileSync(
      join(dayDir, `rollout-${yyyy}-${mm}-${dd}T10-00-00-${threadId}.jsonl`),
      `${lines.join('\n')}\n`,
      'utf8',
    )

    const snap = readCodexUsageLedger(threadId, { codexHome })
    expect(snap).toBeDefined()
    expect(snap?.entries).toHaveLength(2)
    expect(snap?.entries[0]?.model).toBe('gpt-6.1-sol')
    expect(snap?.totalUsage).toEqual({
      inputTokens: 6,
      outputTokens: 477,
      cacheReadTokens: 24_642,
      cacheWriteTokens: 27_690,
      reasoningTokens: 157,
      totalTokens: 52_815,
    })
  })
})

describe('executeAcpHandleTurn live usage reconciliation', () => {
  const fakeCtx = {} as Context
  const fakeAgent = {} as ExternalAgent

  it('replaces steered post-steer ACP usage with single reconciled ledger delta and reconciles thrown turns', async () => {
    let diskCumulative: TokenUsage = {
      inputTokens: 10_000,
      outputTokens: 1_000,
      cacheReadTokens: 90_000,
      cacheWriteTokens: 0,
      reasoningTokens: 200,
      totalTokens: 101_000,
    }
    const reconciler = new AgyLiveUsageReconciler({
      readLedger: (externalId) => ({
        externalId,
        totalUsage: diskCumulative,
        entries: [],
      }),
    })
    const reconcileCtx = {
      reconciler,
      appDataDir: '/tmp/agy-app',
      externalId: 'conv-turn-1',
    }

    // 1) Steered completion: ACP emits only 1.1M post-steer usage, ledger grew by +15M total
    const events1: ExternalTurnEvent[] = []
    const res1 = await executeAcpHandleTurn(
      fakeCtx,
      fakeAgent,
      {
        setModel: async () => {},
        setThoughtLevel: async () => {},
        runTurn: async (_blocks, callbacks) => {
          diskCumulative = {
            inputTokens: 110_000,
            outputTokens: 11_000,
            cacheReadTokens: 14_980_000,
            cacheWriteTokens: 0,
            reasoningTokens: 2_200,
            totalTokens: 15_101_000,
          }
          const postSteerUsage: TokenUsage = {
            inputTokens: 5_000,
            outputTokens: 500,
            cacheReadTokens: 1_094_500,
            cacheWriteTokens: 0,
            reasoningTokens: 100,
            totalTokens: 1_100_000,
          }
          callbacks.onEvent({ type: 'text-delta', text: 'done' })
          callbacks.onEvent({ type: 'usage', usage: postSteerUsage })
          return { stopReason: 'end_turn', usage: postSteerUsage }
        },
      },
      {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() }],
        modelChangedSinceStart: false,
      },
      (event) => events1.push(event),
      new AbortController().signal,
      reconcileCtx,
    )

    const usageEvents1 = events1.filter((e) => e.type === 'usage')
    expect(usageEvents1).toHaveLength(1)
    expect(usageEvents1[0]?.usage.totalTokens).toBe(15_000_000)
    expect(res1.status).toBe('completed')
    expect(res1.usage?.totalTokens).toBe(15_000_000)

    // 2) Thrown timeout/abort: ACP emits nothing before throwing, ledger grew by +9M
    const events2: ExternalTurnEvent[] = []
    await expect(
      executeAcpHandleTurn(
        fakeCtx,
        fakeAgent,
        {
          setModel: async () => {},
          setThoughtLevel: async () => {},
          runTurn: async () => {
            diskCumulative = {
              inputTokens: 210_000,
              outputTokens: 21_000,
              cacheReadTokens: 23_870_000,
              cacheWriteTokens: 0,
              reasoningTokens: 4_200,
              totalTokens: 24_101_000,
            }
            throw new Error('ACP turn timed out')
          },
        },
        {
          messages: [{ role: 'user', content: [{ type: 'text', text: 'long task' }], timestamp: Date.now() }],
          modelChangedSinceStart: false,
        },
        (event) => events2.push(event),
        new AbortController().signal,
        reconcileCtx,
      ),
    ).rejects.toThrow('ACP turn timed out')

    const usageEvents2 = events2.filter((e) => e.type === 'usage')
    expect(usageEvents2).toHaveLength(1)
    expect(usageEvents2[0]?.usage.totalTokens).toBe(9_000_000)
    expect(usageEvents2[0]?.usage.outputTokens).toBe(10_000)
  })
})
