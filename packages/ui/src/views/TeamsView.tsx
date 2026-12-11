import {
  Button,
  IconPlusOutlineRegular,
  IconUsersOutlineRegular,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { Avatar, OverflowMenu } from '../components/fields.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  GroupView,
} from '../types.js'
import { extractShortRoleName } from './groups-grouping-model.js'

export interface TeamActions {
  create: () => void
  createFromTemplate: () => void
  edit: (team: CollabTeamConfig, section?: 'basic' | 'members' | 'groups') => void
  duplicate: (team: CollabTeamConfig) => void
  remove: (team: CollabTeamConfig) => void
  viewCollabTasks?: (team: CollabTeamConfig) => void
}

export function TeamsView({
  teams,
  bindings,
  bots,
  groups,
  actions,
}: {
  teams: readonly CollabTeamConfig[]
  bindings: readonly CollabTeamGroupBinding[]
  bots: readonly BotRecord[]
  groups: readonly GroupView[]
  actions: TeamActions
}) {
  if (teams.length === 0) {
    return (
      <div className="fb-card fb-empty">
        <div className="fb-empty-stack">
          <div>
            还没有协作小队。创建小队后可直接复用已有数字伙伴、按小队独立定义角色，并在多个飞书群一键绑定与覆盖目录规范。
          </div>
          <div className="fb-empty-actions">
            <Button
              variant="primary"
              size="sm"
              icon={<IconPlusOutlineRegular size={14} />}
              disabled={bots.length < 2}
              onClick={actions.create}
            >
              新建协作小队
            </Button>
            <Button variant="outline" size="sm" onClick={actions.createFromTemplate}>
              从模板批量建队
            </Button>
          </div>
          {bots.length < 2 && (
            <div className="fb-row-desc">
              复用已有伙伴新建小队需至少 2 个数字伙伴；也可以直接「从模板批量建队」自动创建应用。
            </div>
          )}
        </div>
      </div>
    )
  }

  const botsById = new Map(bots.map((b) => [b.id, b]))
  const chatNameById = new Map<string, string>()
  for (const g of groups) {
    const clean = g.chatName.trim()
    if (g.chatId && clean && clean !== g.chatId && !chatNameById.has(g.chatId)) {
      chatNameById.set(g.chatId, clean)
    }
  }

  return (
    <div className="fb-card fb-list">
      {teams.map((team) => {
        const teamBindings = bindings.filter((b) => b.teamId === team.id)
        const activeBindings = teamBindings.filter((b) => b.enabled)
        const insufficient = team.members.length < 2
        const roleSummary = team.members
          .map((m) => {
            const b = botsById.get(m.botId)
            const shortRole = extractShortRoleName(m.roleName)
            const botLabel = b?.name || m.botId
            return shortRole ? `${botLabel}(${shortRole})` : botLabel
          })
          .join(' · ')
        const boundNames = teamBindings
          .map((b) => chatNameById.get(b.chatId) || b.chatId)
          .join('、')
        const metaText = [
          roleSummary || '暂无成员',
          boundNames ? `应用群：${boundNames}` : team.description.trim() || null,
        ]
          .filter(Boolean)
          .join(' · ')

        return (
          <div key={team.id} className="fb-item">
            <span className="fb-team-avatar" aria-hidden="true">
              <IconUsersOutlineRegular size={16} />
            </span>
            <div className="fb-item-main">
              <div className="fb-item-title">
                <span title={team.name}>{team.name}</span>
                {insufficient ? (
                  <Tag tone="warning">成员不足（需 ≥ 2 人）</Tag>
                ) : activeBindings.length > 0 ? (
                  <Tag tone="success">已绑定 {activeBindings.length} 个群</Tag>
                ) : teamBindings.length > 0 ? (
                  <Tag tone="neutral">已暂停 {teamBindings.length} 个群</Tag>
                ) : (
                  <Tag tone="neutral">未绑定群</Tag>
                )}
                <Tag tone="neutral">{team.members.length} 位成员</Tag>
                <Tag tone="neutral">默认上限 {team.maxHops} 轮</Tag>
              </div>
              <div className="fb-item-meta" title={metaText}>
                {metaText}
              </div>
            </div>
            <div className="fb-item-side">
              {team.members.length > 0 && (
                <div className="fb-avatar-stack">
                  {team.members.slice(0, 4).map((m) => {
                    const b = botsById.get(m.botId)
                    return (
                      <Avatar
                        key={m.memberId}
                        src={b?.avatarUrl || b?.status?.avatarUrl}
                        name={b?.name || m.botId}
                        kind="bot"
                        size="chip"
                      />
                    )
                  })}
                  {team.members.length > 4 && (
                    <span className="fb-avatar-stack-more">+{team.members.length - 4}</span>
                  )}
                </div>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => actions.edit(team, 'groups')}
              >
                <span>群级设定</span>
                {teamBindings.length > 0 && (
                  <span className="fb-tab-count">{teamBindings.length}</span>
                )}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => actions.edit(team, 'members')}
              >
                配置小队
              </Button>
              <OverflowMenu
                label={`${team.name} 更多操作`}
                items={[
                  ...(actions.viewCollabTasks
                    ? [
                        {
                          id: 'collab-tasks',
                          label: '查看协作任务',
                          onSelect: () => actions.viewCollabTasks!(team),
                        },
                      ]
                    : []),
                  {
                    id: 'basic',
                    label: '编辑基本规范',
                    onSelect: () => actions.edit(team, 'basic'),
                  },
                  {
                    id: 'duplicate',
                    label: '复制小队',
                    onSelect: () => actions.duplicate(team),
                  },
                  { type: 'separator', id: 'sep' },
                  {
                    id: 'delete',
                    label: '解散小队',
                    danger: true,
                    onSelect: () => actions.remove(team),
                  },
                ]}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}
