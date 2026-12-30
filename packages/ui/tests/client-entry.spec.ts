import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

// `@deepseek-ai/cordis` declares `FiberState` as a `const enum` (erased at runtime).
const FIBER_STATE_ACTIVE = 2

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const stub = () => null
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        if (prop === 'then' || typeof prop === 'symbol') return undefined
        return stub
      },
      has: (_target, prop) => typeof prop === 'string' && prop !== 'then',
      getOwnPropertyDescriptor: (_target, prop) =>
        typeof prop === 'string' && prop !== 'then'
          ? { configurable: true, enumerable: true, value: stub }
          : undefined,
    },
  )
})

import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'
import * as clientPlugin from '../src/client.js'
import type { LayoutNavigationLike, SnapshotSourceLike } from '../src/session-navigation.js'

interface MockWindowHarness {
  readonly location: { href: string; protocol: string; hash: string; search: string }
  readonly history: { replaceState: ReturnType<typeof vi.fn> }
  readonly focus: ReturnType<typeof vi.fn>
  readonly addEventListener: ReturnType<typeof vi.fn>
  readonly removeEventListener: ReturnType<typeof vi.fn>
  dispatch(type: string): void
}

function installMockWindow(initialHref = 'file:///app/index.html'): MockWindowHarness {
  const url = new URL(initialHref)
  const listeners = new Map<string, Set<() => void>>()
  const location = {
    href: url.href,
    protocol: url.protocol,
    hash: url.hash,
    search: url.search,
  }
  const replaceState = vi.fn((_data: unknown, _unused: string, nextUrl?: string | URL | null) => {
    if (typeof nextUrl === 'string') {
      const resolved = new URL(nextUrl, location.href)
      location.href = resolved.href
      location.protocol = resolved.protocol
      location.hash = resolved.hash
      location.search = resolved.search
    }
  })
  const focus = vi.fn()
  const addEventListener = vi.fn((type: string, fn: () => void) => {
    let set = listeners.get(type)
    if (!set) {
      set = new Set()
      listeners.set(type, set)
    }
    set.add(fn)
  })
  const removeEventListener = vi.fn((type: string, fn: () => void) => {
    listeners.get(type)?.delete(fn)
  })

  const mockWin: MockWindowHarness = {
    location,
    history: { replaceState },
    focus,
    addEventListener,
    removeEventListener,
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn()
    },
  }
  vi.stubGlobal('window', mockWin)
  return mockWin
}

function createSource<T>(initial: T): SnapshotSourceLike<T> & { set: (next: T) => void } {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next) => {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function provideSiblingService(ctx: Context, serviceName: string, value: unknown) {
  return ctx.plugin({
    name: `${serviceName}-provider`,
    apply(sub: Context) {
      ;(sub as unknown as { provide: (name: string) => void; set: (name: string, val: unknown) => void }).provide(
        serviceName,
      )
      ;(sub as unknown as { set: (name: string, val: unknown) => void }).set(serviceName, value)
    },
  })
}

function captureCordisErrors(ctx: Context): unknown[] {
  const errors: unknown[] = []
  const origError = ctx.logger.error.bind(ctx.logger)
  vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.length === 1 ? args[0] : args)
    return origError(...(args as [unknown]))
  })
  return errors
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  configureBridgeTransport(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('dsh-lark-ui client entry with real @deepseek-ai/cordis Context', () => {
  it('activates cleanly when sibling plugins provide optional services without throwing proxy inject errors', async () => {
    const win = installMockWindow('http://127.0.0.1:3880/#session=session-target-1')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected raw fetch'))

    const ctx = new Context()
    const cordisErrors = captureCordisErrors(ctx)

    const injectedSlots: Array<{ slot: string; registration: unknown }> = []
    const registeredDefs: Array<{ def: Record<string, unknown>; component: unknown }> = []
    const slotsService = {
      inject(slot: string, fn: () => unknown) {
        injectedSlots.push({ slot, registration: fn() })
      },
      register(def: Record<string, unknown>, component: unknown) {
        const entry = { def, component }
        registeredDefs.push(entry)
        return entry
      },
    }

    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        if (req.path === '/bots') {
          return { ok: true, value: { ok: true, bots: [{ id: 'bot-1', name: 'Bot 1' }] } }
        }
        if (req.path === '/runtimes') {
          return { ok: true, value: { ok: true, runtimes: [] } }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    const beginNavigation = vi.fn(() => new AbortController().signal)
    const selectPanel = vi.fn()
    const layoutService: LayoutNavigationLike = {
      beginNavigation,
      selectPanel,
      hasMainPanel: () => true,
    }

    const openSession = vi.fn()
    const wsList = createSource({
      phase: 'ready',
      archivedSessionIds: [] as readonly string[],
    })
    const sessionsList = createSource({
      phase: 'ready',
      byId: {
        'session-target-1': { id: 'session-target-1' },
        'session-target-2': { id: 'session-target-2' },
      } as Record<string, unknown>,
    })
    const modelDirectoriesService = {
      live: { directories: { values: [] } },
      directoryFor: vi.fn(() => ({
        store: createSource({
          current: null,
          routable: null,
          groups: [],
          failures: [],
          status: 'ready',
          pending: null,
          error: null,
        }),
        load: vi.fn(),
      })),
    }

    // Register services as independent sibling plugins (matching DSH Web/Desktop runtime topology)
    // so direct `ctx.<service>` access on undeclared services triggers Cordis 4.1.0 Proxy guards.
    provideSiblingService(ctx, 'slots', slotsService)
    provideSiblingService(ctx, 'connection', { rpc })
    const layoutFiber = provideSiblingService(ctx, 'layout', layoutService)
    provideSiblingService(ctx, 'uiWorkspace', { openSession })
    provideSiblingService(ctx, 'workspaces', { list: wsList })
    provideSiblingService(ctx, 'sessions', { list: sessionsList })
    provideSiblingService(ctx, 'modelDirectories', modelDirectoriesService)

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()

    expect(cordisErrors).toEqual([])
    expect(fiber.state).toBe(FIBER_STATE_ACTIVE)
    expect(injectedSlots.map((item) => item.slot)).toEqual([
      'conversation.hero.frame',
      'conversation.hero.brand.mark',
      'sidebar.brand.mark',
      'sidebar.brand.name',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.turnTail',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'sidebar.panellist.trailing',
    ])
    expect(registeredDefs.map((entry) => entry.def)).toEqual([
      { name: 'conversation.hero.frame', id: 'workmate-hero' },
      { name: 'conversation.hero.brand.mark' },
      { name: 'sidebar.brand.mark' },
      { name: 'sidebar.brand.name' },
      { name: 'conversation.chat.markdown.fence', key: 'workmate-live', id: 'workmate.workmate-live' },
      { name: 'conversation.chat.markdown.fence', key: 'workmate-history', id: 'workmate.workmate-history' },
      { name: 'conversation.chat.markdown.fence', key: 'workmate-live-jsx', id: 'workmate.workmate-live-jsx' },
      { name: 'conversation.chat.markdown.fence', key: 'workmate-page', id: 'workmate.workmate-page' },
      { name: 'conversation.chat.markdown.fence', key: 'workmate-apps', id: 'workmate.workmate-apps' },
      { name: 'conversation.chat.turnTail', id: 'workmate.apps', inject: expect.any(Function) },
      { name: 'main', key: 'workmate-workbench' },
      { name: 'sidebar.panellist', id: 'workmate-workbench', order: -30, label: '控制台' },
      { name: 'main', key: 'workmate-cockpit' },
      { name: 'sidebar.panellist', id: 'workmate-cockpit', order: -20, label: '观测枢' },
      { name: 'main', key: 'schedules', priority: -1 },
      { name: 'sidebar.panellist', id: 'schedules', order: 10, priority: -1, label: '自动化' },
      { name: 'main', key: 'workmate-memory' },
      { name: 'sidebar.panellist', id: 'workmate-memory', order: 20, label: '记忆库' },
      { name: 'main', key: 'workmate-tasks' },
      { name: 'sidebar.panellist', id: 'workmate-tasks', order: 25, label: '任务' },
      { name: 'sidebar.panellist.trailing', id: 'workmate-tasks' },
    ])

    // Transport bound synchronously via `ctx.get('connection')` before `modelDirectories` runs
    const bots = await bridgeApi.bots()
    expect(bots).toEqual([{ id: 'bot-1', name: 'Bot 1' }])
    expect(rpc.call).toHaveBeenCalledWith('/api', 'workmate-rpc', { method: 'GET', path: '/bots' }, undefined)
    expect(fetchSpy).not.toHaveBeenCalled()

    // Pending deep-link session consumed without undeclared `ctx.layout` / `ctx.uiWorkspace` access
    expect(beginNavigation).toHaveBeenCalled()
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith('session-target-1')
    expect(win.history.replaceState).toHaveBeenCalled()

    // Disposing layout and handling another deep-link must still read optional layout safely via `ctx.get`
    await layoutFiber.dispose()
    await flushMicrotasks()
    win.location.href = 'http://127.0.0.1:3880/#session=session-target-2'
    win.location.hash = '#session=session-target-2'
    // Both browser events may describe the same navigation. Consume the target only once.
    win.dispatch('popstate')
    win.dispatch('hashchange')
    await flushMicrotasks()

    expect(openSession).toHaveBeenCalledTimes(2)
    expect(openSession).toHaveBeenCalledWith('session-target-2')
    expect(cordisErrors).toEqual([])

    await fiber.dispose()
    expect(win.removeEventListener).toHaveBeenCalledWith('hashchange', expect.any(Function))
    expect(win.removeEventListener).toHaveBeenCalledWith('popstate', expect.any(Function))
    await ctx.fiber.dispose()
  })

  it('registers slots when only slots is present and binds optional services when they arrive later', async () => {
    installMockWindow('file:///app/index.html')

    const ctx = new Context()
    const cordisErrors = captureCordisErrors(ctx)
    const injectedSlots: string[] = []
    provideSiblingService(ctx, 'slots', {
      inject(slot: string, fn: () => unknown) {
        injectedSlots.push(slot)
        fn()
      },
      register(def: Record<string, unknown>, component: unknown) {
        return { def, component }
      },
    })

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()

    expect(cordisErrors).toEqual([])
    expect(fiber.state).toBe(FIBER_STATE_ACTIVE)
    expect(injectedSlots).toEqual([
      'conversation.hero.frame',
      'conversation.hero.brand.mark',
      'sidebar.brand.mark',
      'sidebar.brand.name',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.turnTail',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'main',
      'sidebar.panellist',
      'sidebar.panellist.trailing',
    ])

    const lateRpc: BridgeConnectionRpcLike = {
      call: vi.fn(async () => ({ ok: true, value: { ok: true, bots: [{ id: 'late-bot' }] } })),
    }
    const selectPanel = vi.fn()
    const connFiber = provideSiblingService(ctx, 'connection', { rpc: lateRpc })
    const layoutFiber = provideSiblingService(ctx, 'layout', {
      selectPanel,
      hasMainPanel: () => true,
    })
    await flushMicrotasks()

    // Fresh open without deep-link defaults to top-level Console panel
    expect(selectPanel).toHaveBeenCalledWith('workmate-workbench')

    const bots = await bridgeApi.bots()
    expect(bots).toEqual([{ id: 'late-bot' }])
    expect(lateRpc.call).toHaveBeenCalledTimes(1)

    // Disposing optional sibling services should clean up cleanly without throwing proxy errors
    await connFiber.dispose()
    await layoutFiber.dispose()
    await flushMicrotasks()
    expect(cordisErrors).toEqual([])

    const fallbackFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, bots: [{ id: 'http-fallback' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    expect(await bridgeApi.bots()).toEqual([{ id: 'http-fallback' }])
    expect(fallbackFetch).toHaveBeenCalledTimes(1)

    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('starts the Desktop session-open listener on dsh-app://app/, activates target session, and ACKs cleanly', async () => {
    const win = installMockWindow('dsh-app://app/')
    const ctx = new Context()
    const cordisErrors = captureCordisErrors(ctx)

    provideSiblingService(ctx, 'slots', {
      inject: vi.fn(),
      register: vi.fn((def, component) => ({ def, component })),
    })

    const openSession = vi.fn()
    const wsList = createSource({ phase: 'ready', archivedSessionIds: [] as readonly string[] })
    const sessionsList = createSource({
      phase: 'ready',
      byId: { 'session-desktop-42': { id: 'session-desktop-42' } } as Record<string, unknown>,
    })
    provideSiblingService(ctx, 'uiWorkspace', { openSession })
    provideSiblingService(ctx, 'workspaces', { list: wsList })
    provideSiblingService(ctx, 'sessions', { list: sessionsList })

    let waitCalls = 0
    const ackPayloads: Array<{ requestId: string; opened: boolean }> = []
    let releaseSecondWait: (() => void) | undefined
    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload, signal) => {
        const req = payload as { method: string; path: string; body?: { requestId: string; opened: boolean } }
        if (req.path.startsWith('/desktop/open-wait')) {
          waitCalls += 1
          if (waitCalls === 1) {
            return {
              ok: true,
              value: { ok: true, command: { requestId: 'req-desktop-1', sessionId: 'session-desktop-42' } },
            }
          }
          await new Promise<void>((resolve) => {
            releaseSecondWait = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return { ok: true, value: { ok: true, command: null } }
        }
        if (req.path === '/desktop/open-ack' && req.body) {
          ackPayloads.push(req.body)
          return { ok: true, value: { ok: true, matched: true } }
        }
        return { ok: true, value: { ok: true } }
      }),
    }
    provideSiblingService(ctx, 'connection', { rpc })

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(openSession).toHaveBeenCalledWith('session-desktop-42')
    expect(ackPayloads).toEqual([{ requestId: 'req-desktop-1', opened: true }])
    expect(win.focus).toHaveBeenCalled()
    expect(cordisErrors).toEqual([])

    await fiber.dispose()
    releaseSecondWait?.()
    await ctx.fiber.dispose()
  })

  it('activates cleanly in read-only guest viewer mode without registering bridge UI, mutating URL, or unarchiving', async () => {
    const win = installMockWindow(
      'https://dsh.example.com/api/workmate/open?session=sess-shared-1&ticket=tkt-demo',
    )
    vi.stubGlobal('__DSH_LARK_VIEWER__', { sessionId: 'sess-shared-1', readOnly: true })
    vi.stubGlobal('__DSH_REMOTE_ACCESS__', { owner: false })
    vi.stubGlobal('__DSH_TRANSPORT__', { fetch: vi.fn(), openStream: vi.fn() })

    expect(clientPlugin.isReadOnlyViewerPage()).toBe(true)
    expect(clientPlugin.isDesktopAppRenderer()).toBe(false)

    const ctx = new Context()
    const cordisErrors = captureCordisErrors(ctx)
    const injectedSlots: string[] = []
    provideSiblingService(ctx, 'slots', {
      inject(slot: string, fn: () => unknown) {
        injectedSlots.push(slot)
        fn()
      },
      register(def: Record<string, unknown>, component: unknown) {
        return { def, component }
      },
    })

    const rpcCall = vi.fn()
    provideSiblingService(ctx, 'connection', { rpc: { call: rpcCall } })

    const openSession = vi.fn()
    const unarchiveSession = vi.fn(async () => {})
    const wsList = createSource({
      phase: 'ready',
      archivedSessionIds: ['sess-shared-1'] as readonly string[],
    })
    const sessionsList = createSource({
      phase: 'ready',
      byId: { 'sess-shared-1': { id: 'sess-shared-1' } } as Record<string, unknown>,
    })
    provideSiblingService(ctx, 'uiWorkspace', { openSession, unarchiveSession })
    provideSiblingService(ctx, 'workspaces', { list: wsList })
    provideSiblingService(ctx, 'sessions', { list: sessionsList })

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()

    expect(cordisErrors).toEqual([])
    // Read-only viewer still applies WorkMate brand slots, but mounts zero owner workbench/cockpit/memory panels
    expect(injectedSlots).toEqual([
      'conversation.hero.frame',
      'conversation.hero.brand.mark',
      'sidebar.brand.mark',
      'sidebar.brand.name',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
      'conversation.chat.markdown.fence',
    ])
    expect(rpcCall).not.toHaveBeenCalled()
    expect(unarchiveSession).not.toHaveBeenCalled()
    expect(openSession).toHaveBeenCalledWith('sess-shared-1')
    // Must preserve ?session=...&ticket=... in the browser URL so F5 reloads keep working
    expect(win.history.replaceState).not.toHaveBeenCalled()

    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('promotes Cockpit, Automation, Memory and Tasks to top-level menus and keeps 3 operational tabs inside Workbench', () => {
    expect(clientPlugin.COCKPIT_PANEL_ID).toBe('workmate-cockpit')
    expect(clientPlugin.WORKBENCH_PANEL_ID).toBe('workmate-workbench')
    expect(clientPlugin.AUTOMATION_PANEL_ID).toBe('schedules')
    expect(clientPlugin.MEMORY_PANEL_ID).toBe('workmate-memory')
    expect(clientPlugin.TASKS_PANEL_ID).toBe('workmate-tasks')
    expect(clientPlugin.WORKBENCH_TAB_KEYS).toEqual([
      'bots',
      'groups',
      'sessions',
    ])
  })

  it('preserves top-level panel in pending self-reload marker across HMR consumption', async () => {
    const store = new Map<string, string>()
    const prevWin = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    }
    try {
      const { consumePendingSelfReloadMarker, markPendingSelfReload } = await import(
        '../src/components/PluginUpdateDialog.js'
      )
      markPendingSelfReload('op-hmr-1', 'groups', 'workmate-workbench')
      const consumed = consumePendingSelfReloadMarker()
      expect(consumed?.operationId).toBe('op-hmr-1')
      expect(consumed?.panel).toBe('workmate-workbench')
      expect(consumed?.tab).toBe('groups')
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWin
    }
  })

  it.each([
    ['cockpit', undefined, 'workmate-cockpit'],
    ['tasks', undefined, 'workmate-tasks'],
    [undefined, 'workmate-tasks', 'workmate-tasks'],
  ])('restores panel on HMR from tab=%s or panel=%s before the default landing', async (tab, panel, expected) => {
    const store = new Map<string, string>()
    const win = installMockWindow('http://127.0.0.1:3980/')
    ;(win as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    }
    const { markPendingSelfReload } = await import('../src/components/PluginUpdateDialog.js')
    markPendingSelfReload('op-hmr', tab, panel)

    const ctx = new Context()
    provideSiblingService(ctx, 'slots', {
      inject: vi.fn((_slot: string, fn: () => unknown) => fn()),
      register: vi.fn((def, component) => ({ def, component })),
    })
    const selectPanel = vi.fn()
    provideSiblingService(ctx, 'layout', {
      selectPanel,
      hasMainPanel: () => true,
    })

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()

    expect(selectPanel).toHaveBeenCalledWith(expected)
    expect(selectPanel).not.toHaveBeenCalledWith('workmate-workbench')

    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('renames schedule.manager locale panel and title entries to 自动化 / Automation', async () => {
    installMockWindow('file:///app/index.html')
    const ctx = new Context()
    provideSiblingService(ctx, 'slots', {
      inject: vi.fn((_slot: string, fn: () => unknown) => fn()),
      register: vi.fn((def, component) => ({ def, component })),
    })
    const zhDict: Record<string, string> = { panel: '自动化任务', title: '自动化任务' }
    const enDict: Record<string, string> = { panel: 'Automation tasks', title: 'Automation tasks' }
    const dicts = new Map<string, Map<string, Record<string, string>>>([
      ['schedule.manager', new Map([['zh', zhDict], ['en', enDict]])],
    ])
    const publish = vi.fn()
    provideSiblingService(ctx, 'locale', {
      dicts,
      getSnapshot: () => ({ active: 'zh' }),
      publish,
      subscribe: () => () => {},
    })

    const fiber = ctx.plugin(clientPlugin as never)
    await flushMicrotasks()

    expect(zhDict.panel).toBe('自动化')
    expect(zhDict.title).toBe('自动化')
    expect(enDict.panel).toBe('Automation')
    expect(enDict.title).toBe('Automation')
    expect(publish).toHaveBeenCalledWith('zh', false)

    await fiber.dispose()
    await ctx.fiber.dispose()
  })
})
