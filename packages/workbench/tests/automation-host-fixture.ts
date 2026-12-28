import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import { onTestFinished, vi } from 'vitest'
import { ExternalAgent } from '../../runtimes/plugin/src/external-agent.js'
import type { ExternalRuntimeDefinition } from '../../runtimes/plugin/src/runtime/definition.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkBridgeStore } from '../src/store.js'
import { runTurnAndCollectReply } from '../src/turn-runner.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

export function setupAutomationHost(createRuntime: (dataDir: string) => ExternalRuntimeDefinition) {
  const dataDir = mkdtempSync(join(tmpdir(), 'automation-host-'))
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  const store = new LarkBridgeStore(dataDir)
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  store.upsertBot({
    id: 'demo',
    name: 'Demo',
    enabled: true,
    larkAppId: 'cli_demo',
    larkAppSecret: 'sec_test',
    defaultWorkingDir: dataDir,
    experimental: {
      dreaming: {
        enabled: true,
        minNewSessions: 1,
        maxSessionsPerRun: 0,
        deepConsolidation: true,
        maxRemindersPerRun: 1,
      },
      proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
    },
  })

  const runtime = createRuntime(dataDir)
  const create = createAgentFactory(ctx, sessions, dataDir, runtime)
  ctx.provide('agents')
  ctx.set('agents', { create } as never)
  const host = {
    ctx,
    store,
    dataDir,
    runtimes: {
      resolveAgentLaunch: async () => ({ model: 'demo-model', mountPreset: vi.fn() }),
    } as unknown as RuntimeCatalog,
    workspaces: {
      attachSession: vi.fn(), archiveSession: vi.fn(async () => true),
    } as unknown as WorkspaceGrouping,
    runTurn: (agent: Agent, content: ContentBlock[]) => runTurnAndCollectReply(ctx, agent, content),
  }
  return { host, create, sessions }
}

function createAgentFactory(
  ctx: Context,
  sessions: SessionStore,
  dataDir: string,
  runtime: ExternalRuntimeDefinition,
) {
  return async ({ sessionId, setup }: CreateAgentOptions) => {
    const session = sessions.create(sessionId, { meta: { cwd: dataDir } })
    const inbox = { 'next-turn': [] as UserMessage[], 'next-step': [] as UserMessage[] }
    const off = ctx.on('session/event', (source, event) => {
      if (source !== session || event.type !== 'agent/inbox/spliced') return
      const { target, start, removedCount, inserted } = event.data
      inbox[target].splice(start, removedCount ?? 0, ...inserted)
    }, { global: true })
    const agent = new ExternalAgent({
      rootCtx: ctx, id: session.id, session, runtime, lastTurn: 0, idleEvictMs: 0,
      options: { provider: runtime.providerId, model: 'demo-model' },
      projections: { inbox: () => inbox, modelSelection: () => ({ lastUsed: null, pending: null }) },
    })
    await setup?.(agent.ctx, agent)
    return {
      agent,
      dispose: async () => {
        off()
        await agent.disposeExternal()
      },
    }
  }
}
