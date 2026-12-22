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
import { applyCollabTeamTemplateToDraft, MAX_COLLAB_HOPS } from './collab-team-model.js'
import { Avatar, GroupTitle, NumberField, SelectMenu, SettingRow } from './fields.js'

export const DEFAULT_GROUP_COLLAB: GroupCollabConfig = {
  enabled: true,
  autoLocalPeers: true,
  excludedLocalBotIds: [],
  maxHops: 4,
  multiMentionWaitSec: 8,
  peers: [],
}

function normalizeExcludedLocalBotIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids) || ids.length === 0) return []
  return Array.from(
    new Set(
      ids
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean),
    ),
  )
}

export function normalizeGroupCollabConfig(
  raw: GroupCollabConfig | undefined,
): GroupCollabConfig {
  if (!raw) {
    return {
      ...DEFAULT_GROUP_COLLAB,
      excludedLocalBotIds: [],
      peers: [],
    }
  }
  return {
    enabled: Boolean(raw.enabled),
    autoLocalPeers: raw.autoLocalPeers !== false,
    excludedLocalBotIds: normalizeExcludedLocalBotIds(raw.excludedLocalBotIds),
    ...(raw.coordinatorOpenId?.trim() ? { coordinatorOpenId: raw.coordinatorOpenId.trim() } : {}),
    maxHops: Math.min(
      MAX_COLLAB_HOPS,
      Math.max(1, Math.floor(raw.maxHops || DEFAULT_GROUP_COLLAB.maxHops)),
    ),
    multiMentionWaitSec: Math.min(20, Math.max(3, Math.floor(raw.multiMentionWaitSec || 8))),
    peers: Array.isArray(raw.peers) ? raw.peers.map((p) => ({ ...p })) : [],
  }
}

export function isCollabCandidateSelected(
  config: GroupCollabConfig,
  candidate: GroupCollabCandidate,
): boolean {
  if (config.peers.some((p) => matchesCollabPeerCandidate(p, candidate))) {
    return true
  }
  if (config.autoLocalPeers === false || !candidate.isLocal || candidate.autoEligible === false) {
    return false
  }
  const localBotId = candidate.localBotId?.trim()
  if (!localBotId) return true
  return !normalizeExcludedLocalBotIds(config.excludedLocalBotIds).includes(localBotId)
}

export function hasSelectedLocalCollabPeer(
  collab: GroupCollabConfig,
  candidates: readonly GroupCollabCandidate[],
): boolean {
  if (candidates.some((c) => c.isLocal === true && isCollabCandidateSelected(collab, c))) {
    return true
  }
  return collab.peers.some(
    (p) =>
      Boolean(p.localBotId?.trim()) &&
      !candidates.some((c) => matchesCollabPeerCandidate(p, c) && !c.isLocal),
  )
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
  selfBot?: { readonly id?: string; readonly openId?: string },
): GroupCollabConfig {
  if (candidates.length === 0 && !selfBot?.openId?.trim()) return config
  let coordinatorOpenId = config.coordinatorOpenId?.trim() || undefined
  if (coordinatorOpenId?.startsWith('local:')) {
    const localBotId = coordinatorOpenId.slice('local:'.length).trim()
    if (localBotId) {
      if (selfBot?.id?.trim() === localBotId && selfBot.openId?.trim()) {
        coordinatorOpenId = selfBot.openId.trim()
      } else {
        const matchedCoord = candidates.find(
          (c) => c.localBotId?.trim() === localBotId && c.openId.trim(),
        )
        if (matchedCoord) {
          coordinatorOpenId = matchedCoord.openId.trim()
        }
      }
    }
  }
  if (candidates.length === 0 || config.peers.length === 0) {
    return coordinatorOpenId === config.coordinatorOpenId
      ? config
      : {
          ...config,
          ...(coordinatorOpenId ? { coordinatorOpenId } : { coordinatorOpenId: undefined }),
        }
  }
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
  const localBotId = candidate.isLocal ? candidate.localBotId?.trim() || '' : ''
  const currentExcluded = normalizeExcludedLocalBotIds(config.excludedLocalBotIds)
  let nextExcluded = currentExcluded
  let nextPeers: CollabPeerEntry[]
  let nextCoordinatorOpenId = config.coordinatorOpenId

  if (checked) {
    if (localBotId) {
      nextExcluded = currentExcluded.filter((id) => id !== localBotId)
    }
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
    if (localBotId && !currentExcluded.includes(localBotId)) {
      nextExcluded = [...currentExcluded, localBotId]
    }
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
    excludedLocalBotIds: nextExcluded,
    ...(nextCoordinatorOpenId
      ? { coordinatorOpenId: nextCoordinatorOpenId }
      : { coordinatorOpenId: undefined }),
    peers: nextPeers,
  }
}

export function updateCollabPeerRoleSummary(
  config: GroupCollabConfig,
  candidate: GroupCollabCandidate,
  roleSummary: string,
): GroupCollabConfig {
  let nextCoordinatorOpenId = config.coordinatorOpenId
  const nextPeers: CollabPeerEntry[] = []
  let updated = false

  for (const p of config.peers) {
    if (!matchesCollabPeerCandidate(p, candidate)) {
      nextPeers.push(p)
      continue
    }
    if (nextCoordinatorOpenId && p.openId === nextCoordinatorOpenId) {
      nextCoordinatorOpenId = candidate.openId
    }
    if (updated) continue
    updated = true
    nextPeers.push({
      ...p,
      openId: candidate.openId,
      name: candidate.name || p.name,
      ...(candidate.larkAppId || p.larkAppId ? { larkAppId: candidate.larkAppId || p.larkAppId } : {}),
      ...(candidate.localBotId || p.localBotId
        ? { localBotId: candidate.localBotId || p.localBotId }
        : {}),
      roleSummary,
    })
  }

  // Materialize an auto-included local peer into explicit `peers` when editing its roleSummary.
  if (!updated) {
    nextPeers.push({
      openId: candidate.openId,
      name: candidate.name,
      ...(candidate.larkAppId ? { larkAppId: candidate.larkAppId } : {}),
      ...(candidate.localBotId ? { localBotId: candidate.localBotId } : {}),
      roleSummary,
      allowHandoff: true,
      allowAsk: true,
    })
  }

  const localBotId = candidate.isLocal ? candidate.localBotId?.trim() || '' : ''
  const nextExcluded = localBotId
    ? normalizeExcludedLocalBotIds(config.excludedLocalBotIds).filter((id) => id !== localBotId)
    : normalizeExcludedLocalBotIds(config.excludedLocalBotIds)

  return {
    ...config,
    excludedLocalBotIds: nextExcluded,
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
    onChange(updateCollabPeerRoleSummary(collab, cand, roleSummary))
  }

  const selectedCandidateCount = useMemo(
    () => candidates.filter((c) => isCollabCandidateSelected(collab, c)).length,
    [candidates, collab],
  )
  const hasSelectedLocalPeer = useMemo(
    () => hasSelectedLocalCollabPeer(collab, candidates),
    [collab, candidates],
  )
  const selectedHasCrossHostPeer = useMemo(
    () =>
      collab.peers.some((p) =>
        candidates.some((c) => matchesCollabPeerCandidate(p, c) && c.isLocal === false),
      ),
    [collab.peers, candidates],
  )
  const displayCoordinatorOpenId = useMemo(() => {
    const raw = collab.coordinatorOpenId?.trim() || ''
    if (!raw.startsWith('local:')) return raw
    const localBotId = raw.slice('local:'.length).trim()
    if (!localBotId) return raw
    if (bot?.id === localBotId && bot.status?.botOpenId?.trim()) {
      return bot.status.botOpenId.trim()
    }
    const matched = candidates.find(
      (c) => c.localBotId?.trim() === localBotId && c.openId.trim(),
    )
    return matched?.openId.trim() || raw
  }, [bot?.id, bot?.status?.botOpenId, collab.coordinatorOpenId, candidates])

  const coordinatorOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: '', label: '首位被 @ 的伙伴（默认）' },
    ]
    const selfOpenId = bot?.status?.botOpenId?.trim()
    if (selfOpenId) {
      opts.push({ value: selfOpenId, label: `${bot?.name ?? '当前伙伴'}（本伙伴）` })
    }
    for (const cand of candidates) {
      if (!isCollabCandidateSelected(collab, cand)) continue
      if (cand.openId === selfOpenId) continue
      if (opts.some((o) => o.value === cand.openId)) continue
      opts.push({ value: cand.openId, label: cand.name || cand.openId })
    }
    for (const peer of collab.peers) {
      if (peer.openId === selfOpenId) continue
      if (opts.some((o) => o.value === peer.openId)) continue
      opts.push({ value: peer.openId, label: peer.name || peer.openId })
    }
    if (
      displayCoordinatorOpenId &&
      !opts.some((o) => o.value === displayCoordinatorOpenId)
    ) {
      opts.push({
        value: displayCoordinatorOpenId,
        label: displayCoordinatorOpenId,
      })
    }
    return opts
  }, [bot?.name, bot?.status?.botOpenId, candidates, collab, displayCoordinatorOpenId])

  return (
    <>
      <GroupTitle>多智能体协作</GroupTitle>
      {collab.enabled && selectedCandidateCount >= 1 && onAdoptGroupAsTeam && (
        <div className="fb-managed-notice">
          <div className="fb-managed-notice-text">
            如需固化角色分工、配置公共章程并复用到更多群聊，可一键转存为协作小队（不影响各伙伴基础人设）。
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

      <SettingRow
        title="启用多智能体协作"
        desc="默认自动互信同群本机伙伴，未知跨机或三方机器人仍默认拦截；关闭后禁止其他机器人直接 @ 触发"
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
                    const selectedPeer = findSelectedPeer(cand)
                    const isChecked = isCollabCandidateSelected(collab, cand)
                    const roleValue = selectedPeer
                      ? selectedPeer.roleSummary
                      : (cand.defaultRoleSummary ?? '')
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
                            checked={isChecked}
                            onChange={(checked) =>
                              onChange(toggleCollabPeerCandidate(collab, cand, checked))
                            }
                          />
                        </div>
                        {isChecked && (
                          <div className="fb-collab-peer-role">
                            <input
                              type="text"
                              className="fb-field fb-collab-role-input"
                              value={roleValue}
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
                    <span>将其他数字伙伴拉入本群后会自动开启本机互信，也可点击右上角「刷新」调整白名单。</span>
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
              value={displayCoordinatorOpenId}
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
              max={MAX_COLLAB_HOPS}
              onChange={(maxHops) => patchCollab({ maxHops: Math.floor(maxHops) })}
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

          {hasSelectedLocalPeer && (
            <SettingRow
              title="同步本机同群伙伴"
              desc="保存时自动为已选的本机伙伴同步协作开关、主控、上限与白名单"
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
