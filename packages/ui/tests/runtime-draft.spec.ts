import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { BotConfigDialog, newBotConfig } from '../src/components/BotConfigDialog.js'
import { GroupConfigDialog } from '../src/components/GroupConfigDialog.js'
import { prepareBotDraft, prepareGroupDraft } from '../src/components/runtime-draft.js'
import { cloneTierRouting } from '../src/presets.js'
import type { BotRecord, CatalogModelItem, GroupConfig, GroupView, RuntimeOption } from '../src/types.js'

// The host exposes its UI primitives only inside the desktop/web module loader.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  ...Object.fromEntries([
    'Settings', 'AgentPreset', 'NewChat', 'Personalization', 'Users', 'Refresh',
    'Close', 'ChevronRight', 'ChevronDown', 'FolderOpen', 'Eye',
  ].map((icon) => [`Icon${icon}OutlineRegular`, () => null])),
  IconSparkleRegular: () => null,
  Switch: () => null,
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

  it.each([
    { kind: 'bot', efforts: ['high'] },
    { kind: 'group', efforts: [] },
  ])('rechecks late limits after switching profiles and leaving the $kind runtime tab', async ({ kind, efforts }) => {
    const pending = Promise.withResolvers<CatalogModelItem[]>()
    const probe = vi.spyOn(bridgeApi, 'profileModels').mockReturnValue(pending.promise)
    const save = vi.fn().mockResolvedValue(undefined)
    const target = {
      botId: bot.id, botName: bot.name, chatId: 'oc_team',
      config: { ...selected, botId: bot.id, runtimeMode: 'override', listener: { enabled: false }, workingDir: '', workspaceName: '' },
    } as GroupView
    await act(async () => root.render(kind === 'bot'
      ? createElement(BotConfigDialog, { ...botProps, target: bot, onSave: save })
      : createElement(GroupConfigDialog, {
          target, bots: [bot], runtimes: [runtime], models: base, listenerTemplates: [],
          onClose: vi.fn(), onSave: save,
        })))
    await click(button('Agent 运行时'))
    await choose('启动配置', '')
    await choose('启动配置', 'a')
    await choose('推理强度', 'ultra')
    expect(control('推理强度')?.textContent).toBe('Ultra')
    await click(button('基本信息'))
    await act(async () => pending.resolve([{ ...limited, reasoningEfforts: efforts }]))
    await click(button('保存'))
    expect(probe).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    const body = JSON.parse(JSON.stringify(save.mock.calls[0]![0]))
    expect(body).toMatchObject({ runtimeProfileId: 'a', model })
    if (kind === 'bot') expect(body).not.toHaveProperty('reasoningEffort')
    else expect(body.reasoningEffort).toBe('')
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
