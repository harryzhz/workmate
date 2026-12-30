/**
 * Defensive compatibility adapters for DSH Host internal locale dictionaries and sidebar slot ordering.
 * All mutations guard shapes & catch frozen-object errors so future DSH host changes degrade gracefully.
 */

export interface DshLocaleServiceLike {
  readonly dicts?: Map<string, Map<string, Record<string, string>>>
  readonly subscribe?: (fn: () => void) => () => void
  readonly getSnapshot?: () => { readonly active?: string }
  readonly publish?: (active: string, persist?: boolean) => void
}

export interface DshHostCompatContextLike {
  readonly get?: (name: string) => unknown
  readonly inject?: (deps: readonly string[], callback: (scope: never) => void) => void
  readonly effect?: (fn: () => () => void, label?: string) => void
  readonly slots?: {
    readonly entriesOfSlot?: (slotName: string) => Iterable<{ readonly options?: unknown }> | undefined
    readonly subscribe?: (slotName: string, listener: () => void) => () => void
  }
}

export const PLUGINS_SIDEBAR_ORDER = 30

export function patchScheduleLocaleDicts(locale: DshLocaleServiceLike | undefined): boolean {
  if (!locale || !(locale.dicts instanceof Map)) return false
  const map = locale.dicts.get('schedule.manager')
  if (!(map instanceof Map)) return false
  let changed = false
  for (const [lang, dict] of map.entries()) {
    if (!dict || typeof dict !== 'object') continue
    const isZh = String(lang).toLowerCase().startsWith('zh')
    const nextLabel = isZh ? '自动化' : 'Automation'
    try {
      if (dict.panel !== nextLabel) {
        dict.panel = nextLabel
        changed = true
      }
      if (dict.title !== nextLabel) {
        dict.title = nextLabel
        changed = true
      }
    } catch {
      // Ignore frozen dictionary entries in future DSH versions.
    }
  }
  if (changed && typeof locale.publish === 'function') {
    const active = locale.getSnapshot?.()?.active
    if (active) {
      try {
        locale.publish(active, false)
      } catch {
        // Non-fatal.
      }
    }
  }
  return changed
}

export function installScheduleLocaleCompat(ctx: DshHostCompatContextLike): void {
  const bindLocale = (
    locale: DshLocaleServiceLike | undefined,
    hostScope: { readonly effect?: DshHostCompatContextLike['effect'] },
  ) => {
    if (!locale) return
    let syncing = false
    const sync = () => {
      if (syncing) return
      syncing = true
      try {
        patchScheduleLocaleDicts(locale)
      } finally {
        syncing = false
      }
    }
    sync()
    if (typeof locale.subscribe === 'function') {
      try {
        const unsub = locale.subscribe(sync)
        if (typeof unsub === 'function') {
          hostScope.effect?.(() => unsub, 'workmate-ui.schedule-locale-rename')
        }
      } catch {
        // Non-fatal.
      }
    }
  }

  try {
    const immediateLocale = ctx.get?.('locale') as DshLocaleServiceLike | undefined
    if (immediateLocale) {
      bindLocale(immediateLocale, ctx)
    }
  } catch {
    // Non-fatal.
  }

  ctx.inject?.(['locale'], (scope: { locale?: DshLocaleServiceLike; effect?: DshHostCompatContextLike['effect'] }) => {
    bindLocale(scope.locale, scope)
  })
}

/**
 * Keep built-in "插件" (`id: 'plugins'`, default `order: 0`) positioned below "任务" (`order: 25`).
 * Target top-level sidebar order: 控制台 (-30) -> 观测枢 (-20) -> 自动化 (10) -> 记忆库 (20) -> 任务 (25) -> 插件 (30).
 */
export function repositionPluginsSidebarEntry(ctx: DshHostCompatContextLike): boolean {
  try {
    const entries = ctx.slots?.entriesOfSlot?.('sidebar.panellist')
    if (!entries) return false
    let updated = false
    for (const entry of entries) {
      const opts = entry?.options as { id?: unknown; order?: number } | undefined
      if (opts?.id === 'plugins' && opts.order !== PLUGINS_SIDEBAR_ORDER) {
        opts.order = PLUGINS_SIDEBAR_ORDER
        updated = true
      }
    }
    return updated
  } catch {
    return false
  }
}

export function installPluginsSidebarOrderCompat(ctx: DshHostCompatContextLike): void {
  repositionPluginsSidebarEntry(ctx)
  if (typeof ctx.slots?.subscribe !== 'function') return
  try {
    const unsubSidebarOrder = ctx.slots.subscribe('sidebar.panellist', () => {
      if (repositionPluginsSidebarEntry(ctx)) {
        const loc = ctx.get?.('locale') as DshLocaleServiceLike | undefined
        const active = loc?.getSnapshot?.()?.active
        if (active && typeof loc?.publish === 'function') {
          queueMicrotask(() => {
            try {
              loc.publish?.(active, false)
            } catch {
              // Ignore.
            }
          })
        }
      }
    })
    if (typeof unsubSidebarOrder === 'function') {
      ctx.effect?.(() => unsubSidebarOrder, 'workmate-ui.sidebar-plugins-order')
    }
  } catch {
    // Non-fatal if host slot subscription signature changes.
  }
}
