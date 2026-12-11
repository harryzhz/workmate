import { Button, StateDot, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { getTeamsForBot } from '../components/collab-team-helpers.js'
import { Avatar, CountSegmentedSwitch, OverflowMenu } from '../components/fields.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from '../components/options.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  GroupView,
  ModelGroup,
  RuntimeOption,
} from '../types.js'
import { extractShortRoleName } from './groups-grouping-model.js'
import { TeamsView, type TeamActions } from './TeamsView.js'

export type BotsSubView = 'bots' | 'teams'

export interface BotActions {
  edit: (bot: BotRecord) => void
  toggle: (bot: BotRecord) => void
  reconnect: (bot: BotRecord) => void
  syncProfile: (bot: BotRecord) => void
  syncEvents: (bot: BotRecord) => void
  syncChats: (bot: BotRecord) => void
  remove: (bot: BotRecord) => void
}

export function BotsView({
  bots,
  groups = [],
  collabTeams = [],
  collabTeamBindings = [],
  subView = 'bots',
  onSubViewChange,
  runtimes,
  models,
  actions,
  teamActions,
}: {
  bots: readonly BotRecord[]
  groups?: readonly GroupView[]
  collabTeams?: readonly CollabTeamConfig[]
  collabTeamBindings?: readonly CollabTeamGroupBinding[]
  subView?: BotsSubView
  onSubViewChange?: (next: BotsSubView) => void
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  actions: BotActions
  teamActions?: TeamActions
}) {
  return (
    <>
      {onSubViewChange && (
        <div className="fb-view-bar">
          <CountSegmentedSwitch<BotsSubView>
            label="数字伙伴与协作小队"
            value={subView}
            options={[
              { value: 'bots', label: '数字伙伴', count: bots.length },
              { value: 'teams', label: '协作小队', count: collabTeams.length },
            ]}
            onChange={onSubViewChange}
          />
        </div>
      )}

      {subView === 'teams' && teamActions ? (
        <TeamsView
          teams={collabTeams}
          bindings={collabTeamBindings}
          bots={bots}
          groups={groups}
          actions={teamActions}
        />
      ) : bots.length === 0 ? (
        <div className="fb-card fb-empty">
          还没有数字伙伴，点击右上角「新增数字伙伴」自动创建或接入渠道应用
        </div>
      ) : (
        <div className="fb-card fb-list">
          {bots.map((bot) => {
            const connected = Boolean(bot.status?.connected)
            const runtime = resolveRuntimeDisplayName(bot.agentPreset, runtimes, bot.runtimeProfileId)
            const modelLabel = resolveModelDisplayName(
              bot.agentPreset,
              bot.model,
              runtimes,
              models,
              bot.runtimeProfileId,
            )
            const avatarUrl = bot.avatarUrl || bot.status?.avatarUrl
            const dreamEnabled = Boolean(bot.experimental?.dreaming?.enabled)
            const proactiveEnabled = Boolean(
              bot.experimental?.proactive?.remindersEnabled ||
                bot.experimental?.proactive?.autoCodeEnabled,
            )
            const routerEnabled = Boolean(bot.router?.enabled)
            const cardCallbackMissing = bot.enabled && bot.status?.cardCallback?.status === 'missing'
            const memberships = getTeamsForBot(bot.id, collabTeams)

            return (
              <div key={bot.id} className="fb-item">
                <Avatar src={avatarUrl} name={bot.name} kind="bot" />
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span>{bot.name}</span>
                    <StateDot state={connected ? 'done' : bot.enabled ? 'error' : 'idle'} />
                    {memberships.map(({ team, member }) => {
                      const shortRole = extractShortRoleName(member.roleName)
                      const pillLabel = shortRole ? `${team.name} · ${shortRole}` : team.name
                      return (
                        <button
                          key={team.id}
                          type="button"
                          className="fb-tag-btn"
                          title={`在「${team.name}」中担任：${member.roleName || '小队成员'}`}
                          onClick={() => teamActions?.edit(team, 'members')}
                        >
                          {pillLabel}
                        </button>
                      )
                    })}
                    {cardCallbackMissing && <Tag tone="warning">未配卡片回调</Tag>}
                    {routerEnabled && <Tag tone="neutral">智能分流</Tag>}
                    {dreamEnabled && <Tag tone="info">Dreaming</Tag>}
                    {proactiveEnabled && <Tag tone="neutral">主动工作</Tag>}
                  </div>
                  <div className="fb-item-meta" title={bot.status?.lastError || bot.description}>
                    {bot.status?.lastError && bot.enabled && !connected
                      ? bot.status.lastError
                      : [
                          `${runtime}${modelLabel ? ` · ${modelLabel}` : ''}`,
                          `工作区 ${bot.effectiveWorkspaceName}`,
                          `${bot.configuredGroupCount} 个群`,
                          bot.description || null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                  </div>
                </div>
                <div className="fb-item-side">
                  <Switch
                    label={`启用 ${bot.name}`}
                    checked={bot.enabled}
                    onChange={() => actions.toggle(bot)}
                  />
                  <Button size="sm" variant="outline" onClick={() => actions.edit(bot)}>
                    配置
                  </Button>
                  <OverflowMenu
                    label={`${bot.name} 更多操作`}
                    items={[
                      { id: 'sync-profile', label: '同步飞书信息', onSelect: () => actions.syncProfile(bot) },
                      { id: 'sync-events', label: '补齐事件与卡片回调', onSelect: () => actions.syncEvents(bot) },
                      { id: 'sync', label: '同步群聊', onSelect: () => actions.syncChats(bot) },
                      { id: 'reconnect', label: '重新连接', onSelect: () => actions.reconnect(bot) },
                      { type: 'separator', id: 'sep' },
                      { id: 'delete', label: '删除', danger: true, onSelect: () => actions.remove(bot) },
                    ]}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
