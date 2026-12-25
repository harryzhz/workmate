import type { Context } from '@deepseek-ai/cordis'
import { PermissionPresetService } from '@deepseek-ai/dsh-permission-presets'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { normalizeAcpPermissionRequest, type AcpPermissionOutcome, type AcpTurnHandlers } from '@workmate/runtime-acp'
import { describe, expect, it, vi } from 'vitest'
import type { ExternalAgent } from '../src/external-agent.js'
import { executeAcpHandleTurn } from '../src/runtime/acp-runtime.js'

const full = 'danger-full-access'
const once = { kind: 'allow_once', optionId: 'allow', name: 'Allow' }
const always = { kind: 'allow_always', optionId: 'always', name: 'Allow always' }
const reject = { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
const allowed = { outcome: 'selected', optionId: 'allow' }
const denied = { outcome: 'selected', optionId: 'deny' }
const cancelled = { outcome: 'cancelled' }
const sessionId = 'external-test'
const options = [reject, always, once]

function tool(name: string, args: unknown) {
  return {
    name, args, rawInput: structuredClone(args), toolCallId: 'call-1',
    kind: 'other', sessionUpdate: 'tool_call', status: 'pending', title: 'Run ' + name,
  }
}

const list = tool('manage_task', { Action: 'list' })
const steps = tool('update_steps', { steps: [{ title: 'Check changes', status: 'in_progress' }] })
const timer = tool('schedule', { Prompt: 'Resume', DurationSeconds: 1 })
const request = { sessionId, toolCall: list, options }

// A v10 handle can still serve requests while its pool is draining.
function normalizeLegacyRequest(raw: unknown) {
  const request = normalizeAcpPermissionRequest(raw)
  return {
    ...request,
    options: request.options.map((option) => ({ ...option, kind: option.kind ?? 'allow_once' })),
  }
}

function fixture(normalize = normalizeAcpPermissionRequest) {
  const session = { id: 'host-test' }
  const agent = { session, runtime: { id: 'agy' } } as unknown as ExternalAgent
  const presets = PermissionPresetService.Config({}).presets
  const current = vi.fn((_session: unknown) => full)
  const resolve = vi.fn((id: string) => presets[id])
  const overrideOf = vi.fn((_session: unknown): string | undefined => 'never')
  const ask = vi.fn(async (): Promise<ApprovalOutcome> => 'rejected')
  const consume = vi.fn(() => 'session')
  const services: Record<string, unknown> = {
    approval: { request: ask, overrideOf },
    permissionPresets: { current, resolve },
    workmateApprovalScope: { consumeGrantScope: consume },
  }
  const warn = vi.fn()
  const ctx = { get: (key: string) => services[key], logger: { warn } } as unknown as Context
  type Send = (raw: unknown, signal?: AbortSignal) => Promise<AcpPermissionOutcome>
  async function turn(check: (send: Send) => Promise<void>) {
    const handle = {
      sessionId, setModel: vi.fn(), setThoughtLevel: vi.fn(),
      runTurn: async (_prompt: unknown, handlers?: AcpTurnHandlers) => {
        await check((raw, signal = new AbortController().signal) =>
          handlers!.onPermission!(normalize(raw), signal))
        return { text: 'done', stopReason: 'end_turn' }
      },
    }
    await executeAcpHandleTurn(ctx, agent, handle, {
      messages: [], model: 'test', modelChangedSinceStart: false,
    }, vi.fn(), new AbortController().signal)
  }
  return { session, agent, services, current, resolve, overrideOf, ask, consume, warn, turn }
}

describe('ACP session/request_permission through an external turn', () => {
  it('rechecks the live session on every call and never reuses a session grant for full access', async () => {
    const f = fixture()
    await f.turn(async (send) => {
      f.current.mockReturnValue('workspace-write')
      f.overrideOf.mockReturnValue('ask')
      f.ask.mockResolvedValueOnce('allowed-once')
      expect(await send(request)).toEqual({ outcome: 'selected', optionId: 'always' })
      expect(f.consume).toHaveBeenCalledWith(f.session.id, 'manage_task', 'call-1')
      f.current.mockReturnValue(full)
      f.overrideOf.mockReturnValue('never')
      for (const toolCall of [list, steps, timer, tool('manage_task', { Action: 'status', TaskId: 'task-1' })]) {
        expect(await send({ sessionId, toolCall, options })).toEqual(allowed)
      }
      expect(f.ask).toHaveBeenCalledTimes(1)
      expect(f.consume).toHaveBeenCalledTimes(1)
      expect(f.current).toHaveBeenCalledWith(f.session)
      expect(f.overrideOf).toHaveBeenCalledWith(f.session)
      f.current.mockReturnValue('workspace-write')
      f.overrideOf.mockReturnValue('ask')
      expect(await send(request)).toEqual(denied)
      f.ask.mockResolvedValueOnce('allowed-once')
      f.consume.mockReturnValueOnce('once')
      expect(await send(request)).toEqual(allowed)
      expect(f.ask).toHaveBeenCalledTimes(3)
    })
  })

  it.each([
    { client: 'borrowed v10', normalize: normalizeLegacyRequest },
    { client: 'current', normalize: normalizeAcpPermissionRequest },
  ])(
    'checks the original wire choices for ordinary approvals via the $client client',
    async ({ normalize }) => {
      const f = fixture(normalize)
      f.current.mockReturnValue('workspace-write')
      f.overrideOf.mockReturnValue('ask')
      f.ask.mockResolvedValue('allowed-once')
      const opaque = { name: 'Allow', optionId: 'opaque-option' }
      const single = { ...opaque, kind: 'allow_once' }
      const persistent = { ...always, optionId: 'opaque-session' }
      await f.turn(async (send) => {
        const choose = (options: unknown[]) => send({ ...request, options })
        f.consume.mockReturnValue('once')
        expect(await choose([opaque, reject])).toEqual(denied)
        expect(await choose([{ ...opaque, optionId: 'allow_once' }, reject])).toEqual(denied)
        expect(await choose([{ ...single, optionId: 'allow_always' }, reject])).toEqual(denied)
        expect(await choose([persistent, reject])).toEqual(denied)
        expect(await choose([persistent, single, reject])).toEqual({ outcome: 'selected', optionId: single.optionId })
        expect(await choose([single, { ...reject, optionId: single.optionId }])).toEqual(cancelled)
        f.consume.mockReturnValue('session')
        expect(await choose([opaque, reject])).toEqual(denied)
        expect(await choose([single, persistent, reject])).toEqual({ outcome: 'selected', optionId: persistent.optionId })
        expect(await choose([single, reject])).toEqual({ outcome: 'selected', optionId: single.optionId })
        f.ask.mockResolvedValue('rejected')
        expect(await choose([single, persistent, reject])).toEqual(denied)
      })
    },
  )

  it('never selects a grant if the client changed a wire id or its scope', async () => {
    for (const change of [{ kind: 'allow_once' }, { optionId: 'another-id' }]) {
      const f = fixture((raw) => {
        const request = normalizeAcpPermissionRequest(raw)
        return {
          ...request,
          options: request.options.map((option) => option.kind === 'allow_always' ? { ...option, ...change } : option),
        }
      })
      f.current.mockReturnValue('workspace-write')
      f.overrideOf.mockReturnValue('ask')
      f.ask.mockResolvedValue('allowed-once')
      f.consume.mockReturnValue(change.kind ? 'once' : 'session')
      await f.turn(async (send) => {
        expect([denied, cancelled]).toContainEqual(await send({ ...request, options: [always, reject] }))
      })
    }
  })

  it('binds the nested subject to an AGY profile and accepts a single explicit input', async () => {
    const f = fixture()
    Object.assign(f.agent.runtime, { id: 'test-profile', parentRuntimeId: 'agy' })
    await f.turn(async (send) => {
      const subject = { type: 'tool_call', toolCall: { ...steps, args: undefined } }
      expect(await send({ sessionId, subject, options: [once, reject] })).toEqual(allowed)
      expect(f.ask).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['auto', full, 'ask', 'never'],
    ['auto', full, 'ask', 'ask'],
    ['custom', full, 'never', 'never'],
    ['workspace-write', 'workspace-write', 'ask', 'never'],
    ['read-only', 'read-only', 'never', 'never'],
    [full, 'workspace-write', 'never', 'never'],
    [full, full, 'ask', 'never'],
    [full, full, 'never', 'ask'],
  ])('defers %s with sandbox=%s, approval=%s, effective=%s to the host', async (preset, sandbox, approval, effective) => {
    const f = fixture()
    f.current.mockReturnValue(preset)
    f.resolve.mockReturnValue({ sandbox, approval } as ReturnType<typeof f.resolve>)
    f.overrideOf.mockReturnValue(effective)
    await f.turn(async (send) => expect(await send(request)).toEqual(denied))
    expect(f.ask).toHaveBeenCalledOnce()
  })

  it('uses the configured policy only without an override, and never infers a missing policy', async () => {
    const f = fixture()
    f.overrideOf.mockReturnValue(undefined)
    await f.turn(async (send) => {
      expect(await send(request)).toEqual(denied)
      f.services.approval = { request: f.ask, config: { policy: 'never' }, overrideOf: f.overrideOf }
      expect(await send(request)).toEqual(allowed)
      f.overrideOf.mockReturnValue('ask')
      expect(await send(request)).toEqual(denied)
      f.services.approval = { request: f.ask, config: { policy: 'never' } }
      expect(await send(request)).toEqual(denied)
    })
  })

  it('fails closed if preset services are unavailable or the policy reader fails', async () => {
    const f = fixture()
    await f.turn(async (send) => {
      f.current.mockImplementationOnce(() => { throw new Error('not ready') })
      expect(await send(request)).toEqual(denied)
      f.resolve.mockImplementationOnce(() => { throw new Error('unknown') })
      expect(await send(request)).toEqual(denied)
      f.overrideOf.mockImplementationOnce(() => { throw new Error('not ready') })
      expect(await send(request)).toEqual(denied)
      expect(f.warn).toHaveBeenCalledTimes(3)
      f.services.approval = { request: f.ask }
      expect(await send(request)).toEqual(denied)
      f.services.approval = { request: f.ask, overrideOf: f.overrideOf }
      delete f.services.permissionPresets
      expect(await send(request)).toEqual(denied)
      delete f.services.approval
      expect(await send(request)).toEqual(cancelled)
    })
  })

  it('does not grant another runtime, an unbound call, a non-tool subject or inconsistent metadata', async () => {
    const f = fixture()
    await f.turn(async (send) => {
      expect(await send({ ...request, sessionId: 'another' })).toEqual(cancelled)
      expect(await send({ ...request, sessionId: undefined })).toEqual(denied)
      expect(await send({ ...request, subject: { type: 'tool_call', toolCall: list } })).toEqual(denied)
      expect(await send({ sessionId, subject: { type: 'command', toolCall: list }, options })).toEqual(denied)
      for (const patch of [
        { name: undefined, title: 'manage_task' }, { toolCallId: '' }, { kind: 'execute' },
        { _meta: { claudeCode: { toolName: 'manage_task' } } }, { status: 'failed' },
        { args: undefined, rawInput: undefined }, { rawInput: { Action: 'kill' } },
        { name: 'workmate_identity_change' }, { name: 'console-admin:delete' },
        { name: 'ask_question' }, { name: 'run_command' }, { name: 'mcp__demo__manage_task' },
      ]) {
        expect(await send({ ...request, toolCall: { ...list, ...patch } })).toEqual(denied)
      }
      Object.assign(f.agent.runtime, { id: 'other-acp' })
      expect(await send(request)).toEqual(denied)
    })
  })

  it.each([
    tool('manage_task', { Action: 'kill', TaskId: 'task-1' }),
    tool('manage_task', { Action: 'send_input', Input: 'command' }),
    tool('manage_task', { Action: 'status' }),
    tool('manage_task', { Action: 'list', Input: 'command' }),
    tool('schedule', { Prompt: 'test', DurationSeconds: 1, CronExpression: '* * * * *' }),
    tool('schedule', { Prompt: 'test', DurationSeconds: 1, IsDaemon: true }),
    tool('schedule', { Prompt: 'test', DurationSeconds: -1 }),
    tool('schedule', { Prompt: 'test', DurationSeconds: 1.5 }),
    tool('update_steps', { steps: [{ title: 'test', status: 'other' }] }),
    tool('update_steps', { steps: [null] }),
  ])('keeps unsafe or ambiguous $name arguments on the approval path ($args)', async (toolCall) => {
    const f = fixture()
    await f.turn(async (send) => expect(await send({ ...request, toolCall })).toEqual(denied))
    expect(f.ask).toHaveBeenCalledOnce()
  })

  it('never guesses from a name, legacy default, conflicting id, order or ambiguous choices', async () => {
    const f = fixture()
    await f.turn(async (send) => {
      for (const choices of [
        [], [reject], [always], [always, reject], [{ optionId: 'allow_once' }, reject],
        [{ kind: 'unknown', optionId: 'allow_once' }, reject], [null, once],
        [once, { ...once, optionId: 'another' }], [{ ...once, optionId: 'deny' }],
        [{ ...once, optionId: 'allow_always' }], [{ ...once, optionId: ' ' }],
        [once, { ...reject, optionId: 'allow' }], [once, { ...always, optionId: 'allow' }],
        [{ ...reject, optionId: 'allow_once' }], [{ ...once, optionId: 'reject_once' }],
      ]) {
        expect([denied, cancelled]).toContainEqual(await send({ ...request, options: choices }))
      }
      expect(await send({ ...request, options: [{ ...once, optionId: 'unexpected' }] })).toEqual(cancelled)
      expect(await send({ ...request, options: [{ ...once, optionId: 'deny' }] })).toEqual(cancelled)
      expect(f.consume).not.toHaveBeenCalled()
    })
  })

  it('does not convert cancellation, an unavailable answer or a late grant into approval', async () => {
    const f = fixture()
    await f.turn(async (send) => {
      expect(await send(request, AbortSignal.abort())).toEqual(cancelled)
      expect(f.ask).not.toHaveBeenCalled()
      const changed = new AbortController()
      f.current.mockImplementationOnce(() => {
        changed.abort()
        return full
      })
      expect(await send(request, changed.signal)).toEqual(cancelled)
      expect(f.ask).not.toHaveBeenCalled()
      const pending = new AbortController()
      f.current.mockReturnValue('workspace-write')
      f.ask.mockImplementationOnce(async () => {
        pending.abort()
        return 'allowed-once'
      })
      expect(await send(request, pending.signal)).toEqual(cancelled)
      f.ask.mockResolvedValueOnce('cancelled')
      expect(await send(request)).toEqual(cancelled)
      f.ask.mockResolvedValueOnce('unavailable')
      expect(await send(request)).toEqual(denied)
      expect(f.consume).not.toHaveBeenCalled()
    })
  })
})
