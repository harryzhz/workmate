import { useMemo, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  BotRecord,
  CollabPeerEntry,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamMember,
  CollabTeamTemplate,
  GroupCollabCandidate,
  GroupCollabConfig,
  GroupView,
} from '../types.js'
import { extractShortRoleName } from '../views/groups-grouping-model.js'
import { applyCollabTeamTemplateToDraft } from './collab-team-model.js'
import { Avatar, GroupTitle, NumberField, SelectMenu, SettingRow } from './fields.js'

export const DEFAULT_GROUP_COLLAB: GroupCollabConfig = {
  enabled: false,
  maxHops: 4,
  multiMentionWaitSec: 8,
  peers: [],
}

export function normalizeGroupCollabConfig(
  raw: GroupCollabConfig | undefined,
): GroupCollabConfig {
  if (!raw) return { ...DEFAULT_GROUP_COLLAB, peers: [] }
  return {
    enabled: Boolean(raw.enabled),
    ...(raw.coordinatorOpenId?.trim() ? { coordinatorOpenId: raw.coordinatorOpenId.trim() } : {}),
    maxHops: Math.min(10, Math.max(1, Math.floor(raw.maxHops || 4))),
    multiMentionWaitSec: Math.min(20, Math.max(3, Math.floor(raw.multiMentionWaitSec || 8))),
    peers: Array.isArray(raw.peers) ? raw.peers.map((p) => ({ ...p })) : [],
  }
}

export function matchesCollabPeerCandidate(
  peer: Pick<CollabPeerEntry, 'openId' | 'larkAppId' | 'localBotId'>,
  candidate: Pick<GroupCollabCandidate, 'openId' | 'larkAppId' | 'localBotId'>,
): boolean {
  if (peer.openId === candidate.openId) return true
  if (peer.localBotId && candidate.localBotId && peer.localBotId === candidate.localBotId) {
    return true
  }
  if (peer.larkAppId && candidate.larkAppId && peer.larkAppId === candidate.larkAppId) {
    return true
  }
  return false
}

export function reconcileGroupCollabWithCandidates(
  config: GroupCollabConfig,
  candidates: readonly GroupCollabCandidate[],
): GroupCollabConfig {
  if (candidates.length === 0 || config.peers.length === 0) return config
  let coordinatorOpenId = config.coordinatorOpenId
  const seenOpenIds = new Set<string>()
  const nextPeers: CollabPeerEntry[] = []

  for (const peer of config.peers) {
    const matched = candidates.find((c) => matchesCollabPeerCandidate(peer, c))
    const nextOpenId = matched?.openId ?? peer.openId
    if (coordinatorOpenId && peer.openId === coordinatorOpenId && nextOpenId !== peer.openId) {
      coordinatorOpenId = nextOpenId
    }
    if (seenOpenIds.has(nextOpenId)) continue
    seenOpenIds.add(nextOpenId)
    nextPeers.push({
      ...peer,
      openId: nextOpenId,
      name: matched?.name || peer.name,
      ...(matched?.larkAppId || peer.larkAppId
        ? { larkAppId: matched?.larkAppId || peer.larkAppId }
        : {}),
      ...(matched?.localBotId || peer.localBotId
        ? { localBotId: matched?.localBotId || peer.localBotId }
        : {}),
    })
  }

  return {
    ...config,
    ...(coordinatorOpenId ? { coordinatorOpenId } : { coordinatorOpenId: undefined }),
    peers: nextPeers,
  }
}

export function toggleCollabPeerCandidate(
  config: GroupCollabConfig,
  candidate: GroupCollabCandidate,
  checked: boolean,
): GroupCollabConfig {
  const matchedPeers = config.peers.filter((p) => matchesCollabPeerCandidate(p, candidate))
  let nextPeers: CollabPeerEntry[]
  let nextCoordinatorOpenId = config.coordinatorOpenId

  if (checked) {
    if (matchedPeers.length > 0) {
      const primary = matchedPeers[0]!
      if (nextCoordinatorOpenId && matchedPeers.some((p) => p.openId === nextCoordinatorOpenId)) {
        nextCoordinatorOpenId = candidate.openId
      }
      let replaced = false
      nextPeers = []
      for (const peer of config.peers) {
        if (!matchesCollabPeerCandidate(peer, candidate)) {
          nextPeers.push(peer)
          continue
        }
        if (replaced) continue
        replaced = true
        nextPeers.push({
          ...primary,
          openId: candidate.openId,
          name: candidate.name || primary.name,
          ...(candidate.larkAppId || primary.larkAppId
            ? { larkAppId: candidate.larkAppId || primary.larkAppId }
            : {}),
          ...(candidate.localBotId || primary.localBotId
            ? { localBotId: candidate.localBotId || primary.localBotId }
            : {}),
        })
      }
    } else {
      nextPeers = [
        ...config.peers,
        {
          openId: candidate.openId,
          name: candidate.name,
          ...(candidate.larkAppId ? { larkAppId: candidate.larkAppId } : {}),
          ...(candidate.localBotId ? { localBotId: candidate.localBotId } : {}),
          roleSummary: candidate.defaultRoleSummary?.trim() ?? '',
          allowHandoff: true,
          allowAsk: true,
        },
      ]
    }
  } else {
    nextPeers = config.peers.filter((p) => !matchesCollabPeerCandidate(p, candidate))
    if (
      nextCoordinatorOpenId &&
      (nextCoordinatorOpenId === candidate.openId ||
        matchedPeers.some((p) => p.openId === nextCoordinatorOpenId))
    ) {
      nextCoordinatorOpenId = undefined
    }
  }

  return {
    ...config,
    ...(nextCoordinatorOpenId
      ? { coordinatorOpenId: nextCoordinatorOpenId }
      : { coordinatorOpenId: undefined }),
    peers: nextPeers,
  }
}

export function GroupCollabSection({
  bot,
  value,
  candidates,
  templates = [],
  loadingCandidates,
  syncLocalPeers,
  onSyncLocalPeersChange,
  onRefreshCandidates,
  onOpenCreateTeam,
  managedTeam,
  managedBinding,
  managedMember,
  bots = [],
  chatGroups = [],
  onOpenTeamGroup,
  onAdoptGroupAsTeam,
  adoptingTeam = false,
  onChange,
}: {
  bot: BotRecord | undefined
  value: GroupCollabConfig | undefined
  candidates: readonly GroupCollabCandidate[]
  templates?: readonly CollabTeamTemplate[]
  loadingCandidates: boolean
  syncLocalPeers: boolean
  onSyncLocalPeersChange: (next: boolean) => void
  onRefreshCandidates: () => void
  onOpenCreateTeam?: () => void
  managedTeam?: CollabTeamConfig
  managedBinding?: CollabTeamGroupBinding
  managedMember?: CollabTeamMember
  bots?: readonly BotRecord[]
  chatGroups?: readonly GroupView[]
  onOpenTeamGroup?: () => void
  onAdoptGroupAsTeam?: () => void
  adoptingTeam?: boolean
  onChange: (next: GroupCollabConfig) => void
}) {
  const collab = useMemo(() => normalizeGroupCollabConfig(value), [value])
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [templateNotice, setTemplateNotice] = useState('')

  if (managedTeam && managedBinding && managedMember) {
    const botsById = new Map(bots.map((b) => [b.id, b]))
    const inChatBotIds = new Set(chatGroups.filter((g) => g.inChat).map((g) => g.botId))
    const effectiveMaxHops = managedBinding.maxHops || managedTeam.maxHops
    const otherMembers = managedTeam.members.filter((m) => m.botId !== managedMember.botId)
    return (
      <>
        <GroupTitle>多智能体协作（小队统一托管）</GroupTitle>
        <div className="fb-managed-notice">
          <div className="fb-managed-notice-text">
            本群多智能体协作已由 <strong>{managedTeam.name}</strong> 统一托管（上限{' '}
            <strong>{effectiveMaxHops} 轮</strong>，自动互信本群已入群的同队伙伴）。为避免单人修改导致白名单漂移，请统一在小队群设定中维护。
          </div>
          {onOpenTeamGroup && (
            <Button size="sm" variant="primary" onClick={onOpenTeamGroup}>
              前往小队群设定
            </Button>
          )}
        </div>
        <div className="fb-team-sublist">
          {otherMembers.map((m) => {
            const peerBot = botsById.get(m.botId)
            const inChat = inChatBotIds.has(m.botId)
            const enabledInGroup = managedBinding.memberOverrides[m.memberId]?.enabled !== false
            const shortRole = extractShortRoleName(
              managedBinding.memberOverrides[m.memberId]?.roleName || m.roleName,
            )
            return (
              <div
                key={m.memberId}
                className={`fb-team-subitem${enabledInGroup && inChat ? '' : ' fb-team-subitem-inactive'}`}
              >
                <Avatar
                  src={peerBot?.avatarUrl || peerBot?.status?.avatarUrl}
                  name={peerBot?.name || m.botId}
                  kind="bot"
                  size="sm"
                />
                <div className="fb-item-main">
                  <div className="fb-grp-bot-title">
                    <span>{peerBot?.name || m.botId}</span>
                    {shortRole && <Tag tone="neutral">{shortRole}</Tag>}
                    {!enabledInGroup ? (
                      <Tag tone="neutral">本群已停用</Tag>
                    ) : !inChat ? (
                      <Tag tone="warning">未入群</Tag>
                    ) : (
                      <Tag tone="success">同机直通</Tag>
                    )}
                  </div>
                  <div className="fb-grp-bot-meta">
                    {m.roleSummary || '沿用小队默认分工'}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </>
    )
  }

  const patchCollab = (p: Partial<GroupCollabConfig>) =>
    onChange({ ...collab, ...p })

  const templateOptions = useMemo(
    () => [
      { value: '', label: '选择协作模板快速套用…' },
      ...templates.map((t) => ({
        value: t.id,
        label: t.name,
        desc: t.summary,
      })),
    ],
    [templates],
  )

  const handleApplyTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId)
    if (!templateId) {
      setTemplateNotice('')
      return
    }
    const tpl = templates.find((t) => t.id === templateId)
    if (!tpl) return
    const result = applyCollabTeamTemplateToDraft({
      template: tpl,
      currentConfig: collab,
      ...(bot
        ? {
            selfBot: {
              name: bot.name,
              ...(bot.status?.botOpenId ? { openId: bot.status.botOpenId } : {}),
            },
          }
        : {}),
      candidates,
    })
    onChange(result.config)
    setTemplateNotice(
      result.matchedCount > 0
        ? `已套用「${tpl.name}」：自动匹配 ${result.matchedCount}/${result.totalOtherRoles} 位伙伴分工，上限 ${tpl.defaultMaxHops} 轮${result.coordinatorName ? `，主控为 ${result.coordinatorName}` : ''}。`
        : `已套用「${tpl.name}」协作上限（${tpl.defaultMaxHops} 轮）；本群暂未发现可匹配的其他伙伴。`,
    )
  }

  const findSelectedPeer = (cand: GroupCollabCandidate) =>
    collab.peers.find((p) => matchesCollabPeerCandidate(p, cand))

  const updatePeerRole = (cand: GroupCollabCandidate, roleSummary: string) => {
    let nextCoordinatorOpenId = collab.coordinatorOpenId
    const nextPeers: CollabPeerEntry[] = []
    let updated = false
    for (const p of collab.peers) {
      if (!matchesCollabPeerCandidate(p, cand)) {
        nextPeers.push(p)
        continue
      }
      if (nextCoordinatorOpenId && p.openId === nextCoordinatorOpenId) {
        nextCoordinatorOpenId = cand.openId
      }
      if (updated) continue
      updated = true
      nextPeers.push({
        ...p,
        openId: cand.openId,
        ...(cand.larkAppId || p.larkAppId ? { larkAppId: cand.larkAppId || p.larkAppId } : {}),
        ...(cand.localBotId || p.localBotId
          ? { localBotId: cand.localBotId || p.localBotId }
          : {}),
        roleSummary,
      })
    }
    patchCollab({
      ...(nextCoordinatorOpenId
        ? { coordinatorOpenId: nextCoordinatorOpenId }
        : { coordinatorOpenId: undefined }),
      peers: nextPeers,
    })
  }

  const selectedCandidateCount = useMemo(
    () => candidates.filter((c) => collab.peers.some((p) => matchesCollabPeerCandidate(p, c))).length,
    [candidates, collab.peers],
  )
  const selectedHasLocalPeer = useMemo(
    () =>
      collab.peers.some((p) =>
        candidates.some((c) => matchesCollabPeerCandidate(p, c) && c.isLocal === true),
      ),
    [collab.peers, candidates],
  )
  const selectedHasCrossHostPeer = useMemo(
    () =>
      collab.peers.some((p) =>
        candidates.some((c) => matchesCollabPeerCandidate(p, c) && c.isLocal === false),
      ),
    [collab.peers, candidates],
  )

  const coordinatorOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: '', label: '首位被 @ 的伙伴（默认）' },
    ]
    const selfOpenId = bot?.status?.botOpenId?.trim()
    if (selfOpenId) {
      opts.push({ value: selfOpenId, label: `${bot?.name ?? '当前伙伴'}（本伙伴）` })
    }
    for (const peer of collab.peers) {
      if (peer.openId === selfOpenId) continue
      if (opts.some((o) => o.value === peer.openId)) continue
      opts.push({ value: peer.openId, label: peer.name || peer.openId })
    }
    if (
      collab.coordinatorOpenId &&
      !opts.some((o) => o.value === collab.coordinatorOpenId)
    ) {
      opts.push({
        value: collab.coordinatorOpenId,
        label: collab.coordinatorOpenId,
      })
    }
    return opts
  }, [bot?.name, bot?.status?.botOpenId, collab.peers, collab.coordinatorOpenId])

  return (
    <>
      <GroupTitle>多智能体协作</GroupTitle>
      {collab.enabled && onAdoptGroupAsTeam && (
        <div className="fb-managed-notice">
          <div className="fb-managed-notice-text">
            当前为<strong>手动协作</strong>模式（向下兼容）。如需将这套分工复用到更多群聊并避免单人配置漂移，可一键转存为正式协作小队（不修改各伙伴全局基础人设）。
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={adoptingTeam}
            onClick={onAdoptGroupAsTeam}
          >
            {adoptingTeam ? '转存中…' : '转存为协作小队'}
          </Button>
        </div>
      )}
      <div className="fb-banner" style={{ margin: '6px 0 2px' }}>
        <div className="fb-row-desc" style={{ minWidth: 0, flex: 1 }}>
          允许本群已选白名单数字伙伴之间接力交棒与互相 @；未入选的机器人触发会被默认拦截。同一话题触达连续协作上限时自动汇总并请人类拍板，发送裸 /cancel 可立即停止本话题内所有运行中的伙伴。
        </div>
      </div>

      <SettingRow
        title="启用多智能体协作"
        desc="仅在当前群生效，关闭时禁止其他机器人直接 @ 触发本伙伴"
      >
        <Switch
          label="启用多智能体协作"
          checked={collab.enabled}
          onChange={(enabled) => patchCollab({ enabled })}
        />
      </SettingRow>

      {collab.enabled && (
        <>
          {templates.length > 0 && (
            <SettingRow
              title="协作模板"
              desc={templateNotice || '选择内置协作编队模板，一键填充伙伴分工、默认主控与连续协作上限'}
            >
              <SelectMenu
                value={selectedTemplateId}
                options={templateOptions}
                onChange={handleApplyTemplate}
              />
            </SettingRow>
          )}

          <SettingRow
            title="协作伙伴白名单"
            desc={
              loadingCandidates
                ? '正在读取群内机器人…'
                : candidates.length > 0
                  ? `已选 ${selectedCandidateCount} / ${candidates.length} 个群内伙伴，可选填简短分工便于自动协作`
                  : '勾选本群允许互相交棒与 @ 协作的伙伴'
            }
            stack
            headerAction={
              <Button
                size="sm"
                variant="ghost"
                icon={<IconRefreshOutlineRegular size={13} />}
                disabled={loadingCandidates}
                onClick={onRefreshCandidates}
              >
                刷新
              </Button>
            }
          >
            <div className="fb-collab-peers-wrap">
              {candidates.length > 0 ? (
                <div className="fb-collab-peer-list">
                  {candidates.map((cand) => {
                    const selected = findSelectedPeer(cand)
                    return (
                      <div key={cand.openId} className="fb-collab-peer-item">
                        <div className="fb-collab-peer-row">
                          <div className="fb-collab-peer-info">
                            <Avatar
                              src={cand.avatarUrl}
                              name={cand.name}
                              kind="bot"
                              size="sm"
                            />
                            <span className="fb-collab-peer-name" title={cand.name}>
                              {cand.name}
                            </span>
                            <Tag tone={cand.isLocal ? 'info' : 'neutral'}>
                              {cand.isLocal ? '本机' : '跨机'}
                            </Tag>
                            {cand.isLocal && cand.connected === false && (
                              <Tag tone="warning">未连接</Tag>
                            )}
                          </div>
                          <Switch
                            label={`允许与 ${cand.name} 协作`}
                            checked={Boolean(selected)}
                            onChange={(checked) =>
                              onChange(toggleCollabPeerCandidate(collab, cand, checked))
                            }
                          />
                        </div>
                        {selected && (
                          <div className="fb-collab-peer-role">
                            <input
                              type="text"
                              className="fb-field fb-collab-role-input"
                              value={selected.roleSummary}
                              maxLength={120}
                              autoComplete="off"
                              spellCheck={false}
                              onChange={(e) => updatePeerRole(cand, e.target.value)}
                              placeholder="分工简述（可选，例如：后端开发 / 方案评审 / 质量验收）"
                            />
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                !loadingCandidates && (
                  <div className="fb-collab-empty">
                    <span>将其他数字伙伴拉入本群后，点击右上角「刷新」即可勾选加入白名单。</span>
                    {onOpenCreateTeam && (
                      <button
                        type="button"
                        className="fb-inline-link"
                        onClick={onOpenCreateTeam}
                      >
                        一键创建协作小队
                      </button>
                    )}
                  </div>
                )
              )}
            </div>
          </SettingRow>

          <SettingRow
            title="默认主控伙伴"
            desc="人类在群里同时 @ 多个伙伴时优先由此伙伴主持分工"
          >
            <SelectMenu
              value={collab.coordinatorOpenId ?? ''}
              options={coordinatorOptions}
              onChange={(coordinatorOpenId) =>
                patchCollab({
                  coordinatorOpenId: coordinatorOpenId.trim() || undefined,
                })
              }
            />
          </SettingRow>

          <SettingRow
            title="连续协作上限"
            desc="同一话题无人插话时的最大连续接力轮次，末轮自动汇总请发起人拍板"
          >
            <NumberField
              value={collab.maxHops}
              min={1}
              max={10}
              onChange={(maxHops) =>
                patchCollab({ maxHops: Math.min(10, Math.max(1, Math.floor(maxHops))) })
              }
              suffix="轮"
            />
          </SettingRow>

          {selectedHasCrossHostPeer && (
            <SettingRow
              title="跨机协同等待"
              desc="跨机同时被 @ 时非主控伙伴观察主控认领的等待窗口"
            >
              <NumberField
                value={collab.multiMentionWaitSec}
                min={3}
                max={20}
                onChange={(multiMentionWaitSec) =>
                  patchCollab({
                    multiMentionWaitSec: Math.min(
                      20,
                      Math.max(3, Math.floor(multiMentionWaitSec)),
                    ),
                  })
                }
                suffix="秒"
              />
            </SettingRow>
          )}

          {selectedHasLocalPeer && (
            <SettingRow
              title="同步本机同群伙伴"
              desc="保存时自动为已选的本机伙伴写入对等协作开关、上限与互信白名单"
            >
              <Switch
                label="同步本机同群伙伴"
                checked={syncLocalPeers}
                onChange={onSyncLocalPeersChange}
              />
            </SettingRow>
          )}
        </>
      )}
    </>
  )
}
