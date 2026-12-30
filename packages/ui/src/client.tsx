import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  Button,
  IconAlarmClockOutlineRegular,
  IconChecklistOutlineRegular,
  IconDatabaseOutlineRegular,
  IconGaugeOutlineRegular,
  IconNewChatOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconUsersOutlineRegular,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { applyWorkmateBrandClient } from '@workmate/brand/client'
import { installAppsAnswers } from './host-compat/apps-answer.js'
import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from './api.js'
import { BotConfigDialog } from './components/BotConfigDialog.js'
import { ConfirmDialog, type ConfirmRequest } from './components/ConfirmDialog.js'
import { CreateTeamDialog } from './components/CreateTeamDialog.js'
import { resolveEffectiveBotId } from './components/fields.js'
import { GroupConfigDialog } from './components/GroupConfigDialog.js'
import { LarkAuthDialog } from './components/LarkAuthDialog.js'
import {
  PluginUpdateIcon,
  RobotTabIcon,
  ShieldAuthIcon,
} from './components/LarkLogo.js'
import { MemoryEditDialog, type MemoryDialogRequest } from './components/MemoryEditDialog.js'
import {
  PENDING_SELF_RELOAD_STORAGE_KEY,
  PluginUpdateDialog,
  consumePendingSelfReloadMarker,
  markPendingSelfReload,
} from './components/PluginUpdateDialog.js'
import { ReminderEditDialog } from './components/ReminderEditDialog.js'
import { ScheduleEditorDialog, type ScheduleEditorRequest } from './components/ScheduleEditorDialog.js'
import { TaskBadge } from './components/TaskBadge.js'
import { TeamConfigDialog, type TeamConfigDialogTarget } from './components/TeamConfigDialog.js'
import {
  installDshHostCompat,
  installWorkspaceStreamGuard,
  type WorkspaceStreamGuardScope,
} from './host-compat/index.js'
import {
  activateDshSession,
  activateDshSessionDetailed,
  parseSessionDeepLinkFromLocation,
  stripSessionDeepLinkUrl,
  type LayoutNavigationLike,
  type SessionActivationResult,
  type WorkspaceNavigationScope,
} from './session-navigation.js'
import {
  fetchBridgeCockpit,
  fetchBridgeCollabTeams,
  fetchBridgeDreamSessions,
  fetchBridgeGroups,
  fetchBridgePluginUpdates,
  fetchBridgeRuntimes,
  fetchBridgeSchedulesAndReminders,
  useBridgeData,
} from './state.js'
import { ensureLarkUiStyles } from './styles.js'
import type {
  BotConfig,
  BotRecord,
  GroupView,
  PluginUpdateOperation,
  ReminderItem,
} from './types.js'
import { BotsView, type BotsSubView } from './views/BotsView.js'
import { GroupsView } from './views/GroupsView.js'
import { MemoryView, prefetchMemories } from './views/MemoryView.js'
import { ObservabilityView } from './views/ObservabilityView.js'
import { SchedulesView, type AutomationKind } from './views/SchedulesView.js'
import { TasksView } from './views/TasksView.js'
import { SessionsView, type SessionsNavIntent } from './views/SessionsView.js'

export const COCKPIT_PANEL_ID = 'workmate-cockpit'
export const WORKBENCH_PANEL_ID = 'workmate-workbench'
export const AUTOMATION_PANEL_ID = 'schedules'
export const MEMORY_PANEL_ID = 'workmate-memory'
export const TASKS_PANEL_ID = 'workmate-tasks'

export type WorkmatePanelId =
  | typeof COCKPIT_PANEL_ID
  | typeof WORKBENCH_PANEL_ID
  | typeof AUTOMATION_PANEL_ID
  | typeof MEMORY_PANEL_ID
  | typeof TASKS_PANEL_ID

type WorkbenchTab = 'bots' | 'groups' | 'sessions'

export const WORKBENCH_TAB_KEYS: readonly WorkbenchTab[] = [
  'bots',
  'groups',
  'sessions',
]

const WORKBENCH_TABS: ReadonlyArray<{ key: WorkbenchTab; label: string; icon: ReactNode }> = [
  { key: 'bots', label: '数字伙伴', icon: <RobotTabIcon size={16} /> },
  { key: 'groups', label: '协作空间', icon: <IconUsersOutlineRegular size={16} /> },
  { key: 'sessions', label: '会话', icon: <IconNewChatOutlineRegular size={16} /> },
]

function CockpitSidebarIcon({ size = 18 }: { readonly size?: number }) {
  return <IconGaugeOutlineRegular size={size} />
}

function WorkbenchSidebarIcon({ size = 18 }: { readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="2.75" y="2.75" width="6.25" height="6.25" rx="1.6" stroke="currentColor" strokeWidth="1.5" />
      <rect x="11" y="2.75" width="6.25" height="6.25" rx="1.6" stroke="currentColor" strokeWidth="1.5" />
      <rect x="2.75" y="11" width="6.25" height="6.25" rx="1.6" stroke="currentColor" strokeWidth="1.5" />
      <rect x="11" y="11" width="6.25" height="6.25" rx="1.6" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function AutomationSidebarIcon({ size = 18 }: { readonly size?: number }) {
  return <IconAlarmClockOutlineRegular size={size} />
}

function MemorySidebarIcon({ size = 18 }: { readonly size?: number }) {
  return <IconDatabaseOutlineRegular size={size} />
}

let openDshSession: ((sessionId: string) => Promise<SessionActivationResult>) | undefined
let startDshScheduleChat: (() => void) | undefined
let pendingPostSelfReloadOpId: string | undefined
let pendingPostSelfReloadTab: WorkbenchTab | undefined
let currentActiveTab: WorkbenchTab = 'bots'
let currentMountedPanel: WorkmatePanelId | undefined

const VALID_WORKBENCH_TABS = new Set<WorkbenchTab>(WORKBENCH_TAB_KEYS)
const VALID_PANELS = new Set<WorkmatePanelId>([
  COCKPIT_PANEL_ID,
  WORKBENCH_PANEL_ID,
  AUTOMATION_PANEL_ID,
  MEMORY_PANEL_ID,
  TASKS_PANEL_ID,
])

function normalizeRestoredTab(raw: string | undefined): WorkbenchTab | undefined {
  if (!raw) return undefined
  return VALID_WORKBENCH_TABS.has(raw as WorkbenchTab) ? (raw as WorkbenchTab) : undefined
}

function normalizeRestoredPanel(raw: string | undefined, tab?: string): WorkmatePanelId {
  if (raw && VALID_PANELS.has(raw as WorkmatePanelId)) return raw as WorkmatePanelId
  if (tab === 'cockpit') return COCKPIT_PANEL_ID
  if (tab === 'schedules') return AUTOMATION_PANEL_ID
  if (tab === 'memory') return MEMORY_PANEL_ID
  if (tab === 'tasks') return TASKS_PANEL_ID
  if (tab && VALID_WORKBENCH_TABS.has(tab as WorkbenchTab)) return WORKBENCH_PANEL_ID
  return WORKBENCH_PANEL_ID
}

function usePendingSelfReloadNotice(
  refresh: () => Promise<void>,
  setToast: (toast: { text: string; ok: boolean } | null) => void,
) {
  useEffect(() => {
    const opId = pendingPostSelfReloadOpId
    if (!opId) return
    pendingPostSelfReloadOpId = undefined
    let cancelled = false
    const activeStates = new Set([
      'queued',
      'verifying',
      'draining',
      'removing',
      'installing',
      'restoring',
    ])
    void (async () => {
      const deadline = Date.now() + 20_000
      let lastOp: PluginUpdateOperation | undefined
      while (!cancelled && Date.now() < deadline) {
        try {
          const op = await bridgeApi.pluginUpdateStatus(opId)
          if (cancelled) return
          if (op) {
            lastOp = op
            if (!activeStates.has(op.status)) {
              setToast({ text: op.message, ok: op.status === 'succeeded' })
              await Promise.all([
                refresh(),
                fetchBridgeRuntimes(true),
                fetchBridgePluginUpdates({ check: true }),
              ])
              return
            }
          }
        } catch {
          // Ignore transient RPC errors immediately after self-reload.
        }
        await new Promise((resolve) => window.setTimeout(resolve, 400))
      }
      if (!cancelled && lastOp?.message) {
        setToast({ text: lastOp.message, ok: lastOp.status === 'succeeded' })
        await fetchBridgePluginUpdates({ check: true })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
}

function handleOpenSessionWithToast(
  sessionId: string,
  setToast: (toast: { text: string; ok: boolean } | null) => void,
) {
  const opener = openDshSession
  if (!opener) {
    setToast({ text: '会话视图尚未就绪，请稍后重试', ok: false })
    return
  }
  void opener(sessionId).then((res) => {
    if (!res.ok) {
      setToast({ text: res.message, ok: false })
    }
  })
}

function WorkmateCockpitPage() {
  const data = useBridgeData({ scope: 'cockpit' })
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null)

  useEffect(() => {
    currentMountedPanel = COCKPIT_PANEL_ID
    return () => {
      if (currentMountedPanel === COCKPIT_PANEL_ID) currentMountedPanel = undefined
    }
  }, [])

  // Quietly warm Console (`groups`), Automation (`schedules`/`reminders`) and Memory (`memories`)
  // caches once after Cockpit renders so first-time navigation opens immediately on frame 0.
  const warmedCachesRef = useRef(false)
  useEffect(() => {
    if (!data.cockpit || warmedCachesRef.current) return
    warmedCachesRef.current = true
    const timer = window.setTimeout(() => {
      void fetchBridgeGroups(false).catch(() => {})
      void fetchBridgeCollabTeams(false).catch(() => {})
      void fetchBridgeSchedulesAndReminders(false).catch(() => {})
      void fetchBridgeDreamSessions(false).catch(() => {})
      const singleBotId = data.bots.length === 1 ? data.bots[0]?.id : undefined
      void prefetchMemories(singleBotId)
    }, 150)
    return () => window.clearTimeout(timer)
  }, [data.cockpit, data.bots])

  usePendingSelfReloadNotice(data.refresh, setToast)

  return (
    <div className="fb-page">
      <div className="fb-container">
        <header className="fb-header">
          <h1 className="fb-title">
            <span>观测枢</span>
          </h1>
        </header>

        {data.error && <div className="fb-card fb-empty">无法连接 WorkMate 服务：{data.error}</div>}

        <ObservabilityView
          cockpit={data.cockpit}
          cockpitUpdatedAtMs={data.cockpitUpdatedAtMs}
          bots={data.bots}
          runtimes={data.runtimes}
          models={data.models}
          onOpenSession={(sid) => handleOpenSessionWithToast(sid, setToast)}
          onRefreshOverview={data.refresh}
          onToast={(text, ok = true) => setToast({ text, ok })}
        />
      </div>

      {toast && (
        <Toast
          key={toast.text}
          text={toast.text}
          {...(toast.ok ? { tone: 'success' as const } : {})}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  )
}

function WorkmateWorkbenchPage() {
  const [tab, setTab] = useState<WorkbenchTab>(() => {
    const restored = pendingPostSelfReloadTab
    pendingPostSelfReloadTab = undefined
    return restored ?? 'bots'
  })
  const data = useBridgeData({ scope: 'workbench', workbenchTab: tab })
  const [botsSubView, setBotsSubView] = useState<BotsSubView>('bots')
  const [sessionsNavIntent, setSessionsNavIntent] = useState<SessionsNavIntent | null>(null)
  const [editingBot, setEditingBot] = useState<BotRecord | 'new' | null>(null)
  const [editingGroup, setEditingGroup] = useState<GroupView | null>(null)
  const [editingTeam, setEditingTeam] = useState<TeamConfigDialogTarget | null>(null)
  const [teamDialogOpen, setTeamDialogOpen] = useState(false)
  const [teamBindChatId, setTeamBindChatId] = useState<string | undefined>(undefined)
  const [authOpen, setAuthOpen] = useState(false)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null)
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    currentActiveTab = tab
  }, [tab])

  useEffect(() => {
    currentMountedPanel = WORKBENCH_PANEL_ID
    return () => {
      if (currentMountedPanel === WORKBENCH_PANEL_ID) currentMountedPanel = undefined
    }
  }, [])

  // Quietly warm Observatory (`cockpit`), Automation (`schedules`/`reminders`) and Memory (`memories`)
  // caches once after Console renders so first-time navigation opens immediately on frame 0.
  const warmedCachesRef = useRef(false)
  useEffect(() => {
    if (warmedCachesRef.current || (!data.auth && data.bots.length === 0)) return
    warmedCachesRef.current = true
    const timer = window.setTimeout(() => {
      void fetchBridgeCockpit(false).catch(() => {})
      void fetchBridgeSchedulesAndReminders(false).catch(() => {})
      void fetchBridgeDreamSessions(false).catch(() => {})
      const singleBotId = data.bots.length === 1 ? data.bots[0]?.id : undefined
      void prefetchMemories(singleBotId)
    }, 150)
    return () => window.clearTimeout(timer)
  }, [data.auth, data.bots])

  usePendingSelfReloadNotice(data.refresh, setToast)

  const act = async (task: () => Promise<unknown>, success?: string) => {
    try {
      await task()
      if (success) setToast({ text: success, ok: true })
    } catch (err) {
      setToast({ text: `操作失败：${err instanceof Error ? err.message : String(err)}`, ok: false })
    } finally {
      await data.refresh()
    }
  }

  const saveBot = async (config: BotConfig, existingId: string | null) => {
    const { larkAppSecret, ...rest } = config
    const body = { ...rest, ...(larkAppSecret?.trim() ? { larkAppSecret: larkAppSecret.trim() } : {}) } as BotConfig
    const res = await (existingId ? bridgeApi.updateBot(existingId, body) : bridgeApi.createBot(body))
    const syncNote =
      res.platformSync && !res.platformSync.synced && res.platformSync.message
        ? `（本地已保存；${res.platformSync.message}）`
        : ''
    setToast({ text: `已保存${syncNote}`, ok: true })
    await data.refresh()
  }

  const syncChats = () => {
    setSyncing(true)
    void act(async () => setToast({ text: `已同步 ${await bridgeApi.syncAllChats()} 个协作群`, ok: true })).finally(
      () => setSyncing(false),
    )
  }

  const handleOpenTeamGroup = (teamId: string, chatId: string) => {
    const team = data.collabTeams.find((t) => t.id === teamId)
    if (!team) {
      setToast({ text: '未找到对应的协作小队，请刷新后重试', ok: false })
      return
    }
    setEditingTeam({ team, initialSection: 'groups', initialChatId: chatId })
  }

  const handleOpenTeamById = (teamId: string, section: 'basic' | 'members' | 'groups' = 'members') => {
    const existing = data.collabTeams.find((t) => t.id === teamId)
    if (existing) {
      setEditingTeam({ team: existing, initialSection: section })
      return
    }
    void bridgeApi
      .getCollabTeam(teamId)
      .then((res) => {
        setEditingTeam({ team: res.team, initialSection: section })
      })
      .catch(() => {
        setTab('bots')
        setBotsSubView('teams')
      })
  }

  const handleBindTeamToChat = (teamId: string, chatId: string, forceReplace = false) => {
    const team = data.collabTeams.find((t) => t.id === teamId)
    const chatName =
      data.groups.find((g) => g.chatId === chatId && g.chatName.trim())?.chatName || chatId
    const runBind = async () => {
      await bridgeApi.upsertCollabTeamBinding(teamId, chatId, {
        enabled: true,
        ...(forceReplace ? { forceReplace: true } : {}),
      })
      await data.refresh()
      setToast({
        text: `已将「${team?.name || teamId}」绑定到「${chatName}」`,
        ok: true,
      })
      if (team) {
        setEditingTeam({ team, initialSection: 'groups', initialChatId: chatId })
      }
    }
    if (forceReplace) {
      setConfirm({
        title: `切换「${chatName}」的协作小队？`,
        description: `每个群至多绑定 1 个协作小队。切换后将改为由「${team?.name || teamId}」托管本群协作。`,
        confirmLabel: '确认切换',
        run: () => act(runBind),
      })
      return
    }
    void act(runBind)
  }

  const handleOpenSession = (sessionId: string) => handleOpenSessionWithToast(sessionId, setToast)

  const opIdentity = data.auth?.openPlatform.authenticated ? data.auth.openPlatform.identity : undefined
  const bridgePluginStatus = data.pluginUpdates?.plugins.find((p) => p.id === 'workmate')
  const runningBridgeVer = bridgePluginStatus?.runningVersion ?? bridgePluginStatus?.installedVersion
  const updatableCount = data.pluginUpdates?.updatableCount ?? 0

  return (
    <div className="fb-page">
      <div className="fb-container">
        <header className="fb-header">
          <h1 className="fb-title">
            <span>控制台</span>
          </h1>
          <div className="fb-actions">
            <Button
              variant="outline"
              icon={<PluginUpdateIcon size={16} />}
              onClick={() => setUpdateOpen(true)}
            >
              {updatableCount > 0 ? (
                <>
                  <span>有更新</span>
                  <span className="fb-update-btn-dot" aria-hidden="true" />
                </>
              ) : runningBridgeVer ? (
                `v${runningBridgeVer}`
              ) : (
                '检查更新'
              )}
            </Button>
            <Button
              variant="outline"
              icon={<ShieldAuthIcon size={16} />}
              onClick={() => {
                void data.refreshAuth(true)
                setAuthOpen(true)
              }}
            >
              {opIdentity ? `已认证 · ${opIdentity.userName}` : '渠道认证'}
            </Button>
            {tab === 'bots' && botsSubView === 'bots' && (
              <>
                <Button
                  variant="outline"
                  icon={<IconUsersOutlineRegular size={16} />}
                  onClick={() => setBotsSubView('teams')}
                >
                  管理协作小队
                </Button>
                <Button variant="primary" icon={<IconPlusOutlineRegular size={16} />} onClick={() => setEditingBot('new')}>
                  新增数字伙伴
                </Button>
              </>
            )}
            {tab === 'bots' && botsSubView === 'teams' && (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    setTeamBindChatId(undefined)
                    setTeamDialogOpen(true)
                  }}
                >
                  从模板批量建队
                </Button>
                <Button
                  variant="primary"
                  icon={<IconPlusOutlineRegular size={16} />}
                  disabled={data.bots.length < 2}
                  onClick={() => setEditingTeam({ team: 'new', initialSection: 'basic' })}
                >
                  新建协作小队
                </Button>
              </>
            )}
            {tab === 'groups' && (
              <Button
                variant="outline"
                icon={<IconRefreshOutlineRegular size={16} />}
                disabled={syncing || data.bots.length === 0}
                onClick={syncChats}
              >
                同步协作群
              </Button>
            )}
          </div>
        </header>

        <nav className="fb-tabs" aria-label="控制台">
          {WORKBENCH_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className="fb-tab"
              aria-current={tab === t.key ? 'page' : undefined}
              onClick={() => {
                setSessionsNavIntent(null)
                setTab(t.key)
              }}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </nav>

        {data.error && <div className="fb-card fb-empty">无法连接 WorkMate 服务：{data.error}</div>}

        {tab === 'bots' && (
          <BotsView
            bots={data.bots}
            groups={data.groups}
            collabTeams={data.collabTeams}
            collabTeamBindings={data.collabTeamBindings}
            subView={botsSubView}
            onSubViewChange={setBotsSubView}
            runtimes={data.runtimes}
            models={data.models}
            teamActions={{
              create: () => setEditingTeam({ team: 'new', initialSection: 'basic' }),
              createFromTemplate: () => {
                setTeamBindChatId(undefined)
                setTeamDialogOpen(true)
              },
              edit: (team, initialSection = 'basic') =>
                setEditingTeam({ team, initialSection }),
              duplicate: (team) =>
                setEditingTeam({ team: 'new', initialSection: 'basic', cloneFrom: team }),
              remove: (team) =>
                setConfirm({
                  title: `解散「${team.name}」？`,
                  description:
                    '解散后将移除该协作小队及其全部群绑定，所有数字伙伴与原有单群配置都会完整保留。',
                  confirmLabel: '解散小队',
                  run: () => act(() => bridgeApi.deleteCollabTeam(team.id), '已解散协作小队'),
                }),
              viewCollabTasks: (team) => {
                setSessionsNavIntent((prev) => ({
                  filter: 'collab',
                  teamId: team.id,
                  seq: (prev?.seq ?? 0) + 1,
                }))
                setTab('sessions')
              },
            }}
            actions={{
              edit: setEditingBot,
              toggle: (bot) => void act(() => bridgeApi.toggleBot(bot.id)),
              reconnect: (bot) => void act(() => bridgeApi.reconnectBot(bot.id), '已重新连接'),
              syncProfile: (bot) => void act(() => bridgeApi.syncBotProfile(bot.id), '已同步渠道头像与签名'),
              syncEvents: (bot) =>
                void act(async () => {
                  const res = await bridgeApi.syncBotEvents(bot.id)
                  const r = res.result
                  if (r.synced && r.skipped) {
                    setToast({ text: `「${bot.name}」基线事件与卡片回调已齐全`, ok: true })
                  } else if (r.synced && r.callbackReady !== false) {
                    const ver = r.version ? `并发布 v${r.version}` : ''
                    setToast({ text: `已补齐「${bot.name}」事件与卡片回调${ver}`, ok: true })
                  } else {
                    setToast({
                      text: r.callbackError || r.message || `「${bot.name}」回调补配未完成，请前往开放平台手动配置`,
                      ok: false,
                    })
                  }
                }),
              syncChats: (bot) =>
                void act(async () => setToast({ text: `已同步 ${await bridgeApi.syncBotChats(bot.id)} 个协作群`, ok: true })),
              remove: (bot) =>
                setConfirm({
                  title: `删除「${bot.name}」？`,
                  description: '数字伙伴及其协作空间配置会被移除，已有会话记录保留。',
                  confirmLabel: '删除',
                  run: () => act(() => bridgeApi.deleteBot(bot.id), '已删除'),
                }),
            }}
          />
        )}
        {tab === 'groups' && (
          <GroupsView
            groups={data.groups}
            bots={data.bots}
            collabTeams={data.collabTeams}
            collabTeamBindings={data.collabTeamBindings}
            runtimes={data.runtimes}
            models={data.models}
            actions={{
              edit: setEditingGroup,
              setEnabled: (g, enabled) => void act(() => bridgeApi.saveGroup({ ...g.config, enabled })),
              openTeamGroup: handleOpenTeamGroup,
              bindTeamToChat: handleBindTeamToChat,
              unbindTeamFromChat: (teamId, chatId) => {
                const teamName = data.collabTeams.find((t) => t.id === teamId)?.name || teamId
                const chatName =
                  data.groups.find((g) => g.chatId === chatId && g.chatName.trim())?.chatName ||
                  chatId
                setConfirm({
                  title: `解除「${chatName}」与「${teamName}」的绑定？`,
                  description: '解绑后各伙伴将恢复其原有单群配置与独立设置。',
                  confirmLabel: '解除绑定',
                  run: () =>
                    act(
                      () => bridgeApi.deleteCollabTeamBinding(teamId, chatId),
                      '已解除小队绑定',
                    ),
                })
              },
              batchSetChatEnabled: (chatGroups, enabled) =>
                void act(
                  async () => {
                    for (const g of chatGroups) {
                      if (g.config.enabled !== enabled) {
                        await bridgeApi.saveGroup({ ...g.config, enabled })
                      }
                    }
                  },
                  enabled ? '已启用群内全部伙伴响应' : '已停用群内全部伙伴响应',
                ),
              reset: (g) => {
                const bot = data.bots.find((b) => b.id === g.botId)
                setConfirm({
                  title: `恢复「${g.chatName}」的默认配置？`,
                  description:
                    bot?.groupAccessMode === 'configured_only'
                      ? '本群的单独设置会被清除并停用，重新启用或配置时将使用新群默认设置。'
                      : '本群的单独设置会被清除，之后跟随数字伙伴默认配置。',
                  confirmLabel: '恢复默认',
                  run: () => act(() => bridgeApi.resetGroup(g.botId, g.chatId), '已恢复默认'),
                })
              },
              remove: (g) =>
                setConfirm({
                  title: `删除「${g.chatName}」记录？`,
                  description: `将移除「${g.botName}」在此群的配置记录，已有会话与长期记忆保留；若数字伙伴仍在群内或后续重新入群，同步后会按默认配置重新出现。`,
                  confirmLabel: '删除记录',
                  run: () => act(() => bridgeApi.deleteGroup(g.botId, g.chatId), '已删除群聊记录'),
                }),
            }}
          />
        )}
        {tab === 'sessions' && (
          <SessionsView
            bindings={data.bindings}
            topics={data.topics}
            topicsLoaded={data.topicsLoaded}
            collabTasks={data.collabTasks}
            collabTasksLoaded={data.collabTasksLoaded}
            collabTeams={data.collabTeams}
            triageSessions={data.triageSessions}
            events={data.events}
            bots={data.bots}
            runtimes={data.runtimes}
            models={data.models}
            navIntent={sessionsNavIntent}
            onOpen={handleOpenSession}
            onToast={(text, ok = true) => setToast({ text, ok })}
            onUnbind={(b) => void act(() => bridgeApi.unbind(b.routeKey), '会话已归档')}
            onDeleteTriageSession={(s) =>
              void act(() => bridgeApi.deleteTriageSession(s.sessionId), '已移除记录')
            }
            onClearTriageSessions={() =>
              setConfirm({
                title: '清空智能分流会话记录？',
                description: '仅清理列表中的分流记录索引，不影响正在进行的群聊对话。',
                confirmLabel: '清空记录',
                run: () => act(() => bridgeApi.clearTriageSessions(), '已清空分流记录'),
              })
            }
            onRotateViewerSecret={() =>
              setConfirm({
                title: '重置所有只读会话链接？',
                description:
                  '重置后将更换签名密钥并断开当前所有访客只读连接，此前已发送到群聊的只读链接全部失效，新消息卡片不受影响。',
                confirmLabel: '重置密钥',
                run: () => act(() => bridgeApi.rotateViewerSecret(), '已重置只读链接密钥，历史分享链接已失效'),
              })
            }
          />
        )}
      </div>

      <BotConfigDialog
        target={editingBot}
        bots={data.bots}
        groups={data.groups}
        runtimes={data.runtimes}
        runtimeConcurrency={data.runtimeConcurrency}
        models={data.models}
        triageDefaults={data.triageDefaults}
        auth={data.auth}
        onClose={() => setEditingBot(null)}
        onSave={saveBot}
        onAutoCreated={async () => {
          setToast({ text: '数字伙伴已自动创建并接入', ok: true })
          await data.refresh()
          await data.refreshAuth()
        }}
        onExistingImported={async (botName, eventSync) => {
          let text = `数字伙伴「${botName}」已接入`
          if (eventSync) {
            if (eventSync.synced && eventSync.skipped) {
              text = `数字伙伴「${botName}」已接入（基线事件与卡片回调已齐全）`
            } else if (eventSync.synced && eventSync.callbackReady !== false) {
              const ver = eventSync.version ? `并发布 v${eventSync.version}` : ''
              const parts: string[] = []
              if (eventSync.addedEvents.length > 0) parts.push(`新增 ${eventSync.addedEvents.length} 项事件`)
              if (eventSync.addedCallbacks.length > 0 || eventSync.callbackModeSwitched) {
                parts.push('已开启卡片回调')
              }
              const added = parts.length > 0 ? parts.join('、') : '已同步长连接配置'
              text = `数字伙伴「${botName}」已接入，${added}${ver}`
            } else {
              const reason = eventSync.callbackError || eventSync.message
              text = `数字伙伴「${botName}」已接入，但事件/回调补齐未完成${reason ? `：${reason}` : ''}`
            }
          }
          setToast({ text, ok: !eventSync || (eventSync.synced && eventSync.callbackReady !== false) })
          await data.refresh()
        }}
        onRefresh={data.refresh}
        onProfilesChanged={data.refreshRuntimes}
        onAuthUpdated={data.refreshAuth}
        onOpenAuth={() => setAuthOpen(true)}
        onOpenSession={handleOpenSession}
      />
      <GroupConfigDialog
        key={editingGroup?.key}
        target={editingGroup}
        bots={data.bots}
        groups={data.groups}
        collabTeams={data.collabTeams}
        collabTeamBindings={data.collabTeamBindings}
        runtimes={data.runtimes}
        runtimeConcurrency={data.runtimeConcurrency}
        models={data.models}
        listenerTemplates={data.listenerTemplates}
        collabTemplates={data.collabTemplates}
        triageDefaults={data.triageDefaults}
        onClose={() => setEditingGroup(null)}
        onProfilesChanged={data.refreshRuntimes}
        onOpenTeamGroup={handleOpenTeamGroup}
        onAdoptGroupAsTeam={async (botId, chatId) => {
          const res = await bridgeApi.adoptGroupAsCollabTeam({ botId, chatId })
          await data.refresh()
          setToast({ text: `已转存为协作小队「${res.team.name}」并绑定本群`, ok: true })
          setEditingTeam({ team: res.team, initialSection: 'groups', initialChatId: chatId })
        }}
        onOpenCreateTeam={(chatId) => {
          setTeamBindChatId(chatId)
          setTeamDialogOpen(true)
        }}
        onSave={async (config, opts) => {
          const res = await bridgeApi.saveGroup(config, opts)
          const synced = res.syncedLocalBotIds?.length ?? 0
          setToast({
            text: synced > 0 ? `已保存，并同步 ${synced} 个本机同群伙伴` : '已保存',
            ok: true,
          })
          await data.refresh()
        }}
      />
      <TeamConfigDialog
        target={editingTeam}
        allTeams={data.collabTeams}
        allBindings={data.collabTeamBindings}
        bots={data.bots}
        groups={data.groups}
        runtimes={data.runtimes}
        runtimeConcurrency={data.runtimeConcurrency}
        models={data.models}
        onClose={() => setEditingTeam(null)}
        onProfilesChanged={data.refreshRuntimes}
        onSaved={async (saved, isNew, opts) => {
          setToast({
            text: isNew ? `已创建协作小队「${saved.name}」` : `已保存协作小队「${saved.name}」`,
            ok: true,
          })
          if (opts?.keepOpen) {
            setEditingTeam({ team: saved, initialSection: 'groups' })
          }
          await data.refresh()
        }}
        onBindingsChanged={async (message) => {
          if (message) setToast({ text: message, ok: true })
          await data.refresh()
        }}
      />
      <CreateTeamDialog
        open={teamDialogOpen}
        templates={data.collabTemplates}
        bots={data.bots}
        groups={data.groups}
        runtimes={data.runtimes}
        models={data.models}
        auth={data.auth}
        initialBindChatId={teamBindChatId}
        onClose={() => {
          setTeamDialogOpen(false)
          setTeamBindChatId(undefined)
        }}
        onOpenAuth={() => {
          void data.refreshAuth(true)
          setAuthOpen(true)
        }}
        onOpenTeam={(teamId) => handleOpenTeamById(teamId, 'members')}
        onProfilesChanged={data.refreshRuntimes}
        onCreated={async (message) => {
          setToast({ text: message, ok: true })
          await data.refresh()
        }}
      />
      <LarkAuthDialog
        open={authOpen}
        auth={data.auth}
        bots={data.bots}
        onClose={() => setAuthOpen(false)}
        onUpdated={async () => {
          await data.refreshAuth(true)
          await data.refresh()
        }}
      />
      <PluginUpdateDialog
        open={updateOpen}
        overview={data.pluginUpdates}
        activeTab={tab}
        activePanel={WORKBENCH_PANEL_ID}
        onClose={() => setUpdateOpen(false)}
        onCheck={(force) => data.refreshPluginUpdates({ check: true, ...(force ? { force: true } : {}) })}
        onUpdated={async (message, ok) => {
          setToast({ text: message, ok })
          await Promise.all([data.refresh(), data.refreshRuntimes(), data.refreshPluginUpdates({ check: true })])
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
      {toast && (
        <Toast
          key={toast.text}
          text={toast.text}
          {...(toast.ok ? { tone: 'success' as const } : {})}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  )
}

function WorkmateAutomationPage() {
  const data = useBridgeData({ scope: 'automation' })
  const [kind, setKind] = useState<AutomationKind>('schedules')
  const [scheduleDialog, setScheduleDialog] = useState<ScheduleEditorRequest | null>(null)
  const [editingReminder, setEditingReminder] = useState<ReminderItem | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null)

  useEffect(() => {
    currentMountedPanel = AUTOMATION_PANEL_ID
    return () => {
      if (currentMountedPanel === AUTOMATION_PANEL_ID) currentMountedPanel = undefined
    }
  }, [])

  usePendingSelfReloadNotice(data.refresh, setToast)

  const act = async (task: () => Promise<unknown>, success?: string) => {
    try {
      await task()
      if (success) setToast({ text: success, ok: true })
    } catch (err) {
      setToast({ text: `操作失败：${err instanceof Error ? err.message : String(err)}`, ok: false })
    } finally {
      await data.refresh()
    }
  }

  const handleOpenSession = (sessionId: string) => handleOpenSessionWithToast(sessionId, setToast)

  const handleCreateInChat = startDshScheduleChat
    ? () => {
        startDshScheduleChat?.()
      }
    : undefined

  return (
    <div className="fb-page">
      <div className="fb-container">
        <header className="fb-header">
          <h1 className="fb-title">
            <span>自动化</span>
          </h1>
          {kind === 'schedules' && data.scheduleAvailable && (
            <div className="fb-actions">
              {handleCreateInChat && (
                <Button
                  variant="outline"
                  icon={<IconNewChatOutlineRegular size={16} />}
                  onClick={handleCreateInChat}
                >
                  对话创建
                </Button>
              )}
              <Button
                variant="primary"
                icon={<IconPlusOutlineRegular size={16} />}
                onClick={() => setScheduleDialog({ mode: 'create' })}
              >
                新建任务
              </Button>
            </div>
          )}
        </header>

        {data.error && <div className="fb-card fb-empty">无法连接 WorkMate 服务：{data.error}</div>}

        <SchedulesView
          available={data.scheduleAvailable}
          schedules={data.schedules}
          reminders={data.reminders}
          groups={data.groups}
          bots={data.bots}
          kind={kind}
          onKindChange={setKind}
          actions={{
            createManual: () => setScheduleDialog({ mode: 'create' }),
            ...(handleCreateInChat ? { createInChat: handleCreateInChat } : {}),
            edit: (s, initialSection = 'rule') =>
              setScheduleDialog({ mode: 'edit', schedule: s, initialSection }),
            toggleActive: (s, active) =>
              void act(
                () =>
                  bridgeApi.updateScheduleRule(s.id, {
                    active,
                    ...(s.updatedAt !== undefined ? { expectedUpdatedAt: s.updatedAt } : {}),
                  }),
                active ? '任务已启用' : '任务已暂停',
              ),
            runNow: (s) => void act(() => bridgeApi.runSchedule(s.id), '已触发执行'),
            openSession: handleOpenSession,
            remove: (s) =>
              setConfirm({
                title: `删除定时任务「${s.title}」？`,
                description: '将删除该定时任务及其执行记录和飞书通知绑定，此操作不可撤销。',
                confirmLabel: '删除',
                run: () => act(() => bridgeApi.deleteScheduleTask(s.id), '任务已删除'),
              }),
            clearEnded: () =>
              setConfirm({
                title: '清理所有已结束的定时任务？',
                description: '将移除全部状态为「已结束」的任务及其执行记录。',
                confirmLabel: '清理',
                run: () =>
                  act(async () => {
                    const res = await bridgeApi.clearEndedSchedules()
                    setToast({
                      text: res.deleted > 0 ? `已清理 ${res.deleted} 条已结束任务` : '没有可清理的已结束任务',
                      ok: true,
                    })
                  }),
              }),
          }}
          reminderActions={{
            edit: setEditingReminder,
            approve: (r) => void act(() => bridgeApi.approveReminder(r.id), '已确认创建提醒事项'),
            cancel: (r) => void act(() => bridgeApi.cancelReminder(r.id), '提醒事项已取消并归档'),
            runNow: (r) => void act(() => bridgeApi.runReminder(r.id), '已触发执行'),
            remove: (r) => void act(() => bridgeApi.deleteReminder(r.id), '已删除记录'),
            openSession: handleOpenSession,
          }}
        />
      </div>

      <ScheduleEditorDialog
        request={scheduleDialog}
        groups={data.groups}
        bots={data.bots}
        onClose={() => setScheduleDialog(null)}
        onCreate={async (input) => {
          await bridgeApi.createSchedule(input)
          setToast({ text: '定时任务已创建', ok: true })
          await data.refresh()
        }}
        onSaveEdit={async (scheduleId, { rulePatch, binding }) => {
          if (rulePatch) {
            await bridgeApi.updateScheduleRule(scheduleId, rulePatch)
          }
          if (binding) {
            await bridgeApi.saveSchedule(scheduleId, binding)
          }
          setToast({ text: '已保存', ok: true })
          await data.refresh()
        }}
        onResetBinding={async (s) => {
          await bridgeApi.resetSchedule(s.id)
          setToast({ text: '已恢复默认通知设置', ok: true })
          await data.refresh()
        }}
        onOpenSession={handleOpenSession}
      />
      <ReminderEditDialog
        target={editingReminder}
        onClose={() => setEditingReminder(null)}
        onSave={async (id, patch) => {
          await bridgeApi.updateReminder(id, patch)
          setToast({ text: '提醒事项已更新', ok: true })
          await data.refresh()
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
      {toast && (
        <Toast
          key={toast.text}
          text={toast.text}
          {...(toast.ok ? { tone: 'success' as const } : {})}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  )
}

function WorkmateTasksPage() {
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    currentMountedPanel = TASKS_PANEL_ID
    return () => {
      if (currentMountedPanel === TASKS_PANEL_ID) currentMountedPanel = undefined
    }
  }, [])
  usePendingSelfReloadNotice(async () => setRevision((value) => value + 1), setToast)
  return (
    <div className="fb-page">
      <div className="fb-container">
        <TasksView
          revision={revision}
          onOpenSession={(id) => handleOpenSessionWithToast(id, setToast)}
          onToast={(text, ok = true) => setToast({ text, ok })}
        />
      </div>
      {toast && (
        <Toast key={toast.text} text={toast.text} tone={toast.ok ? 'success' : undefined} onDone={() => setToast(null)} />
      )}
    </div>
  )
}

function WorkmateMemoryPage() {
  const data = useBridgeData({ scope: 'memory' })
  const [memoryDialog, setMemoryDialog] = useState<MemoryDialogRequest | null>(null)
  const [memoryBotId, setMemoryBotId] = useState('')
  const [memoryRevision, setMemoryRevision] = useState(0)
  const [memoryFocusId, setMemoryFocusId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null)

  useEffect(() => {
    currentMountedPanel = MEMORY_PANEL_ID
    return () => {
      if (currentMountedPanel === MEMORY_PANEL_ID) currentMountedPanel = undefined
    }
  }, [])

  usePendingSelfReloadNotice(data.refresh, setToast)

  return (
    <div className="fb-page">
      <div className="fb-container">
        <header className="fb-header">
          <h1 className="fb-title">
            <span>记忆库</span>
          </h1>
          <div className="fb-actions">
            <Button
              variant="primary"
              icon={<IconPlusOutlineRegular size={16} />}
              disabled={data.bots.length === 0}
              onClick={() => {
                const defaultBotId =
                  resolveEffectiveBotId(memoryBotId, data.bots) || data.bots[0]?.id
                setMemoryDialog({
                  mode: 'create',
                  ...(defaultBotId ? { defaultBotId } : {}),
                })
              }}
            >
              新增记忆
            </Button>
          </div>
        </header>

        {data.error && <div className="fb-card fb-empty">无法连接 WorkMate 服务：{data.error}</div>}

        <MemoryView
          bots={data.bots}
          groups={data.groups}
          dreamSessions={data.dreamSessions}
          runtimes={data.runtimes}
          models={data.models}
          selectedBotId={memoryBotId}
          onSelectedBotIdChange={setMemoryBotId}
          revision={memoryRevision}
          focusEntryId={memoryFocusId}
          onFocusHandled={() => setMemoryFocusId(null)}
          onOpenDialog={setMemoryDialog}
          onConfirm={setConfirm}
          onToast={(text, ok = true) => setToast({ text, ok })}
          onDataChanged={data.refresh}
          onOpenSession={(sid) => handleOpenSessionWithToast(sid, setToast)}
          onDeleteDreamSession={(s) =>
            setConfirm({
              title: '移除此条 Dreaming 记录？',
              description: '仅清理整理记录索引，不会删除已沉淀的长期记忆。',
              confirmLabel: '移除记录',
              run: async () => {
                try {
                  await bridgeApi.deleteDreamSession(s.sessionId)
                  setToast({ text: '已移除记录', ok: true })
                  await data.refresh()
                } catch (err) {
                  setToast({
                    text: `操作失败：${err instanceof Error ? err.message : String(err)}`,
                    ok: false,
                  })
                }
              },
            })
          }
        />
      </div>

      <MemoryEditDialog
        request={memoryDialog}
        bots={data.bots}
        groups={data.groups}
        onClose={() => setMemoryDialog(null)}
        onSaved={async (message, focusId, savedBotId) => {
          setToast({ text: message, ok: true })
          if (savedBotId && memoryBotId && memoryBotId !== savedBotId) {
            setMemoryBotId(savedBotId)
          }
          setMemoryRevision((v) => v + 1)
          if (focusId) setMemoryFocusId(focusId)
          await data.refresh()
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
      {toast && (
        <Toast
          key={toast.text}
          text={toast.text}
          {...(toast.ok ? { tone: 'success' as const } : {})}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  )
}

function stripSessionDeepLinkInBrowser(): void {
  const cleaned = stripSessionDeepLinkUrl(window.location.href)
  if (cleaned !== undefined) {
    try {
      window.history.replaceState(null, '', cleaned)
    } catch {
      // Ignore History API restrictions on non-HTTP origins (e.g. Electron file://).
    }
  }
}

interface LarkViewerBootConfig {
  readonly sessionId?: string
  readonly readOnly?: boolean
}

export function isReadOnlyViewerPage(): boolean {
  const g = globalThis as {
    __DSH_LARK_VIEWER__?: LarkViewerBootConfig
    __DSH_REMOTE_ACCESS__?: { readonly owner?: boolean }
  }
  return Boolean(g.__DSH_LARK_VIEWER__?.readOnly || g.__DSH_REMOTE_ACCESS__?.owner === false)
}

export function isDesktopAppRenderer(): boolean {
  if (isReadOnlyViewerPage()) return false
  const loc = typeof window !== 'undefined' ? window.location : undefined
  if (loc?.protocol === 'dsh-app:') return true
  const g = globalThis as { dshDesktop?: unknown; __DSH_TRANSPORT__?: unknown }
  return Boolean(g.dshDesktop || g.__DSH_TRANSPORT__)
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface ClientContext {
  slots: {
    inject: (slot: string, fn: () => unknown) => void
    register: (def: Record<string, unknown>, component: ComponentType<any>) => unknown
    entriesOfSlot?: (key: string) => readonly { readonly options?: Record<string, unknown> }[]
    subscribe?: (key: string, fn: () => void) => () => void
  }
  get?: (name: string) => unknown
  connection?: { rpc?: BridgeConnectionRpcLike }
  uiWorkspace?: { openSession?: (id: string) => void }
  layout?: LayoutNavigationLike
  inject?: (deps: readonly string[], callback: (scope: any) => void) => unknown
  effect?: (fn: () => () => void, label?: string) => void
}

function readOptionalService<T>(
  ctx: ClientContext,
  name: 'connection' | 'layout' | 'uiWorkspace',
): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(name) as T | undefined
  }
  return ctx[name] as T | undefined
}

function applyReadOnlyViewerMode(ctx: ClientContext): void {
  let layoutRef: LayoutNavigationLike | undefined = readOptionalService<LayoutNavigationLike>(ctx, 'layout')
  const g = globalThis as { __DSH_LARK_VIEWER__?: LarkViewerBootConfig }
  const targetSessionId =
    g.__DSH_LARK_VIEWER__?.sessionId?.trim() || parseSessionDeepLinkFromLocation(window.location)

  ctx.inject?.(['layout'], (scope: { layout: LayoutNavigationLike; effect?: ClientContext['effect'] }) => {
    layoutRef = scope.layout
    scope.effect?.(() => () => {
      if (layoutRef === scope.layout) {
        const current = readOptionalService<LayoutNavigationLike>(ctx, 'layout')
        layoutRef = current === scope.layout ? undefined : current
      }
    }, 'workmate-ui.viewer-layout-ref')
  })

  ctx.inject?.(
    ['connection', 'remote', 'remote.workspace', 'workspaces'],
    (scope: WorkspaceStreamGuardScope) => {
      installWorkspaceStreamGuard(scope)
    },
  )

  if (!targetSessionId) return

  ctx.inject?.(
    ['uiWorkspace', 'workspaces', 'sessions'],
    (scope: WorkspaceNavigationScope & { effect?: ClientContext['effect'] }) => {
      let disposed = false
      void activateDshSession({
        sessionId: targetSessionId,
        scope,
        getLayout: () => layoutRef ?? readOptionalService<LayoutNavigationLike>(ctx, 'layout'),
        isDisposed: () => disposed,
        allowUnarchive: false,
      })
      scope.effect?.(() => () => {
        disposed = true
      }, 'workmate-ui.viewer-session-opener')
    },
  )
}

export const inject = ['slots'] as const

export function apply(ctx: ClientContext): void {
  // Always apply WorkMate brand slots (logo, wordmark, hero, title/favicon sync),
  // including in read-only session viewer mode.
  applyWorkmateBrandClient(ctx)

  const readOnly = isReadOnlyViewerPage()
  installAppsAnswers(ctx, readOnly)
  if (readOnly) {
    applyReadOnlyViewerMode(ctx)
    return
  }

  ensureLarkUiStyles()

  let layoutRef: LayoutNavigationLike | undefined = readOptionalService<LayoutNavigationLike>(ctx, 'layout')
  let activateReadySession: ((sessionId: string) => Promise<SessionActivationResult>) | undefined
  let activatorWaiters: Array<(fn: ((sessionId: string) => Promise<SessionActivationResult>) | undefined) => void> = []
  let pendingDeepLinkSessionId = parseSessionDeepLinkFromLocation(window.location)
  let initialLandingApplied = false
  let reloadOverrideApplied = false

  const resolveActivatorWaiters = (fn: ((sessionId: string) => Promise<SessionActivationResult>) | undefined) => {
    const list = activatorWaiters
    activatorWaiters = []
    for (const wake of list) wake(fn)
  }

  const openSessionAndAwaitDetailed = async (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionActivationResult> => {
    const sid = sessionId.trim()
    if (!sid) return { ok: false, reason: 'empty', message: '无效的会话 ID' }
    if (activateReadySession) {
      return await activateReadySession(sid)
    }
    if (signal?.aborted) return { ok: false, reason: 'disposed', message: '页面已卸载' }
    const activator = await new Promise<
      ((id: string) => Promise<SessionActivationResult>) | undefined
    >((resolve) => {
      const wake = (fn: ((id: string) => Promise<SessionActivationResult>) | undefined) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(fn)
      }
      const onAbort = () => {
        activatorWaiters = activatorWaiters.filter((w) => w !== wake)
        wake(undefined)
      }
      const timer = setTimeout(() => {
        activatorWaiters = activatorWaiters.filter((w) => w !== wake)
        wake(undefined)
      }, 3000)
      signal?.addEventListener('abort', onAbort, { once: true })
      activatorWaiters.push(wake)
    })
    return activator
      ? await activator(sid)
      : { ok: false, reason: 'disposed', message: '会话视图尚未就绪，请稍后重试' }
  }

  const openSessionAndAwait = async (sessionId: string, signal?: AbortSignal): Promise<boolean> => {
    const res = await openSessionAndAwaitDetailed(sessionId, signal)
    return res.ok
  }

  let desktopListenerRpc: BridgeConnectionRpcLike | undefined
  let desktopListenerAbort: AbortController | undefined
  const stopDesktopListener = (expectedRpc?: BridgeConnectionRpcLike) => {
    if (expectedRpc !== undefined && desktopListenerRpc !== expectedRpc) return
    desktopListenerAbort?.abort()
    desktopListenerAbort = undefined
    desktopListenerRpc = undefined
  }
  const ensureDesktopListener = (rpc: BridgeConnectionRpcLike) => {
    if (!isDesktopAppRenderer() || desktopListenerRpc === rpc) return
    stopDesktopListener()
    const abort = new AbortController()
    desktopListenerRpc = rpc
    desktopListenerAbort = abort
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          const res = await bridgeApi.waitDesktopOpenCommand(20_000, abort.signal)
          if (abort.signal.aborted) break
          const cmd = res.command
          if (cmd?.sessionId && cmd.requestId) {
            const opened = await openSessionAndAwait(cmd.sessionId, abort.signal).catch(() => false)
            await bridgeApi.ackDesktopOpenCommand(cmd.requestId, opened).catch(() => {})
            if (opened) {
              try {
                window.focus?.()
              } catch {
                // Non-fatal.
              }
            }
          }
        } catch {
          if (abort.signal.aborted) break
          await abortableDelay(1500, abort.signal)
        }
      }
    })()
  }

  const rootRpc = readOptionalService<{ rpc?: BridgeConnectionRpcLike }>(ctx, 'connection')?.rpc
  if (rootRpc) {
    configureBridgeTransport(rootRpc)
    ensureDesktopListener(rootRpc)
    ctx.effect?.(() => () => {
      stopDesktopListener(rootRpc)
      configureBridgeTransport(undefined, rootRpc)
    }, 'workmate-ui.connection-rpc')
  }
  ctx.inject?.(['connection'], (scope: { connection?: { rpc?: BridgeConnectionRpcLike }; effect?: ClientContext['effect'] }) => {
    if (!scope.connection?.rpc) return
    const rpc = scope.connection.rpc
    configureBridgeTransport(rpc)
    ensureDesktopListener(rpc)
    scope.effect?.(() => () => {
      stopDesktopListener(rpc)
      configureBridgeTransport(undefined, rpc)
    }, 'workmate-ui.connection-rpc-scope')
  })

  installDshHostCompat(ctx as unknown as Parameters<typeof installDshHostCompat>[0])

  ctx.inject?.(
    ['remote'],
    (scope: {
      remote?: { $on?: (event: string, listener: () => void) => () => void }
      effect?: ClientContext['effect']
    }) => {
      if (typeof scope.remote?.$on !== 'function') return
      const unsub = scope.remote.$on('schedule/changed', () => {
        void fetchBridgeSchedulesAndReminders(true).catch(() => {})
      })
      scope.effect?.(() => unsub, 'workmate-ui.schedule-changed-sync')
    },
  )

  const trySelectPanel = (panelId: WorkmatePanelId): boolean => {
    const layout = layoutRef ?? readOptionalService<LayoutNavigationLike>(ctx, 'layout')
    if (!layout?.selectPanel) return false
    if (layout.hasMainPanel && !layout.hasMainPanel(panelId)) return false
    layout.selectPanel(panelId)
    return true
  }

  ctx.inject?.(['layout'], (scope: { layout: LayoutNavigationLike; effect?: ClientContext['effect'] }) => {
    layoutRef = scope.layout
    if (!initialLandingApplied && !pendingDeepLinkSessionId) {
      initialLandingApplied = true
      queueMicrotask(() => {
        if (!pendingDeepLinkSessionId && !reloadOverrideApplied) {
          trySelectPanel(WORKBENCH_PANEL_ID)
        }
      })
    }
    scope.effect?.(() => () => {
      if (layoutRef === scope.layout) {
        const current = readOptionalService<LayoutNavigationLike>(ctx, 'layout')
        layoutRef = current === scope.layout ? undefined : current
      }
    }, 'workmate-ui.layout-ref')
  })

  const navigate = (sessionId: string): Promise<SessionActivationResult> =>
    openSessionAndAwaitDetailed(sessionId)
  openDshSession = navigate

  ctx.inject?.(
    ['uiWorkspace'],
    (scope: {
      uiWorkspace?: {
        startSession?: (
          workspaceId?: string,
          opts?: { prompt?: string; whenDraftExists?: 'append' | 'replace' },
        ) => void
      }
      effect?: ClientContext['effect']
    }) => {
      const uiWorkspace = scope.uiWorkspace
      if (typeof uiWorkspace?.startSession !== 'function') return
      const launchChat = () => {
        uiWorkspace.startSession?.(undefined, {
          prompt: '请根据需求帮我创建一个自动化定时任务。',
          whenDraftExists: 'append',
        })
      }
      startDshScheduleChat = launchChat
      scope.effect?.(() => () => {
        if (startDshScheduleChat === launchChat) {
          startDshScheduleChat = undefined
        }
      }, 'workmate-ui.schedule-chat-starter')
    },
  )

  ctx.inject?.(
    ['uiWorkspace', 'workspaces', 'sessions'],
    (scope: WorkspaceNavigationScope & { effect?: ClientContext['effect'] }) => {
      let disposed = false
      const openAndRevealSession = (sessionId: string) =>
        activateDshSessionDetailed({
          sessionId,
          scope,
          getLayout: () => layoutRef ?? readOptionalService<LayoutNavigationLike>(ctx, 'layout'),
          isDisposed: () => disposed,
        })

      activateReadySession = openAndRevealSession
      resolveActivatorWaiters(openAndRevealSession)

      if (pendingDeepLinkSessionId) {
        const targetSid = pendingDeepLinkSessionId
        pendingDeepLinkSessionId = undefined
        stripSessionDeepLinkInBrowser()
        void openAndRevealSession(targetSid)
      }

      scope.effect?.(() => () => {
        disposed = true
        if (activateReadySession === openAndRevealSession) {
          activateReadySession = undefined
        }
      }, 'workmate-ui.workspace-session-opener')
    },
  )

  const consumeUrlDeepLink = () => {
    const sid = parseSessionDeepLinkFromLocation(window.location)
    if (!sid) return
    if (activateReadySession) {
      pendingDeepLinkSessionId = undefined
      stripSessionDeepLinkInBrowser()
      void activateReadySession(sid)
    } else {
      pendingDeepLinkSessionId = sid
    }
  }
  window.addEventListener('hashchange', consumeUrlDeepLink)
  window.addEventListener('popstate', consumeUrlDeepLink)
  ctx.effect?.(() => () => {
    stopDesktopListener()
    resolveActivatorWaiters(undefined)
    window.removeEventListener('hashchange', consumeUrlDeepLink)
    window.removeEventListener('popstate', consumeUrlDeepLink)
    if (openDshSession === navigate) openDshSession = undefined
  }, 'workmate-ui.session-deep-link')

  // Top-level WorkMate sidebar menus & main panels:
  //   1. 控制台 (order -30, default landing: 数字伙伴 / 协作空间 / 会话)
  //   2. 观测枢 (order -20, 概览 / 洞察 / 监控)
  //   3. 自动化 (id: 'schedules', order 10, priority -1 shadowing DSH built-in schedule panel)
  //   4. 记忆库 (order 20, placed below 自动化)
  //   5. 任务 (order 25)
  //   6. 插件 (repositioned to order 30)
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: WORKBENCH_PANEL_ID }, WorkmateWorkbenchPage),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: WORKBENCH_PANEL_ID, order: -30, label: '控制台' },
      WorkbenchSidebarIcon,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: COCKPIT_PANEL_ID }, WorkmateCockpitPage),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: COCKPIT_PANEL_ID, order: -20, label: '观测枢' },
      CockpitSidebarIcon,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: AUTOMATION_PANEL_ID, priority: -1 }, WorkmateAutomationPage),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: AUTOMATION_PANEL_ID, order: 10, priority: -1, label: '自动化' },
      AutomationSidebarIcon,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: MEMORY_PANEL_ID }, WorkmateMemoryPage),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: MEMORY_PANEL_ID, order: 20, label: '记忆库' },
      MemorySidebarIcon,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: TASKS_PANEL_ID }, WorkmateTasksPage),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: TASKS_PANEL_ID, order: 25, label: '任务' },
      IconChecklistOutlineRegular,
    ),
  )
  ctx.slots.inject('sidebar.panellist.trailing', () =>
    ctx.slots.register({ name: 'sidebar.panellist.trailing', id: TASKS_PANEL_ID }, TaskBadge),
  )

  // Preserve current panel & active workbench tab when this client bundle is replaced in-place by HMR.
  ctx.effect?.(() => () => {
    try {
      const existingRaw = window.sessionStorage.getItem(PENDING_SELF_RELOAD_STORAGE_KEY)
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as Record<string, unknown>
        const resolvedPanel = currentMountedPanel ?? (typeof parsed.panel === 'string' ? parsed.panel : undefined)
        const resolvedTab =
          resolvedPanel === WORKBENCH_PANEL_ID
            ? currentActiveTab
            : typeof parsed.tab === 'string'
              ? parsed.tab
              : undefined
        window.sessionStorage.setItem(
          PENDING_SELF_RELOAD_STORAGE_KEY,
          JSON.stringify({
            ...parsed,
            ...(resolvedPanel ? { panel: resolvedPanel } : {}),
            ...(resolvedTab ? { tab: resolvedTab } : {}),
            wasMounted: Boolean(currentMountedPanel),
          }),
        )
      } else if (currentMountedPanel) {
        markPendingSelfReload(
          '',
          currentMountedPanel === WORKBENCH_PANEL_ID ? currentActiveTab : undefined,
          currentMountedPanel,
        )
      }
    } catch {
      // Ignore storage error.
    }
  }, 'workmate-ui.preserve-panel-on-hmr')

  const reloadMarker = consumePendingSelfReloadMarker()
  if (reloadMarker) {
    initialLandingApplied = true
    reloadOverrideApplied = true
    if (reloadMarker.operationId) {
      pendingPostSelfReloadOpId = reloadMarker.operationId
    }
    const restoredTab = normalizeRestoredTab(reloadMarker.tab)
    if (restoredTab) {
      pendingPostSelfReloadTab = restoredTab
    }
    const targetPanel = normalizeRestoredPanel(reloadMarker.panel, reloadMarker.tab)
    if (reloadMarker.wasMounted !== false) {
      let restored = false
      const attempt = (): boolean => {
        if (restored) return true
        if (trySelectPanel(targetPanel)) {
          restored = true
          return true
        }
        return false
      }
      if (!attempt()) {
        queueMicrotask(() => {
          if (!attempt()) {
            const rafId = window.requestAnimationFrame(() => {
              if (!attempt()) {
                window.setTimeout(() => {
                  attempt()
                }, 80)
              }
            })
            ctx.effect?.(() => () => window.cancelAnimationFrame(rafId), 'workmate-ui.post-self-reload-raf')
          }
        })
      }
    }
  }
}
