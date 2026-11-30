import { describe, expect, it, vi } from 'vitest'
import {
  installDshHostCompat,
  patchScheduleLocaleDicts,
  PLUGINS_SIDEBAR_ORDER,
  repositionPluginsSidebarEntry,
} from '../src/host-compat/index.js'

describe('host-compat defensive boundary', () => {
  it('patches schedule.manager locale dictionaries and degrades gracefully on frozen objects', () => {
    const publish = vi.fn()
    const zh = { panel: '定时任务', title: '定时任务' }
    const frozenEn = Object.freeze({ panel: 'Schedules', title: 'Schedules' })
    const dicts = new Map([
      [
        'schedule.manager',
        new Map<string, Record<string, string>>([
          ['zh-CN', zh],
          ['en-US', frozenEn as Record<string, string>],
        ]),
      ],
    ])
    expect(
      patchScheduleLocaleDicts({
        dicts,
        getSnapshot: () => ({ active: 'zh-CN' }),
        publish,
      }),
    ).toBe(true)
    expect(zh).toEqual({ panel: '自动化', title: '自动化' })
    expect(publish).toHaveBeenCalledWith('zh-CN', false)
  })

  it('repositions plugins sidebar slot order and survives missing or throwing host slot internals', () => {
    const pluginsOpts = { id: 'plugins', order: 0 }
    expect(
      repositionPluginsSidebarEntry({
        slots: {
          entriesOfSlot: () => [{ options: pluginsOpts }, { options: { id: 'other', order: 5 } }],
        },
      }),
    ).toBe(true)
    expect(pluginsOpts.order).toBe(PLUGINS_SIDEBAR_ORDER)

    // Throwing entriesOfSlot must not crash UI plugin mount
    expect(
      repositionPluginsSidebarEntry({
        slots: {
          entriesOfSlot: () => {
            throw new Error('slot internals changed')
          },
        },
      }),
    ).toBe(false)

    // Empty / minimal host context must never throw
    expect(() => installDshHostCompat({})).not.toThrow()
  })
})
