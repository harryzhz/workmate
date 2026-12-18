import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { InboxState, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  appendPluginRecord,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type {
  AcpCatalogSnapshot,
  AcpRuntimeOptions,
  AcpSessionHandle,
  AcpStartOptions,
} from '@workmate/runtime-acp'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: (session: Session, type: string, data: unknown) =>
      (
        session as unknown as {
          append: (t: string, d: unknown, opts?: { ignorable?: boolean }) => unknown
        }
      ).append(type, data, { ignorable: true }),
  }
})

import { ExternalAgent } from '../src/external-agent.js'
import { AcpRuntimePool, type AcpPoolClientLike } from '../src/runtime/acp-pool.js'
import { createAcpRuntime } from '../src/runtime/acp-runtime.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'
import { EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE } from '../src/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class FakePoolClient implements AcpPoolClientLike {
  isConnected = true
  closed = false
  cachedCatalog: AcpCatalogSnapshot | undefined = {
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    modes: [],
    currentModelId: 'gemini-4-neon',
  }
  private readonly openSet = new Set<string>()
  private seq = 0

  constructor(readonly options: AcpRuntimeOptions) {}

  get activeSessionCount(): number {
    return this.openSet.size
  }

  get inFlightTurnCount(): number {
    return 0
  }

  async openSession(startOptions: AcpStartOptions = {}): Promise<AcpSessionHandle> {
    const sid = startOptions.sessionId ?? `ext_sess_${++this.seq}`
    this.openSet.add(sid)
    const self = this
    return {
      sessionId: sid,
      get isOpen(): boolean {
        return self.isConnected && self.openSet.has(sid)
      },
      get catalog(): AcpCatalogSnapshot | undefined {
        return self.cachedCatalog
      },
      async setModel() {},
      async setThoughtLevel() {},
      async setMode() {},
      async runTurn(_prompt, handlers) {
        handlers?.onEvent?.({ type: 'text-delta', text: 'reentrant-ok' })
        return { text: 'reentrant-ok', stopReason: 'end_turn' }
      },
      async close() {
        self.openSet.delete(sid)
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.isConnected = false
    this.openSet.clear()
  }
}

function createMemorySession(id: string, agentPreset: string) {
  const events: SessionEvent[] = []
  let seq = 0
  const modelState: {
    lastUsed: ModelSelectionProjectionState['lastUsed']
    pending: ModelSelectionProjectionState['pending']
  } = { lastUsed: null, pending: null }
  const inboxState: { 'next-turn': unknown[]; 'next-step': unknown[] } = {
    'next-turn': [],
    'next-step': [],
  }

  const fold = (ev: { type?: string; data?: Record<string, unknown> }) => {
    if (ev.type === 'agent/inbox/spliced' && ev.data) {
      const target = ev.data.target as 'next-turn' | 'next-step'
      const start = Number(ev.data.start ?? 0)
      const removedCount = Number(ev.data.removedCount ?? 0)
      const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
      inboxState[target].splice(start, removedCount, ...inserted)
    }
  }

  const session = {
    id: brandString<SessionId>(id),
    header: { id: brandString<SessionId>(id), cwd: '/workspace/demo', agentPreset },
    snapshotEvents: () => [...events],
    append: (type: string, data: unknown, opts?: { ignorable?: boolean }) => {
      const ev = {
        seq: seq++,
        time: Date.now(),
        type,
        data,
        ...(opts?.ignorable ? { ignorable: true } : {}),
      } as unknown as SessionEvent
      events.push(ev)
      fold(ev as unknown as { type?: string; data?: Record<string, unknown> })
      return ev
    },
  } as unknown as Session
  return {
    session,
    projections: {
      modelSelection: () => ({ lastUsed: modelState.lastUsed, pending: modelState.pending }),
      inbox: () =>
        ({
          'next-turn': [...inboxState['next-turn']],
          'next-step': [...inboxState['next-step']],
        }) as unknown as InboxState,
    },
  }
}

describe('PR-2 AcpRuntimePool re-entrant borrow & hard-drain fail-fast (single-process --app-data-dir exclusivity)', () => {
  it('allows allowRetiringBorrow: true to borrow a healthy soft-retiring entry past softBorrowMaxWindowMs without spawning a second process', async () => {
    const fakeHome = makeTempDir('agy-reentrant-soft-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find(
      (s) => s.id === 'agy',
    )!
    const clients: FakePoolClient[] = []
    const logs: string[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-reentrant-soft/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 25,
      softBorrowMaxWindowMs: 40,
      hardDrainTimeoutMs: 60_000,
      logger: (m) => logs.push(m),
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        clients.push(client)
        return client
      },
    })

    // Parent turn holds an active session on the pool process
    const parent = await pool.openSession(undefined, { cwd: '/workspace/parent' })
    expect(clients).toHaveLength(1)
    expect(clients[0]!.activeSessionCount).toBe(1)

    // Entry enters soft retirement and exceeds softBorrowMaxWindowMs (40ms)
    const drain = pool.retireAllEntriesByKey('soft').get('agy')!
    await new Promise((resolve) => setTimeout(resolve, 60))

    // Normal caller without allowRetiringBorrow declines soft-borrow and blocks on drain
    let normalResolved = false
    const normalOpen = pool.openSession(undefined, { cwd: '/workspace/normal' }).then((s) => {
      normalResolved = true
      return s
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(normalResolved).toBe(false)
    expect(clients).toHaveLength(1)

    // Re-entrant peer-ask caller with allowRetiringBorrow: true immediately borrows the SAME healthy process
    const child = await pool.openSession(
      undefined,
      { cwd: '/workspace/peer-ask' },
      undefined,
      undefined,
      { allowRetiringBorrow: true },
    )
    expect(child.borrowedFromRetiring).toBe(true)
    expect(clients).toHaveLength(1) // Strictly single process for --app-data-dir!
    expect(clients[0]!.activeSessionCount).toBe(2)
    expect(logs.some((m) => m.includes('re-entrant caller borrowing healthy soft-retiring'))).toBe(
      true,
    )

    // Child finishes and releases, then parent finishes and releases -> old process closes cleanly, normal caller gets Gen-2
    await child.release()
    await parent.release()
    await drain
    expect(clients[0]!.closed).toBe(true)

    const freshNormal = await normalOpen
    expect(normalResolved).toBe(true)
    expect(freshNormal.borrowedFromRetiring).toBeUndefined()
    expect(clients).toHaveLength(2)

    await freshNormal.release()
    await pool.disposeAll()
  })

  it('allows allowRetiringBorrow: true to borrow a healthy soft-retiring predecessor pool past softBorrowMaxWindowMs', async () => {
    const fakeHome = makeTempDir('agy-reentrant-pred-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find(
      (s) => s.id === 'agy',
    )!
    const gen1Clients: FakePoolClient[] = []
    const gen2Clients: FakePoolClient[] = []

    const pool1 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-reentrant-pred/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 15,
      softBorrowMaxWindowMs: 35,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        gen1Clients.push(c)
        return c
      },
    })
    const parentGen1 = await pool1.openSession(undefined, { cwd: '/workspace/parent-gen1' })

    const pool2 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-reentrant-pred/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 15,
      softBorrowMaxWindowMs: 35,
      predecessorPool: pool1,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        gen2Clients.push(c)
        return c
      },
    })

    // Exceed predecessor soft-borrow window (35ms)
    await new Promise((resolve) => setTimeout(resolve, 55))

    // Re-entrant caller on Gen-2 borrows healthy Gen-1 directly without spawning Gen-2 or deadlocking
    const borrowed = await pool2.openSession(
      undefined,
      { cwd: '/workspace/peer-ask-pred' },
      undefined,
      undefined,
      { allowRetiringBorrow: true },
    )
    expect(borrowed.borrowedFromRetiring).toBe(true)
    expect(gen1Clients).toHaveLength(1)
    expect(gen1Clients[0]!.activeSessionCount).toBe(2)
    expect(gen2Clients).toHaveLength(0)

    await borrowed.release()
    await parentGen1.release()
    await pool2.disposeAll()
  })

  it('fails fast on a busy hard-draining entry when allowRetiringBorrow: true (zero 60s deadlock, zero duplicate process)', async () => {
    const fakeHome = makeTempDir('agy-reentrant-hard-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find(
      (s) => s.id === 'agy',
    )!
    const clients: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-reentrant-hard/external-agents',
      idleEvictMs: 60_000,
      hardDrainTimeoutMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        clients.push(client)
        return client
      },
    })

    const parent = await pool.openSession(undefined, { cwd: '/workspace/parent-hard' })
    expect(clients).toHaveLength(1)

    // Hard-retire while parent session is active
    pool.invalidateProfile(undefined)

    const t0 = Date.now()
    await expect(
      pool.openSession(undefined, { cwd: '/workspace/peer-ask-hard' }, undefined, undefined, {
        allowRetiringBorrow: true,
      }),
    ).rejects.toThrow(/hard-draining; retry or use peer handoff/)
    const elapsedMs = Date.now() - t0
    expect(elapsedMs).toBeLessThan(1_000)
    expect(clients).toHaveLength(1) // Never spawns a second conflicting process

    await parent.release()
    await pool.disposeAll()
  })

  it('plumbs EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE(allowRetiringBorrow: true) from ExternalAgent into AcpRuntimePool without engine hardcoding', async () => {
    const fakeHome = makeTempDir('agy-agent-plumbing-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find(
      (s) => s.id === 'agy',
    )!
    const clients: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-agent-plumbing/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 20,
      softBorrowMaxWindowMs: 20,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        clients.push(client)
        return client
      },
    })

    const parent = await pool.openSession(undefined, { cwd: '/workspace/parent' })
    pool.retireAllEntriesByKey('soft')
    await new Promise((resolve) => setTimeout(resolve, 40))

    const ctx = new Context()
    const runtime = createAcpRuntime(agySpec, { pool, instanceScopeKey: '/tmp/dsh-agent-plumbing/external-agents' })
    const { session, projections } = createMemorySession('sess_ephemeral_plumb', 'agy')
    appendPluginRecord(session, EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE, {
      allowRetiringBorrow: true,
    })

    const agent = new ExternalAgent({
      rootCtx: ctx,
      id: session.id,
      runtime,
      idleEvictMs: 60_000,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session,
      projections,
      lastTurn: 0,
    })

    // Running a turn on this ephemeral ExternalAgent borrows the soft-retiring entry immediately instead of deadlocking!
    agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'quick check' }], source: { kind: 'user' } }),
    )
    await agent.whenIdle()

    expect(clients).toHaveLength(1)
    // Because borrowedFromRetiring sets releaseOnIdle=true, child handle is released immediately after turn finishes
    expect(clients[0]!.activeSessionCount).toBe(1)

    await agent.disposeExternal()
    await parent.release()
    await pool.disposeAll()
  })
})
