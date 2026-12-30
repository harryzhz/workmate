import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi, configureBridgeTransport } from '../src/api.js'
import { BotConfigDialog, newBotConfig } from '../src/components/BotConfigDialog.js'
import { GroupConfigDialog } from '../src/components/GroupConfigDialog.js'
import { prepareBotDraft, prepareGroupDraft, useDraftCatalogs } from '../src/components/runtime-draft.js'
import { cloneTierRouting } from '../src/presets.js'
import { getBridgeStoreSnapshotForTests, resetBridgeStoreForTests, useBridgeData } from '../src/state.js'
import type { BotConfig, BotRecord, CatalogModelItem, GroupConfig, GroupView, RuntimeOption } from '../src/types.js'

// The host exposes its UI primitives only inside the desktop/web module loader.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  ...Object.fromEntries([
    'Settings', 'AgentPreset', 'NewChat', 'Personalization', 'Users', 'Refresh',
    'Close', 'ChevronRight', 'ChevronDown', 'FolderOpen', 'Eye', 'Plus', 'Code', 'Play',
  ].map((icon) => [`Icon${icon}OutlineRegular`, () => null])),
  IconSparkleRegular: () => null,
  Input: () => null,
  Pill: () => null,
  Switch: ({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) =>
    createElement('button', { role: 'switch', 'aria-label': label, 'aria-checked': checked, onClick: () => onChange(!checked) }),
  SegmentedControl: () => null,
  Tag: () => null,
  Button: ({ children, onClick }: { children: ReactNode; onClick: () => void }) =>
    createElement('button', { onClick }, children),
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
  Menu: ({ anchor, items, onSelect, open }: {
    anchor: ReactNode
    items: { id: string; label: ReactNode; type?: string }[]
    onSelect: (id: string) => void
    open: boolean
  }) => createElement('div', null, anchor, open && items.filter((o) => !o.type).map((o) =>
    createElement('button', { key: o.id, 'data-option': o.id, onClick: () => onSelect(o.id) }, o.label),
  )),
}))

const model = 'gpt-6.3-astra'
const runtime: RuntimeOption = {
  id: 'demo', name: 'Demo', description: '', kind: 'external', providerId: 'demo-cli',
  supportsReasoningEffort: true, supportsProfiles: true, isDefault: true,
  fallbackEffortsByModel: { [model]: ['high', 'ultra'] },
  profiles: ['a', 'b'].map((id) => ({
    id, name: id, runtimeId: 'demo', source: 'user', defaultModel: model, defaultReasoningEffort: 'high',
  })),
}
const base = [{ provider: 'demo-cli', models: [{ id: model, name: 'Base', reasoningEfforts: [] }] }]
const selected = { agentPreset: 'demo', runtimeProfileId: 'a', model, reasoningEffort: 'ultra' }
const bot: BotRecord = {
  ...newBotConfig(runtime, base, [runtime]), ...selected, id: 'demo', name: 'Example',
  avatarUrl: 'avatar', description: 'Example', larkAppId: 'cli_demo', hasSecret: true,
  effectiveWorkspaceName: 'demo', configuredGroupCount: 1,
}
const limited = { id: model, name: 'Astra', reasoningEfforts: ['high'] }

describe('runtime draft submission', () => {
  let root: Root
  beforeEach(async () => {
    const win = createWindow('<html><body><main></main></body></html>')
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.querySelector('main')!)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    configureBridgeTransport(undefined)
    resetBridgeStoreForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function click(button: Element | null | undefined) {
    expect(button).toBeTruthy()
    await act(async () => (button as HTMLElement).click())
  }
  const button = (text: string) =>
    Array.from(document.querySelectorAll('button')).find((node) => node.textContent === text)
  const control = (title: string) =>
    Array.from(document.querySelectorAll('.fb-row')).find((r) =>
      r.querySelector('.fb-row-title')?.textContent === title,
    )?.querySelector('button.fb-select')
  async function choose(title: string, value: string) {
    await click(control(title))
    await click(document.querySelector(`[data-option="${value}"]`))
  }

  const botProps = {
    bots: [bot], runtimes: [runtime], models: base, auth: null,
    onClose: vi.fn(), onAutoCreated: vi.fn(), onExistingImported: vi.fn(),
    onRefresh: vi.fn(), onAuthUpdated: vi.fn(), onOpenAuth: vi.fn(),
  }

  const runtimeConcurrency = { defaultLimit: 3, maxLimit: 32, limits: {} }
  function withRoutingAndDreaming(runtimeProfileId = 'a') {
    const tierRouting = cloneTierRouting({ enabled: true })
    const lite = { ...selected, runtimeProfileId, id: 'lite', enabled: true, weight: 1 }
    tierRouting.tiers.lite.targets = [lite]
    tierRouting.tiers.heavy.targets = [{ ...lite, id: 'heavy', model: 'other' }]
    const router = { ...bot.router, enabled: true, tierRouting }
    const dreaming = { ...bot.experimental.dreaming, enabled: true, model: '', reasoningEffort: 'ultra' }
    return { ...bot, runtimeProfileId, router, experimental: { ...bot.experimental, dreaming } }
  }

  function groupTarget(configured: BotRecord) {
    return {
      botId: bot.id, botName: bot.name, chatId: 'oc_team',
      config: {
        ...selected, runtimeProfileId: configured.runtimeProfileId, botId: bot.id, chatId: 'oc_team', runtimeMode: 'override',
        ...(configured.router.enabled ? { router: { ...configured.router, mode: 'override' } } : {}),
        listener: { enabled: false }, workingDir: '', workspaceName: '',
      },
    } as GroupView
  }

  async function openEditor(kind: 'bot' | 'group', configured = bot, onProfilesChanged?: () => Promise<void>) {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const common = { ...botProps, runtimeConcurrency, onSave, onProfilesChanged }
    const target = groupTarget(configured)
    await act(async () => root.render(kind === 'bot'
      ? createElement(BotConfigDialog, { ...common, target: configured })
      : createElement(GroupConfigDialog, { ...common, target, listenerTemplates: [] })))
    await click(button('Agent 运行时'))
    return onSave
  }

  it('saves draft sharing separately and restores partner consent when reopening the editor', async () => {
    const toggle = (name: string) => document.querySelector('button[aria-label="' + name + '"]')
    const label = '飞书实时预览'
    expect(bot.experimental.appsPreview).toBe(false)
    const legacy = { ...bot.experimental }
    delete legacy.appsPreview
    const save = await openEditor('bot', { ...bot, experimental: legacy })
    await click(button('实验性'))
    expect(toggle(label)?.getAttribute('aria-checked')).toBe('false')
    expect(document.body.textContent).toContain('允许本题接收者通过飞书卡片查看草稿')
    await click(toggle('WorkMate Apps'))
    expect(toggle(label)?.getAttribute('aria-checked')).toBe('false')
    await click(toggle(label))
    await click(button('保存'))
    const edited = save.mock.calls.at(-1)![0]
    expect(edited.experimental).toMatchObject({ apps: true, appsPreview: true })
    const again = await openEditor('bot', { ...bot, ...edited })
    await click(button('实验性'))
    expect(toggle(label)?.getAttribute('aria-checked')).toBe('true')
    await click(toggle(label))
    await click(button('保存'))
    expect(again.mock.calls.at(-1)![0].experimental).toMatchObject({ apps: true, appsPreview: false })
  })

  it('restores Apps overrides by group and shows the current partner default without changing collaboration', async () => {
    vi.spyOn(bridgeApi, 'groupCollabCandidates').mockResolvedValue([])
    const onSave = vi.fn().mockResolvedValue(undefined)
    const open = async (chatId: string, apps: boolean, config?: GroupConfig) => {
      const record = { ...bot, experimental: { ...bot.experimental, apps, appsPreview: apps } }
      const initial = groupTarget(record)
      const target = { ...initial, chatId, config: { ...(config ?? initial.config), chatId, runtimeMode: 'inherit' as const } }
      await act(async () => root.render(createElement(GroupConfigDialog, {
        ...botProps, bots: [record], target, onSave, listenerTemplates: [],
      })))
      await click(button('实验性'))
      return control('WorkMate Apps')?.textContent
    }
    expect(await open('room-a', false)).toBe('跟随数字伙伴（关闭）')
    const preview = '飞书实时预览'
    expect(control(preview)?.textContent).toBe('跟随数字伙伴（关闭）')
    await choose('WorkMate Apps', 'on')
    expect(control(preview)?.textContent).toBe('跟随数字伙伴（关闭）')
    await choose(preview, 'on')
    await click(button('保存'))
    const first = onSave.mock.calls.at(-1)![0]
    expect(first).toMatchObject({ botId: bot.id, chatId: 'room-a', appsEnabled: 'on', appsPreviewEnabled: 'on' })
    expect(onSave.mock.calls.at(-1)![1]).toBeUndefined()
    expect(await open('room-b', true)).toBe('跟随数字伙伴（开启）')
    expect(control(preview)?.textContent).toBe('跟随数字伙伴（开启）')
    await choose(preview, 'off')
    await choose('WorkMate Apps', 'off')
    await click(button('保存'))
    const second = onSave.mock.calls.at(-1)![0]
    expect(second).toMatchObject({ chatId: 'room-b', appsEnabled: 'off', appsPreviewEnabled: 'off' })
    expect(await open('room-a', false, first)).toBe('开启')
    expect(control(preview)?.textContent).toBe('开启')
    expect(await open('room-b', true, second)).toBe('关闭')
    expect(control(preview)?.textContent).toBe('关闭')
    await choose(preview, 'inherit')
    await choose('WorkMate Apps', 'inherit')
    await click(button('保存'))
    const reset = onSave.mock.calls.at(-1)![0]
    expect(reset.appsEnabled).toBe('inherit')
    expect(reset.appsPreviewEnabled).toBe('inherit')
    expect(await open('room-b', false, reset)).toBe('跟随数字伙伴（关闭）')
  })

  it.each([
    { kind: 'bot', efforts: ['high'] },
    { kind: 'group', efforts: [] },
  ] as const)('rechecks late limits after switching profiles and leaving the $kind runtime tab', async ({ kind, efforts }) => {
    const pending = Promise.withResolvers<CatalogModelItem[]>()
    const probe = vi.spyOn(bridgeApi, 'profileModels').mockReturnValue(pending.promise)
    const save = await openEditor(kind)
    await choose('启动配置', '')
    await choose('启动配置', 'a')
    await choose('推理强度', 'ultra')
    expect(control('推理强度')?.textContent).toBe('Ultra')
    await click(button('基本信息'))
    await act(async () => pending.resolve([{ ...limited, reasoningEfforts: [...efforts] }]))
    await click(button('保存'))
    expect(probe).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    const body = JSON.parse(JSON.stringify(save.mock.calls[0]![0]))
    expect(body).toMatchObject({ runtimeProfileId: 'a', model })
    if (kind === 'bot') expect(body).not.toHaveProperty('reasoningEffort')
    else expect(body.reasoningEffort).toBe('')
  })

  function mockCatalogRefresh(kind: 'bot' | 'group', probe: string) {
    const valid = { ...limited, reasoningEfforts: ['ultra'] }
    const other = { ...valid, id: 'other' }
    const restricted = { ...limited, reasoningEfforts: kind === 'bot' ? ['high'] : [] }
    const initial = [{ provider: 'demo-cli', models: [valid] }]
    const refreshed = [{ provider: probe === 'default' ? 'demo-cli' : 'profile-a', models: [restricted, other] }]
    const profiles = runtime.profiles!.map((p) => ({ ...p, providerId: 'profile-' + p.id }))
    const catalog = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    const saved = vi.fn()
    let updating = false
    const modelsReturned = vi.fn()
    configureBridgeTransport({ call: async (_, __, payload) => {
      const { path, method, body } = payload as { path: string; method: string; body?: unknown }
      const ok = (value: object) => ({ ok: true as const, value: { ok: true, ...value } })
      if (path === '/runtimes/concurrency') {
        updating = true
        return ok({ concurrency: runtimeConcurrency })
      }
      if (path === '/runtimes') {
        if (updating) await catalog.promise
        return ok({ runtimes: [updating ? { ...runtime, profiles } : runtime], concurrency: runtimeConcurrency })
      }
      if (path === '/models') {
        if (updating) modelsReturned()
        return ok({ groups: updating ? refreshed : initial })
      }
      if (path.startsWith('/models?')) {
        if (probe === 'error') return { ok: false, error: { message: 'probe failed' } }
        if (probe === 'pending') await pending.promise
        if (probe === 'allowed') return ok({ models: [valid] })
        if (probe === 'missing row') return ok({ models: [other] })
        if (probe === 'undeclared') return ok({ models: [{ id: model, name: 'Astra' }] })
        return ok({ models: [] })
      }
      if (method === 'PUT') saved(body, getBridgeStoreSnapshotForTests().models, control('推理强度')?.textContent)
      return ok({ bots: [], groups: [], teams: [], bindings: [], templates: [], plugins: [] })
    } })
    return { catalog, pending, saved, initial, refreshed, modelsReturned }
  }

  async function openStoreEditor(kind: 'bot' | 'group', profile: string) {
    const configured = withRoutingAndDreaming(profile)
    const group = groupTarget(configured)
    function Host() {
      const data = useBridgeData({ scope: 'workbench', workbenchTab: kind === 'bot' ? 'bots' : 'groups' })
      if (!data.runtimes.length) return null
      const props = {
        ...botProps, runtimes: data.runtimes, models: data.models,
        runtimeConcurrency: data.runtimeConcurrency, onProfilesChanged: data.refreshRuntimes,
      }
      return kind === 'bot'
        ? createElement(BotConfigDialog, {
            ...props, target: configured, onSave: async (v: BotConfig) => { await bridgeApi.updateBot(bot.id, v) },
          })
        : createElement(GroupConfigDialog, {
            ...props, target: group, listenerTemplates: [], onSave: async (v: GroupConfig) => { await bridgeApi.saveGroup(v) },
          })
    }
    await act(async () => root.render(createElement(Host)))
    await click(button('Agent 运行时'))
  }

  function expectEfforts(body: BotConfig | GroupConfig, effort: string) {
    if (!effort && 'experimental' in body) expect(body).not.toHaveProperty('reasoningEffort')
    else expect(body.reasoningEffort).toBe(effort)
    const tiers = body.router!.tierRouting!.tiers
    expect(tiers.lite.targets[0]!.reasoningEffort).toBe(effort)
    expect(tiers.heavy.targets[0]!.reasoningEffort).toBe('ultra')
    if ('experimental' in body) expect(body.experimental.dreaming.reasoningEffort).toBe(effort)
  }

  for (const kind of ['bot', 'group'] as const) {
    it.each([
      { probe: 'default', clear: true },
      { probe: 'empty', clear: true },
      { probe: 'error', clear: true },
      { probe: 'pending', clear: true },
      { probe: 'allowed', clear: false },
      { probe: 'missing row', clear: false },
      { probe: 'undeclared', clear: false },
    ])(`${kind} uses the accepted refresh before React commits ($probe)`, async ({ probe, clear }) => {
      const profile = probe === 'default' ? '' : 'a'
      const { catalog, pending, saved, initial, refreshed, modelsReturned } = mockCatalogRefresh(kind, probe)
      try {
        await openStoreEditor(kind, profile)
        await choose('并发上限', 'unlimited')
        await click(button('保存'))
        expect(modelsReturned).toHaveBeenCalledTimes(1)
        expect(getBridgeStoreSnapshotForTests().models).toBe(initial)
        expect(saved).not.toHaveBeenCalled()
        await act(async () => catalog.resolve())
        expect(saved).toHaveBeenCalledTimes(1)
        const [body, accepted, beforePaint] = saved.mock.calls[0]!
        expect(accepted).toBe(refreshed)
        expect(beforePaint).toBe('Ultra')
        expect(body.runtimeProfileId ?? '').toBe(profile)
        expect(body.model).toBe(model)
        expectEfforts(body, clear ? '' : 'ultra')
        if (!clear) expect(control('推理强度')?.textContent).toBe('Ultra')
        else if (kind === 'bot') expect(control('推理强度')?.textContent).toBe('模型默认')
        else expect(control('推理强度')?.hasAttribute('disabled')).toBe(true)
      } finally {
        await act(async () => pending.resolve())
      }
    })

    it.each([
      { phase: 'concurrency', entry: limited, expected: '模型默认' },
      { phase: 'refresh', entry: { ...limited, reasoningEfforts: [] }, expected: 'disabled' },
      { phase: 'refresh', entry: { ...limited, reasoningEfforts: ['ultra'] }, expected: 'Ultra' },
      { phase: 'concurrency', entry: { id: model, name: 'Astra' }, expected: 'Ultra' },
      { phase: 'refresh', entry: { ...limited, id: 'missing' }, expected: 'Ultra' },
    ])(`${kind} matches $expected after a catalog update during $phase ($entry.id, $entry.reasoningEfforts)`, async ({ phase, entry, expected }) => {
      const probe = Promise.withResolvers<CatalogModelItem[]>()
      const limit = Promise.withResolvers<Awaited<ReturnType<typeof bridgeApi.setRuntimeConcurrency>>>()
      const refresh = Promise.withResolvers<void>()
      vi.spyOn(bridgeApi, 'profileModels').mockReturnValue(probe.promise)
      const setLimit = vi.spyOn(bridgeApi, 'setRuntimeConcurrency').mockReturnValue(limit.promise)
      const onProfilesChanged = vi.fn(() => refresh.promise)
      const save = await openEditor(kind, withRoutingAndDreaming(), onProfilesChanged)
      expect(control('推理强度')?.textContent).toBe('Ultra')
      await choose('并发上限', 'unlimited')
      await click(button('保存'))
      expect(setLimit).toHaveBeenCalledWith({ runtimeId: 'demo', profileId: 'a', maxConcurrent: 0 })
      expect(onProfilesChanged).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      const load = () => act(async () => probe.resolve([entry]))
      if (phase === 'concurrency') await load()
      await act(async () => limit.resolve({ runtimeKey: 'demo::a', concurrency: runtimeConcurrency }))
      expect(onProfilesChanged).toHaveBeenCalledTimes(1)
      if (phase === 'refresh') await load()
      expect(save).not.toHaveBeenCalled()
      if (expected === 'disabled') expect(control('推理强度')?.hasAttribute('disabled')).toBe(true)
      else expect(control('推理强度')?.textContent).toBe(expected)

      await act(async () => refresh.resolve())
      expect(save).toHaveBeenCalledTimes(1)
      const body = JSON.parse(JSON.stringify(save.mock.calls[0]![0]))
      expect(body).toMatchObject({ agentPreset: 'demo', runtimeProfileId: 'a', model })
      expectEfforts(body, expected === 'Ultra' ? 'ultra' : '')
    })
  }

  it('uses an accepted probe even if React batches the paint with the end of refresh', async () => {
    const probe = Promise.withResolvers<CatalogModelItem[]>()
    const refresh = Promise.withResolvers<void>()
    vi.spyOn(bridgeApi, 'profileModels').mockReturnValue(probe.promise)
    vi.spyOn(bridgeApi, 'setRuntimeConcurrency').mockResolvedValue({
      runtimeKey: 'demo::a', concurrency: runtimeConcurrency,
    })
    const save = await openEditor('group', bot, () => refresh.promise)
    await choose('并发上限', 'unlimited')
    await click(button('保存'))
    await act(async () => {
      probe.resolve([limited])
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(control('推理强度')?.textContent).toBe('Ultra')
      refresh.resolve()
    })
    expect(save.mock.calls[0]![0]).toMatchObject({ ...selected, reasoningEffort: '' })
  })

  it('uses refreshed exposed models for the clicked profile and ignores limits for other profiles', async () => {
    const refresh = Promise.withResolvers<void>()
    vi.spyOn(bridgeApi, 'profileModels').mockResolvedValue([])
    vi.spyOn(bridgeApi, 'setRuntimeConcurrency').mockResolvedValue({
      runtimeKey: 'demo::a', concurrency: runtimeConcurrency,
    })
    const save = vi.fn().mockResolvedValue(undefined)
    const props = { ...botProps, target: bot, runtimeConcurrency, onSave: save, onProfilesChanged: () => refresh.promise }
    await act(async () => root.render(createElement(BotConfigDialog, props)))
    await click(button('Agent 运行时'))
    await choose('并发上限', 'unlimited')
    await click(button('保存'))
    expect(save).not.toHaveBeenCalled()
    const profiles = runtime.profiles!.map((p) => ({ ...p, providerId: p.id }))
    const models = [
      ...base, { provider: 'a', models: [limited] },
      { provider: 'b', models: [{ ...limited, reasoningEfforts: ['ultra'] }] },
    ]
    await act(async () => root.render(createElement(BotConfigDialog, {
      ...props, runtimes: [{ ...runtime, profiles }], models,
    })))
    expect(control('推理强度')?.textContent).toBe('模型默认')
    await choose('启动配置', 'b')
    await act(async () => refresh.resolve())
    expect(save.mock.calls[0]![0]).toMatchObject({ runtimeProfileId: 'a', model, reasoningEffort: undefined })
  })

  it('rejects a pending save across profile revisions and ignores a stale disable for the same key', async () => {
    const stale = Promise.withResolvers<CatalogModelItem[]>()
    vi.spyOn(bridgeApi, 'profileModels').mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([{ ...limited, reasoningEfforts: ['ultra'] }])
    const submit = vi.fn()
    function Form({ revision }: { revision: number }) {
      const state = useDraftCatalogs(selected, undefined, [runtime], base, revision)
      return createElement('button', {
        onClick: () => submit(() => prepareBotDraft(bot, ...state.forSave())),
      }, '保存')
    }
    await act(async () => root.render(createElement(Form, { revision: 0 })))
    await click(button('保存'))
    await act(async () => root.render(createElement(Form, { revision: 1 })))
    await click(button('保存'))
    await act(async () => stale.resolve([{ ...limited, reasoningEfforts: [] }]))
    expect(submit.mock.calls[0]![0]).toThrow('启动配置已变更')
    expect(submit.mock.calls[1]![0]()).toMatchObject(selected)
  })

  it('ignores a late disable from a different profile and keeps the current valid choice', async () => {
    const stale = Promise.withResolvers<CatalogModelItem[]>()
    vi.spyOn(bridgeApi, 'profileModels').mockImplementation(async (_, id) =>
      id === 'a' ? stale.promise : [{ ...limited, reasoningEfforts: ['ultra'] }],
    )
    const save = vi.fn().mockResolvedValue(undefined)
    await act(async () => root.render(createElement(BotConfigDialog, { ...botProps, target: bot, onSave: save })))
    await click(button('Agent 运行时'))
    await choose('启动配置', 'b')
    await choose('推理强度', 'ultra')
    await act(async () => stale.resolve([{ ...limited, reasoningEfforts: [] }]))
    await click(button('保存'))
    expect(save.mock.calls[0]![0]).toMatchObject({ ...selected, runtimeProfileId: 'b' })
  })

  it('uses the same limits in the automatic creation request', async () => {
    const pending = Promise.withResolvers<CatalogModelItem[]>()
    vi.spyOn(bridgeApi, 'profileModels').mockReturnValue(pending.promise)
    const create = vi.spyOn(bridgeApi, 'autoCreateBot').mockRejectedValue(new Error('test stopped'))
    await act(async () => root.render(createElement(BotConfigDialog, {
      ...botProps, target: 'new', onSave: vi.fn(),
    })))
    const input = document.querySelector<HTMLInputElement>('input[placeholder="例如 研发协作助手"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, 'Example')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await choose('启动配置', 'a')
    await choose('推理强度', 'ultra')
    await act(async () => pending.resolve([limited]))
    await click(button('扫码创建并接入'))
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]![0]).toMatchObject({ model, runtimeProfileId: 'a' })
    expect(create.mock.calls[0]![0]).not.toHaveProperty('reasoningEffort')
  })
})

describe('profile and model isolation on save', () => {
  const catalogs = {
    'demo::a': [limited, { id: 'night', name: 'Night', reasoningEfforts: ['ultra'] }],
    'demo::b': [{ ...limited, reasoningEfforts: ['ultra'] }],
    'other::a': [{ ...limited, reasoningEfforts: [] }],
  }

  it('normalizes each tier separately and preserves a valid dedicated or inherited dream choice', () => {
    const routing = cloneTierRouting({ enabled: true })
    const target = { ...selected, id: 't1', enabled: true, weight: 1 }
    routing.tiers.lite.targets = [target]
    routing.tiers.standard.targets = [{ ...target, id: 't2', runtimeProfileId: 'b' }]
    routing.tiers.heavy.targets = [{ ...target, id: 't3', model: 'unknown' }]
    const router = { ...bot.router, enabled: true, tierRouting: routing }
    const dreaming = { ...bot.experimental.dreaming, enabled: true, model: 'night', reasoningEffort: 'ultra' }
    const draft = { ...bot, router, experimental: { ...bot.experimental, dreaming } }
    const saved = prepareBotDraft(draft, [runtime], base, catalogs)
    expect(saved.reasoningEffort).toBeUndefined()
    expect(saved.experimental.dreaming.reasoningEffort).toBe('ultra')
    const group = prepareGroupDraft({
      ...selected, runtimeMode: 'inherit', router: { ...router, mode: 'override' },
    } as GroupConfig, [runtime], base, catalogs)
    expect(group.agentPreset).toBe('')
    for (const config of [saved.router.tierRouting!, group.router!.tierRouting!]) {
      expect(config.tiers.lite.targets[0]?.reasoningEffort).toBe('')
      expect(config.tiers.standard.targets[0]?.reasoningEffort).toBe('ultra')
      expect(config.tiers.heavy.targets[0]?.reasoningEffort).toBe('ultra')
    }
    expect(target.reasoningEffort).toBe('ultra')
    dreaming.model = ''
    expect(prepareBotDraft(draft, [runtime], base, catalogs).experimental.dreaming.reasoningEffort).toBe('')
    dreaming.reasoningEffort = 'high'
    expect(prepareBotDraft(draft, [runtime], base, catalogs).experimental.dreaming.reasoningEffort).toBe('high')
  })

  it('keeps selections without a matching declaration and never applies another profile’s limits', () => {
    for (const entries of [[], [{ id: 'other', name: 'Other', reasoningEfforts: [] }],
      [{ id: model, name: 'Astra' }], [{ ...limited, reasoningEfforts: ['ultra'] }]]) {
      const scoped = { ...catalogs, 'demo::a': entries }
      expect(prepareBotDraft(bot, [runtime], base, scoped)).toMatchObject(selected)
      const group = { ...selected, runtimeMode: 'override' } as GroupConfig
      expect(prepareGroupDraft(group, [runtime], base, scoped)).toMatchObject(selected)
    }
  })
})
