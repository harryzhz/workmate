import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconLayersOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  Tag,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import type { ConfirmRequest } from '../components/ConfirmDialog.js'
import {
  Avatar,
  CountSegmentedSwitch,
  FilterTabs,
  OverflowMenu,
  resolveEffectiveBotId,
  SelectMenu,
} from '../components/fields.js'
import type { MemoryDialogRequest } from '../components/MemoryEditDialog.js'
import {
  SessionPreviewDrawer,
  type SessionPreviewTarget,
} from '../components/SessionPreviewDrawer.js'
import { formatTime } from '../state.js'
import type {
  BotRecord,
  DreamSession,
  GroupView,
  MemoryEntry,
  MemoryType,
  ModelGroup,
  RuntimeOption,
} from '../types.js'
import { MemoryContentBlocks } from './memory-content.js'
import { MemoryDreamingView } from './MemoryDreamingView.js'
import {
  buildMemoryGraph,
  collectMemoryLinkedItems,
  computeGraphNeighborhood,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
  GRAPH_GROUP_ORDER,
  matchGraphSearch,
  resolveMemoryViewMode,
  type MemoryGraphData,
  type MemoryGraphEdge,
  type MemoryGraphEdgeKind,
  type MemoryGraphGroupKey,
  type MemoryGraphNeighborhood,
  type MemoryGraphNode,
  type MemoryGraphSettings,
  type MemoryLinkedItem,
  type MemoryViewMode,
} from './memory-graph-model.js'
import { MemoryGraphView } from './MemoryGraphView.js'
import {
  buildMemoryHierarchy,
  buildMemoryHierarchyFromFacets,
  collectTopMemoryTags,
  countMemoriesByHistoryStatus,
  countMemoriesByType,
  filterAndSortMemories,
  findSupersededPredecessors,
  isSameMemoryNav,
  MEMORY_HISTORY_FILTERS,
  MEMORY_SORT_OPTIONS,
  MEMORY_TYPE_META,
  MEMORY_TYPE_ORDER,
  resolveMemoryScopeLabel,
  resolveNavHeading,
  summarizeMemoryExcerpt,
  type MemoryHierarchy,
  type MemoryHistoryFilter,
  type MemoryNavNode,
  type MemorySortBy,
  type MemoryTagStat,
} from './memory-model.js'
import {
  prefetchMemories,
  selectScopedGraphSnapshot,
  useMemoryData,
} from './use-memory-data.js'

export {
  buildMemoryGraph,
  buildMemoryHierarchy,
  buildMemoryHierarchyFromFacets,
  collectMemoryLinkedItems,
  collectTopMemoryTags,
  computeGraphNeighborhood,
  countMemoriesByHistoryStatus,
  countMemoriesByType,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
  filterAndSortMemories,
  findSupersededPredecessors,
  GRAPH_GROUP_ORDER,
  isSameMemoryNav,
  matchGraphSearch,
  MEMORY_HISTORY_FILTERS,
  MEMORY_SORT_OPTIONS,
  MEMORY_TYPE_META,
  MEMORY_TYPE_ORDER,
  prefetchMemories,
  resolveMemoryScopeLabel,
  resolveMemoryViewMode,
  resolveNavHeading,
  summarizeMemoryExcerpt,
  type MemoryGraphData,
  type MemoryGraphEdge,
  type MemoryGraphEdgeKind,
  type MemoryGraphGroupKey,
  type MemoryGraphNeighborhood,
  type MemoryGraphNode,
  type MemoryGraphSettings,
  type MemoryHierarchy,
  type MemoryHistoryFilter,
  type MemoryLinkedItem,
  type MemoryNavNode,
  type MemorySortBy,
  type MemoryTagStat,
  type MemoryViewMode,
}

function formatFullTimestamp(ms?: number): string {
  if (!ms) return '—'
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatDateOnly(ms?: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const DEFAULT_VISIBLE_NAV_TAGS = 6

interface MemoryReaderActions {
  readonly onTogglePin: (entry: MemoryEntry) => void
  readonly onEdit: (entry: MemoryEntry) => void
  readonly onSupersede: (entry: MemoryEntry) => void
  readonly onArchive: (entry: MemoryEntry) => void
  readonly onRestore: (entry: MemoryEntry) => void
  readonly onDelete: (entry: MemoryEntry) => void
  readonly onCopy: (text: string, notice: string) => void
  readonly onSelectTag: (tag: string) => void
  readonly onJumpToEntry: (id: string) => void
  readonly onOpenSession?: (sessionId: string) => void
}

function buildOverflowItems(
  entry: MemoryEntry,
  actions: MemoryReaderActions,
  compact = false,
): Array<MenuEntry & { onSelect?: () => void }> {
  const isActive = entry.status === 'active'
  return [
    ...(compact
      ? [
          { id: 'edit', label: '编辑', onSelect: () => actions.onEdit(entry) },
          ...(isActive
            ? [{ id: 'supersede', label: '纠偏替代', onSelect: () => actions.onSupersede(entry) }]
            : [{ id: 'restore', label: '恢复有效', onSelect: () => actions.onRestore(entry) }]),
          { type: 'separator' as const, id: 'sep-compact' },
        ]
      : []),
    ...(!isActive && entry.supersededBy
      ? [
          {
            id: 'jump-replacement',
            label: '查看替代记忆',
            onSelect: () => actions.onJumpToEntry(entry.supersededBy!),
          },
        ]
      : []),
    ...(entry.sourceSessionId && actions.onOpenSession
      ? [
          {
            id: 'source-session',
            label: '查看来源会话',
            onSelect: () => actions.onOpenSession!(entry.sourceSessionId!),
          },
        ]
      : []),
    {
      id: 'copy-content',
      label: '复制标题与正文',
      onSelect: () => actions.onCopy(`${entry.title}\n\n${entry.content}`, '已复制记忆内容'),
    },
    {
      id: 'copy-id',
      label: '复制记忆 ID',
      onSelect: () => actions.onCopy(entry.id, `已复制 ${entry.id}`),
    },
    { type: 'separator' as const, id: 'sep' },
    ...(isActive ? [{ id: 'archive', label: '归档', onSelect: () => actions.onArchive(entry) }] : []),
    { id: 'delete', label: '永久删除', danger: true, onSelect: () => actions.onDelete(entry) },
  ]
}

function MemoryNavColumn({
  bots,
  effectiveBotId,
  onBotIdChange,
  nav,
  onSelectNav,
  activeCount,
  pinnedCount,
  historyCount,
  typeCounts,
  hierarchy,
  topTags,
}: {
  bots: readonly BotRecord[]
  effectiveBotId: string
  onBotIdChange: (botId: string) => void
  nav: MemoryNavNode
  onSelectNav: (next: MemoryNavNode) => void
  activeCount: number
  pinnedCount: number
  historyCount: number
  typeCounts: Readonly<Record<MemoryType, number>>
  hierarchy: MemoryHierarchy
  topTags: readonly MemoryTagStat[]
}) {
  const [wsExpanded, setWsExpanded] = useState(true)
  const [chatExpanded, setChatExpanded] = useState(true)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const singleBot = bots.length === 1 ? bots[0] : undefined
  const activeTagOutsideDefault =
    nav.kind === 'tag' &&
    topTags.findIndex((item) => item.tag.toLowerCase() === nav.tag.toLowerCase()) >=
      DEFAULT_VISIBLE_NAV_TAGS
  const showAllTags = tagsExpanded || activeTagOutsideDefault
  const visibleTags = showAllTags ? topTags : topTags.slice(0, DEFAULT_VISIBLE_NAV_TAGS)
  const hiddenTagCount = Math.max(0, topTags.length - DEFAULT_VISIBLE_NAV_TAGS)

  return (
    <aside className="fb-mem-col-nav" aria-label="记忆目录导航">
      {bots.length > 1 ? (
        <div className="fb-mem-bot-select">
          <SelectMenu
            size="sm"
            fullWidth
            align="start"
            value={effectiveBotId}
            options={[
              { value: '', label: '全部数字伙伴' },
              ...bots.map((b) => ({ value: b.id, label: b.name })),
            ]}
            onChange={onBotIdChange}
          />
        </div>
      ) : singleBot ? (
        <div className="fb-mem-bot-pill" title={singleBot.name}>
          <Avatar src={singleBot.avatarUrl} name={singleBot.name} kind="bot" size="chip" />
          <span className="fb-mem-bot-pill-name">{singleBot.name}</span>
        </div>
      ) : null}

      <div className="fb-mem-nav-group">
        <button
          type="button"
          className="fb-mem-facet-row"
          aria-current={isSameMemoryNav(nav, { kind: 'all' }) ? 'page' : undefined}
          onClick={() => onSelectNav({ kind: 'all' })}
        >
          <IconLayersOutlineRegular size={14} className="fb-mem-facet-icon" />
          <span className="fb-mem-facet-label">全部有效</span>
          <span className="fb-mem-facet-cnt fb-num">{activeCount}</span>
        </button>
        <button
          type="button"
          className="fb-mem-facet-row"
          aria-current={isSameMemoryNav(nav, { kind: 'pinned' }) ? 'page' : undefined}
          onClick={() => onSelectNav({ kind: 'pinned' })}
        >
          <IconPinOutlineRegular size={14} className="fb-mem-facet-icon" data-pin="" />
          <span className="fb-mem-facet-label">核心置顶</span>
          <span className="fb-mem-facet-cnt fb-num">{pinnedCount}</span>
        </button>
        <button
          type="button"
          className="fb-mem-facet-row"
          aria-current={isSameMemoryNav(nav, { kind: 'history' }) ? 'page' : undefined}
          onClick={() => onSelectNav({ kind: 'history' })}
        >
          <IconClockOutlineRegular size={14} className="fb-mem-facet-icon" />
          <span className="fb-mem-facet-label">历史演进</span>
          <span className="fb-mem-facet-cnt fb-num">{historyCount}</span>
        </button>
      </div>

      <div className="fb-mem-nav-group">
        <div className="fb-mem-nav-title">分类</div>
        {MEMORY_TYPE_ORDER.map((type) => (
          <button
            key={type}
            type="button"
            className="fb-mem-facet-row"
            aria-current={isSameMemoryNav(nav, { kind: 'type', type }) ? 'page' : undefined}
            onClick={() => onSelectNav({ kind: 'type', type })}
          >
            <span className="fb-mem-type-dot" data-type={type} aria-hidden="true" />
            <span className="fb-mem-facet-label">{MEMORY_TYPE_META[type].label}</span>
            <span className="fb-mem-facet-cnt fb-num">{typeCounts[type]}</span>
          </button>
        ))}
      </div>

      <div className="fb-mem-nav-group">
        <div className="fb-mem-nav-title">层级</div>
        <div className="fb-mem-branch-row">
          <span className="fb-mem-branch-spacer" aria-hidden="true" />
          <button
            type="button"
            className="fb-mem-facet-row fb-mem-branch-main"
            aria-current={isSameMemoryNav(nav, { kind: 'scope', scope: 'bot' }) ? 'page' : undefined}
            onClick={() => onSelectNav({ kind: 'scope', scope: 'bot' })}
          >
            <span className="fb-mem-facet-label">全局记忆</span>
            <span className="fb-mem-facet-cnt fb-num">{hierarchy.globalCount}</span>
          </button>
        </div>

        <div className="fb-mem-tree-branch">
          <div className="fb-mem-branch-row">
            <button
              type="button"
              className="fb-mem-branch-toggle"
              aria-label={wsExpanded ? '收起工作区列表' : '展开工作区列表'}
              aria-expanded={wsExpanded}
              disabled={hierarchy.workspaces.length === 0}
              onClick={() => setWsExpanded((v) => !v)}
            >
              {wsExpanded ? (
                <IconChevronDownOutlineRegular size={12} />
              ) : (
                <IconChevronRightOutlineRegular size={12} />
              )}
            </button>
            <button
              type="button"
              className="fb-mem-facet-row fb-mem-branch-main"
              aria-current={
                isSameMemoryNav(nav, { kind: 'scope', scope: 'workspace' }) ? 'page' : undefined
              }
              onClick={() => onSelectNav({ kind: 'scope', scope: 'workspace' })}
            >
              <span className="fb-mem-facet-label">工作区</span>
              <span className="fb-mem-facet-cnt fb-num">{hierarchy.workspaceTotal}</span>
            </button>
          </div>
          {wsExpanded && hierarchy.workspaces.length > 0 && (
            <div className="fb-mem-tree-sub">
              {hierarchy.workspaces.map((ws) => (
                <button
                  key={ws.scopeId}
                  type="button"
                  className="fb-mem-scope-leaf"
                  title={ws.fullTitle}
                  aria-current={
                    isSameMemoryNav(nav, {
                      kind: 'scope',
                      scope: 'workspace',
                      scopeId: ws.scopeId,
                    })
                      ? 'page'
                      : undefined
                  }
                  onClick={() =>
                    onSelectNav({ kind: 'scope', scope: 'workspace', scopeId: ws.scopeId })
                  }
                >
                  <span className="fb-mem-scope-leaf-name">{ws.label}</span>
                  <span className="fb-mem-facet-cnt fb-num">{ws.count}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="fb-mem-tree-branch">
          <div className="fb-mem-branch-row">
            <button
              type="button"
              className="fb-mem-branch-toggle"
              aria-label={chatExpanded ? '收起群聊列表' : '展开群聊列表'}
              aria-expanded={chatExpanded}
              disabled={hierarchy.chats.length === 0}
              onClick={() => setChatExpanded((v) => !v)}
            >
              {chatExpanded ? (
                <IconChevronDownOutlineRegular size={12} />
              ) : (
                <IconChevronRightOutlineRegular size={12} />
              )}
            </button>
            <button
              type="button"
              className="fb-mem-facet-row fb-mem-branch-main"
              aria-current={
                isSameMemoryNav(nav, { kind: 'scope', scope: 'chat' }) ? 'page' : undefined
              }
              onClick={() => onSelectNav({ kind: 'scope', scope: 'chat' })}
            >
              <span className="fb-mem-facet-label">群聊</span>
              <span className="fb-mem-facet-cnt fb-num">{hierarchy.chatTotal}</span>
            </button>
          </div>
          {chatExpanded && hierarchy.chats.length > 0 && (
            <div className="fb-mem-tree-sub">
              {hierarchy.chats.map((chat) => (
                <button
                  key={chat.scopeId}
                  type="button"
                  className="fb-mem-scope-leaf"
                  title={chat.fullTitle}
                  aria-current={
                    isSameMemoryNav(nav, {
                      kind: 'scope',
                      scope: 'chat',
                      scopeId: chat.scopeId,
                    })
                      ? 'page'
                      : undefined
                  }
                  onClick={() =>
                    onSelectNav({ kind: 'scope', scope: 'chat', scopeId: chat.scopeId })
                  }
                >
                  <span className="fb-mem-scope-leaf-name">{chat.label}</span>
                  <span className="fb-mem-facet-cnt fb-num">{chat.count}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {topTags.length > 0 && (
        <div className="fb-mem-nav-group">
          <div className="fb-mem-nav-title">常用标签</div>
          <div className="fb-mem-tag-cloud">
            {visibleTags.map((item) => {
              const active = isSameMemoryNav(nav, { kind: 'tag', tag: item.tag })
              return (
                <button
                  key={item.tag}
                  type="button"
                  className="fb-mem-mini-tag"
                  aria-pressed={active}
                  title={`#${item.tag} (${item.count})`}
                  onClick={() =>
                    onSelectNav(active ? { kind: 'all' } : { kind: 'tag', tag: item.tag })
                  }
                >
                  #{item.tag}
                </button>
              )
            })}
            {hiddenTagCount > 0 && (
              <button
                type="button"
                className="fb-mem-mini-tag fb-mem-tag-more"
                onClick={() => setTagsExpanded((v) => !v)}
              >
                {showAllTags ? '收起' : `+${hiddenTagCount}`}
              </button>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}

function MemoryListColumn({
  heading,
  nav,
  entries,
  totalCount,
  hasMore,
  loadingMore,
  onLoadMore,
  selectedId,
  onSelectId,
  query,
  onQueryChange,
  sortBy,
  onSortByChange,
  historyFilter,
  onHistoryFilterChange,
  historyCounts,
  botsById,
  showBotName,
  groups,
  loading,
  hasActiveTotal,
  onClearToAll,
  onCreate,
}: {
  heading: string
  nav: MemoryNavNode
  entries: readonly MemoryEntry[]
  totalCount?: number
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  selectedId: string | null
  onSelectId: (id: string) => void
  query: string
  onQueryChange: (next: string) => void
  sortBy: MemorySortBy
  onSortByChange: (next: MemorySortBy) => void
  historyFilter: MemoryHistoryFilter
  onHistoryFilterChange: (next: MemoryHistoryFilter) => void
  historyCounts: { readonly total: number; readonly superseded: number; readonly archived: number }
  botsById: ReadonlyMap<string, BotRecord>
  showBotName: boolean
  groups: readonly GroupView[]
  loading: boolean
  hasActiveTotal: boolean
  onClearToAll: () => void
  onCreate: () => void
}) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (entries.length === 0) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const idx = entries.findIndex((item) => item.id === selectedId)
    const nextIdx =
      e.key === 'ArrowDown'
        ? idx < entries.length - 1
          ? idx + 1
          : 0
        : idx > 0
          ? idx - 1
          : entries.length - 1
    const nextEntry = entries[nextIdx]
    if (nextEntry) {
      onSelectId(nextEntry.id)
      document
        .getElementById(`fb-mem-card-${nextEntry.id}`)
        ?.scrollIntoView({ block: 'nearest' })
    }
  }

  return (
    <section className="fb-mem-col-list" aria-label="记忆摘要列表">
      <div className="fb-mem-list-head">
        <div className="fb-mem-list-title-row">
          <span className="fb-mem-list-heading" title={heading}>
            <span className="fb-mem-list-heading-text">{heading}</span>
            <span className="fb-mem-list-heading-cnt fb-num">{totalCount ?? entries.length}</span>
          </span>
          <div className="fb-mem-sort-wrap">
            <SelectMenu
              size="sm"
              value={sortBy}
              options={MEMORY_SORT_OPTIONS}
              onChange={onSortByChange}
            />
          </div>
        </div>

        {nav.kind === 'history' && (
          <div className="fb-mem-history-tabs">
            <FilterTabs
              label="历史记忆状态筛选"
              value={historyFilter}
              options={MEMORY_HISTORY_FILTERS.map((opt) => ({
                value: opt.value,
                label: opt.label,
                count:
                  opt.value === 'all'
                    ? historyCounts.total
                    : opt.value === 'superseded'
                      ? historyCounts.superseded
                      : historyCounts.archived,
              }))}
              onChange={onHistoryFilterChange}
            />
          </div>
        )}

        <div className="fb-mem-col-search">
          <IconSearchOutlineRegular size={14} className="fb-mem-search-icon" />
          <input
            type="text"
            aria-label="筛选记忆列表"
            placeholder={nav.kind === 'history' ? '筛选历史记忆…' : '筛选当前列表…'}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="fb-mem-search-clear"
              aria-label="清空搜索"
              onClick={() => onQueryChange('')}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          )}
        </div>
      </div>

      <div
        className="fb-mem-note-scroll"
        role="listbox"
        aria-label="记忆列表"
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        {loading && entries.length === 0 ? (
          <div className="fb-mem-list-empty">加载中…</div>
        ) : entries.length === 0 ? (
          <div className="fb-mem-list-empty">
            {query.trim() || nav.kind !== 'all' ? (
              <>
                <div>{nav.kind === 'history' && !query.trim() ? '暂无已纠偏或已归档的历史记忆' : '没有匹配的记忆'}</div>
                {(query.trim() || (nav.kind !== 'all' && hasActiveTotal)) && (
                  <Button size="sm" variant="outline" onClick={onClearToAll}>
                    {query.trim() ? '清除筛选' : '查看全部有效'}
                  </Button>
                )}
              </>
            ) : (
              <>
                <div>暂无有效记忆</div>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<IconPlusOutlineRegular size={13} />}
                  onClick={onCreate}
                >
                  新增记忆
                </Button>
              </>
            )}
          </div>
        ) : (
          <>
            {entries.map((entry) => {
              const typeMeta = MEMORY_TYPE_META[entry.type]
              const scopeInfo = resolveMemoryScopeLabel(entry, groups)
              const active = entry.id === selectedId
              const botName = showBotName ? botsById.get(entry.botId)?.name : undefined
              const sharedOwnerLabel = entry.isSharedFromPeer
                ? `共享 · ${entry.ownerBotName || botsById.get(entry.botId)?.name || entry.ownerBotId || entry.botId}`
                : undefined
              return (
                <button
                  key={entry.id}
                  id={`fb-mem-card-${entry.id}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="fb-mem-note-card"
                  data-active={active ? '' : undefined}
                  data-inactive={entry.status !== 'active' ? '' : undefined}
                  onClick={() => onSelectId(entry.id)}
                >
                  <div className="fb-mem-note-title">{entry.title}</div>
                  <div className="fb-mem-note-meta fb-num">
                    <span className="fb-mem-note-meta-left">
                      <span
                        className="fb-mem-type-dot"
                        data-type={entry.type}
                        title={typeMeta.label}
                        aria-label={typeMeta.label}
                      />
                      <span className="fb-mem-note-scope" title={scopeInfo.fullTitle}>
                        {scopeInfo.shortLabel}
                      </span>
                      {sharedOwnerLabel ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="fb-mem-note-scope" title={sharedOwnerLabel}>
                            {sharedOwnerLabel}
                          </span>
                        </>
                      ) : botName ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="fb-mem-note-scope">{botName}</span>
                        </>
                      ) : null}
                    </span>
                    <span className="fb-mem-note-time">
                      {entry.status === 'active' && entry.pinned && (
                        <IconPinFillRegular size={11} className="fb-mem-note-pin" />
                      )}
                      {entry.status === 'superseded' && (
                        <span className="fb-mem-status-chip">已纠偏</span>
                      )}
                      {entry.status === 'archived' && (
                        <span className="fb-mem-status-chip">已归档</span>
                      )}
                      {sortBy === 'recall' && entry.recallCount > 0 && (
                        <span>召回 {entry.recallCount} 次</span>
                      )}
                      <span>{formatTime(entry.lastVerifiedAtMs)}</span>
                    </span>
                  </div>
                </button>
              )
            })}
            {hasMore && onLoadMore && (
              <button
                type="button"
                className="fb-mem-load-more fb-num"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore
                  ? '加载中…'
                  : `加载更多（已显示 ${entries.length} / ${totalCount ?? entries.length}）`}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function MemoryReaderColumn({
  entry,
  bot,
  groups,
  replacementEntry,
  predecessors,
  markdownPath,
  mutating,
  actions,
  onCreate,
  hasAnyEntries,
  compact = false,
  extraTool,
  onCloseDrawer,
  linkedItems,
}: {
  entry: MemoryEntry | null
  bot?: BotRecord
  groups: readonly GroupView[]
  replacementEntry?: MemoryEntry
  predecessors: readonly MemoryEntry[]
  markdownPath: string
  mutating: boolean
  actions: MemoryReaderActions
  onCreate: () => void
  hasAnyEntries: boolean
  compact?: boolean
  extraTool?: ReactNode
  onCloseDrawer?: () => void
  linkedItems?: readonly MemoryLinkedItem[]
}) {
  if (!entry) {
    return (
      <section className="fb-mem-col-reader" aria-label="记忆详情">
        <div className="fb-mem-reader-empty">
          {hasAnyEntries ? (
            <div>选择左侧任意一条记忆即可精读详情与演进记录</div>
          ) : (
            <div className="fb-empty-stack">
              <div>对话中的纠偏、偏好与项目决策沉淀后会在此处按分类与层级呈现</div>
              <Button
                size="sm"
                variant="outline"
                icon={<IconPlusOutlineRegular size={14} />}
                onClick={onCreate}
              >
                新增记忆
              </Button>
            </div>
          )}
        </div>
      </section>
    )
  }

  const typeMeta = MEMORY_TYPE_META[entry.type]
  const scopeInfo = resolveMemoryScopeLabel(entry, groups)
  const isActive = entry.status === 'active'
  const menuItems = buildOverflowItems(entry, actions, compact)
  const hasFootLinks =
    predecessors.length > 0 ||
    Boolean(entry.supersededBy) ||
    Boolean(entry.sourceSessionId && actions.onOpenSession) ||
    Boolean(markdownPath)

  return (
    <section className="fb-mem-col-reader" aria-label="记忆精读面板">
      <div className="fb-mem-reader-bar">
        <span className="fb-mem-reader-crumb" title={`${bot?.name ?? entry.botId} · ${scopeInfo.fullTitle}`}>
          <span>{bot?.name ?? entry.botId}</span>
          <span aria-hidden="true">·</span>
          <span>{scopeInfo.label}</span>
        </span>
        <div className="fb-mem-reader-tools">
          {isActive ? (
            <>
              <button
                type="button"
                className="fb-mem-tool-btn"
                data-pinned={entry.pinned ? '' : undefined}
                aria-pressed={entry.pinned}
                title={entry.pinned ? '取消核心置顶' : '置顶到核心记忆（新会话首轮优先注入）'}
                disabled={mutating}
                onClick={() => actions.onTogglePin(entry)}
              >
                {entry.pinned ? (
                  <IconPinFillRegular size={13} />
                ) : (
                  <IconPinOutlineRegular size={13} />
                )}
                <span>{entry.pinned ? '已置顶' : '置顶'}</span>
              </button>
              {!compact && (
                <>
                  <button
                    type="button"
                    className="fb-mem-tool-btn"
                    disabled={mutating}
                    onClick={() => actions.onEdit(entry)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="fb-mem-tool-btn"
                    disabled={mutating}
                    onClick={() => actions.onSupersede(entry)}
                  >
                    纠偏替代
                  </button>
                </>
              )}
            </>
          ) : !compact ? (
            <>
              <button
                type="button"
                className="fb-mem-tool-btn"
                disabled={mutating}
                onClick={() => actions.onRestore(entry)}
              >
                恢复有效
              </button>
              <button
                type="button"
                className="fb-mem-tool-btn"
                disabled={mutating}
                onClick={() => actions.onEdit(entry)}
              >
                编辑
              </button>
            </>
          ) : null}
          {extraTool}
          <OverflowMenu label={`${entry.title} 更多操作`} items={menuItems} />
          {onCloseDrawer && (
            <button
              type="button"
              className="fb-mem-tool-btn"
              aria-label="关闭记忆详情"
              onClick={onCloseDrawer}
            >
              <IconCloseOutlineRegular size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="fb-mem-reader-scroll">
        <article className="fb-mem-paper" data-compact={compact ? '' : undefined}>
          <div className="fb-mem-paper-eyebrow">
            <div className="fb-mem-paper-kicker">
              <span className="fb-mem-note-cat" data-type={entry.type}>
                <span className="fb-mem-type-dot" data-type={entry.type} aria-hidden="true" />
                <span>{typeMeta.label}</span>
              </span>
              {entry.isSharedFromPeer && (
                <Tag tone="quiet">
                  共享 · 来自 {entry.ownerBotName || bot?.name || entry.ownerBotId || entry.botId}
                </Tag>
              )}
              {entry.status === 'superseded' && <Tag tone="neutral">已纠偏</Tag>}
              {entry.status === 'archived' && <Tag tone="quiet">已归档</Tag>}
              {entry.confidence === 'medium' && <Tag tone="quiet">中置信度</Tag>}
            </div>
            <div className="fb-mem-paper-meta fb-num">
              <span
                title={`创建于 ${formatFullTimestamp(entry.createdAtMs)} · 核验于 ${formatFullTimestamp(entry.lastVerifiedAtMs)}`}
              >
                核验于 {formatTime(entry.lastVerifiedAtMs)}
              </span>
              {entry.recallCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    title={
                      entry.lastRecalledAtMs
                        ? `累计召回 ${entry.recallCount} 次 · 最近召回 ${formatFullTimestamp(entry.lastRecalledAtMs)}`
                        : `累计召回 ${entry.recallCount} 次`
                    }
                  >
                    召回 {entry.recallCount} 次
                  </span>
                </>
              )}
            </div>
          </div>

          <h2 className="fb-mem-paper-title">{entry.title}</h2>

          {!isActive && (entry.supersedeReason || entry.supersededBy) && (
            <div className="fb-mem-lineage-banner">
              <span>
                <strong>{entry.status === 'superseded' ? '纠偏说明：' : '归档原因：'}</strong>
                {entry.supersedeReason || '已被新结论替代'}
              </span>
              {entry.supersededBy && (
                <button
                  type="button"
                  className="fb-mem-foot-action"
                  title={
                    replacementEntry
                      ? `替代后的新记忆：${replacementEntry.title}`
                      : `查看 ${entry.supersededBy}`
                  }
                  onClick={() => actions.onJumpToEntry(entry.supersededBy!)}
                >
                  <span>查看替代后的新记忆</span>
                  <IconChevronRightOutlineRegular size={12} />
                </button>
              )}
            </div>
          )}

          <MemoryContentBlocks content={entry.content} />

          {entry.tags.length > 0 && (
            <div className="fb-mem-paper-tags">
              {entry.tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="fb-mem-paper-tag"
                  title={`按标签「#${tag}」筛选`}
                  onClick={() => actions.onSelectTag(tag)}
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}

          {linkedItems && linkedItems.length > 0 && (
            <div className="fb-mem-graph-links">
              <div className="fb-mem-graph-links-head">关联记忆（{linkedItems.length}）</div>
              <div className="fb-mem-graph-links-list">
                {linkedItems.map((item) => (
                  <button
                    key={item.entry.id}
                    type="button"
                    className="fb-mem-graph-link-row"
                    title={item.entry.title}
                    onClick={() => actions.onJumpToEntry(item.entry.id)}
                  >
                    <span className="fb-mem-type-dot" data-type={item.entry.type} aria-hidden="true" />
                    <span className="fb-mem-graph-link-title">{item.entry.title}</span>
                    <span className="fb-mem-graph-link-meta">{item.relationLabel}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {hasFootLinks && (
            <div className="fb-mem-paper-foot">
              {predecessors.map((old, idx) => (
                <button
                  key={old.id}
                  type="button"
                  className="fb-mem-foot-action"
                  title={`被替代的旧记忆：${old.title}${old.supersededAtMs ? `（${formatDateOnly(old.supersededAtMs)}）` : ''}`}
                  onClick={() => actions.onJumpToEntry(old.id)}
                >
                  <span>
                    {predecessors.length === 1
                      ? '查看被替代的旧记忆'
                      : `查看被替代的旧记忆 #${idx + 1}`}
                  </span>
                  <IconChevronRightOutlineRegular size={12} />
                </button>
              ))}

              {entry.supersededBy && isActive && (
                <button
                  type="button"
                  className="fb-mem-foot-action"
                  title={`替代后的新记忆：${replacementEntry?.title ?? entry.supersededBy}`}
                  onClick={() => actions.onJumpToEntry(entry.supersededBy!)}
                >
                  <span>查看替代后的新记忆</span>
                  <IconChevronRightOutlineRegular size={12} />
                </button>
              )}

              {entry.sourceSessionId && actions.onOpenSession && (
                <button
                  type="button"
                  className="fb-mem-foot-action"
                  title={`打开来源会话：${entry.sourceSessionId}`}
                  onClick={() => actions.onOpenSession!(entry.sourceSessionId!)}
                >
                  <span>查看来源会话</span>
                  <IconChevronRightOutlineRegular size={12} />
                </button>
              )}

              {markdownPath && (
                <button
                  type="button"
                  className="fb-mem-foot-action"
                  title={`复制本地只读镜像路径：${markdownPath}`}
                  onClick={() => actions.onCopy(markdownPath, '已复制只读镜像路径')}
                >
                  <span>复制本地镜像路径</span>
                </button>
              )}
            </div>
          )}
        </article>
      </div>
    </section>
  )
}

export function MemoryView({
  bots,
  groups,
  dreamSessions = [],
  runtimes = [],
  models = [],
  selectedBotId,
  onSelectedBotIdChange,
  revision,
  focusEntryId,
  onFocusHandled,
  onOpenDialog,
  onConfirm,
  onToast,
  onDataChanged,
  onOpenSession,
  onDeleteDreamSession,
}: {
  bots: readonly BotRecord[]
  groups: readonly GroupView[]
  dreamSessions?: readonly DreamSession[]
  runtimes?: readonly RuntimeOption[]
  models?: readonly ModelGroup[]
  selectedBotId: string
  onSelectedBotIdChange: (botId: string) => void
  revision: number
  focusEntryId?: string | null
  onFocusHandled?: () => void
  onOpenDialog: (req: MemoryDialogRequest) => void
  onConfirm: (req: ConfirmRequest) => void
  onToast: (text: string, ok?: boolean) => void
  onDataChanged: () => Promise<void>
  onOpenSession?: (sessionId: string) => void
  onDeleteDreamSession?: (session: DreamSession) => void
}) {
  const effectiveBotId = resolveEffectiveBotId(selectedBotId, bots)
  const singleScopedBotId = bots.length === 1 ? bots[0]!.id : effectiveBotId

  const [viewMode, setViewMode] = useState<MemoryViewMode>(() => resolveMemoryViewMode())
  const [nav, setNav] = useState<MemoryNavNode>({ kind: 'all' })
  const [sortBy, setSortBy] = useState<MemorySortBy>('priority')
  const [historyFilter, setHistoryFilter] = useState<MemoryHistoryFilter>('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [graphSelectedId, setGraphSelectedId] = useState<string | null>(null)
  const [pinnedDetailEntry, setPinnedDetailEntry] = useState<MemoryEntry | null>(null)
  const [mutatingId, setMutatingId] = useState<string | null>(null)
  const [previewTarget, setPreviewTarget] = useState<SessionPreviewTarget | null>(null)

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots])
  const activeDetailId = viewMode === 'graph' ? graphSelectedId : selectedId

  const targetGraphBotKey = singleScopedBotId || '__all__'

  const {
    facets,
    markdownPath,
    graphBotKey,
    graphEntries,
    graphSemanticEdges,
    graphLoading,
    listEntries,
    listTotal,
    hasMore,
    listLoading,
    loadingMore,
    loadError,
    lineage,
    loadMoreList,
    refreshActiveView,
    fetchEntryById,
  } = useMemoryData({
    botId: singleScopedBotId,
    viewMode,
    nav,
    historyFilter,
    sortBy,
    query,
    revision,
    activeDetailId,
  })

  const scopedGraph = useMemo(
    () =>
      selectScopedGraphSnapshot({
        targetBotKey: targetGraphBotKey,
        graphBotKey,
        entries: graphEntries,
        semanticEdges: graphSemanticEdges,
      }),
    [targetGraphBotKey, graphBotKey, graphEntries, graphSemanticEdges],
  )
  const scopedGraphEntries = scopedGraph.entries
  const scopedGraphSemanticEdges = scopedGraph.semanticEdges

  const entriesById = useMemo(() => {
    const map = new Map<string, MemoryEntry>()
    for (const e of scopedGraphEntries) map.set(e.id, e)
    for (const e of listEntries) map.set(e.id, e)
    if (pinnedDetailEntry) map.set(pinnedDetailEntry.id, pinnedDetailEntry)
    return map
  }, [scopedGraphEntries, listEntries, pinnedDetailEntry])
  const scopedDreamSessions = useMemo(
    () => (effectiveBotId ? dreamSessions.filter((s) => s.botId === effectiveBotId) : dreamSessions),
    [dreamSessions, effectiveBotId],
  )

  const fallbackActive = useMemo(
    () => scopedGraphEntries.filter((e) => e.status === 'active'),
    [scopedGraphEntries],
  )
  const fallbackHistory = useMemo(
    () => scopedGraphEntries.filter((e) => e.status !== 'active'),
    [scopedGraphEntries],
  )

  const totalMemoryCount = facets ? facets.totalCount : scopedGraphEntries.length
  const activeCount = facets ? facets.activeCount : fallbackActive.length
  const pinnedCount = facets
    ? facets.pinnedCount
    : fallbackActive.reduce((acc, e) => acc + (e.pinned ? 1 : 0), 0)
  const historyCount = facets ? facets.historyCount : fallbackHistory.length
  const historyStatusCounts = useMemo(
    () => (facets ? facets.historyCounts : countMemoriesByHistoryStatus(fallbackHistory)),
    [facets, fallbackHistory],
  )
  const typeCounts = useMemo(
    () => (facets ? facets.typeCounts : countMemoriesByType(fallbackActive)),
    [facets, fallbackActive],
  )
  const hierarchy = useMemo(
    () =>
      facets
        ? buildMemoryHierarchyFromFacets(facets, groups, effectiveBotId)
        : buildMemoryHierarchy(fallbackActive, groups),
    [facets, groups, effectiveBotId, fallbackActive],
  )
  const topTags = useMemo(
    () => (facets ? facets.topTags : collectTopMemoryTags(fallbackActive)),
    [facets, fallbackActive],
  )

  // Keep right-pane selection valid whenever the visible server-paged list changes
  useEffect(() => {
    if (viewMode !== 'columns') return
    if (pinnedDetailEntry && selectedId === pinnedDetailEntry.id) return
    if (listEntries.length === 0) {
      setSelectedId(null)
      return
    }
    if (!selectedId || !listEntries.some((e) => e.id === selectedId)) {
      setSelectedId(listEntries[0]!.id)
    }
  }, [viewMode, listEntries, selectedId, pinnedDetailEntry])

  const revealEntry = useCallback(
    (entryId: string) => {
      const applyTarget = (target: MemoryEntry) => {
        setPinnedDetailEntry(target)
        setNav(target.status === 'active' ? { kind: 'all' } : { kind: 'history' })
        setHistoryFilter('all')
        setQuery('')
        setSelectedId(target.id)
        if (viewMode === 'graph' && !scopedGraphEntries.some((e) => e.id === target.id)) {
          setViewMode('columns')
          setGraphSelectedId(null)
        } else {
          setGraphSelectedId(target.id)
        }
        window.requestAnimationFrame(() => {
          document
            .getElementById(`fb-mem-card-${target.id}`)
            ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        })
      }

      const local = entriesById.get(entryId)
      if (local) {
        applyTarget(local)
        return
      }
      void fetchEntryById(entryId).then((fetched) => {
        if (!fetched) {
          onToast(`未找到记忆 ${entryId}（可能已被删除）`, false)
          return
        }
        applyTarget(fetched)
      })
    },
    [entriesById, fetchEntryById, onToast, viewMode, scopedGraphEntries],
  )

  useEffect(() => {
    if (!focusEntryId) return
    revealEntry(focusEntryId)
    onFocusHandled?.()
  }, [focusEntryId, revealEntry, onFocusHandled])

  const handleBotChange = (nextBotId: string) => {
    onSelectedBotIdChange(nextBotId)
    setQuery('')
    setGraphSelectedId(null)
    setPinnedDetailEntry(null)
    setNav((prev) => (prev.kind === 'history' ? prev : { kind: 'all' }))
  }

  const runMutation = async (entryId: string, task: () => Promise<unknown>, successText: string) => {
    setMutatingId(entryId)
    try {
      await task()
      setPinnedDetailEntry((prev) => (prev?.id === entryId ? null : prev))
      onToast(successText, true)
      await Promise.all([refreshActiveView(true), onDataChanged()])
    } catch (err) {
      onToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, false)
    } finally {
      setMutatingId(null)
    }
  }

  const readerActions: MemoryReaderActions = {
    onTogglePin: (entry) =>
      void runMutation(
        entry.id,
        () => bridgeApi.updateMemory(entry.id, { pinned: !entry.pinned }),
        entry.pinned ? '已取消核心置顶' : '已置顶到核心记忆',
      ),
    onEdit: (entry) => onOpenDialog({ mode: 'edit', entry }),
    onSupersede: (entry) => onOpenDialog({ mode: 'supersede', entry }),
    onArchive: (entry) =>
      void runMutation(
        entry.id,
        () => bridgeApi.archiveMemory(entry.id, '控制台手动归档'),
        '已移入历史演进',
      ),
    onRestore: (entry) =>
      void runMutation(
        entry.id,
        () => bridgeApi.updateMemory(entry.id, { status: 'active' }),
        '已恢复为有效记忆',
      ),
    onDelete: (entry) =>
      onConfirm({
        title: `永久删除记忆「${entry.title}」？`,
        description:
          '永久删除后无法恢复，且会同步更新 MEMORY.md 只读镜像。如仅需停用建议使用「归档」。',
        confirmLabel: '永久删除',
        run: () => runMutation(entry.id, () => bridgeApi.deleteMemory(entry.id), '已永久删除该记忆'),
      }),
    onCopy: (text, notice) => {
      void navigator.clipboard
        ?.writeText(text)
        .then(() => onToast(notice, true))
        .catch(() => onToast('复制失败，请手动选中复制', false))
    },
    onSelectTag: (tag) => {
      if (viewMode === 'graph') {
        setQuery(`#${tag}`)
        setGraphSelectedId(null)
        return
      }
      setQuery('')
      setNav((prev) =>
        isSameMemoryNav(prev, { kind: 'tag', tag }) ? { kind: 'all' } : { kind: 'tag', tag },
      )
    },
    onJumpToEntry: revealEntry,
    onOpenSession: (sessionId) =>
      setPreviewTarget({
        sessionId,
        eyebrow: '记忆来源会话',
        title: '来源会话预览',
      }),
  }

  const openCreate = () =>
    onOpenDialog({
      mode: 'create',
      ...(singleScopedBotId ? { defaultBotId: singleScopedBotId } : {}),
    })

  if (loadError) {
    return <div className="fb-card fb-empty">加载记忆库失败：{loadError}</div>
  }
  if (bots.length === 0) {
    return (
      <div className="fb-card fb-empty">
        还没有数字伙伴，请先在「控制台 → 数字伙伴」中接入后再管理记忆库
      </div>
    )
  }

  const selectedEntry = selectedId
    ? (listEntries.find((e) => e.id === selectedId) ??
      (pinnedDetailEntry?.id === selectedId ? pinnedDetailEntry : null))
    : null
  const resolveEntryLineage = (entry: MemoryEntry | null) => {
    if (!entry) return { predecessors: [] as readonly MemoryEntry[], replacementEntry: undefined as MemoryEntry | undefined }
    const fromServer = lineage?.entryId === entry.id ? lineage : null
    const predecessors =
      fromServer !== null
        ? fromServer.predecessors
        : findSupersededPredecessors(entry.id, [...scopedGraphEntries, ...listEntries])
    const replacementEntry =
      fromServer?.replacementEntry ??
      (entry.supersededBy ? entriesById.get(entry.supersededBy) : undefined)
    return { predecessors, replacementEntry }
  }
  const { predecessors, replacementEntry } = resolveEntryLineage(selectedEntry)

  const handleSwitchViewMode = (next: MemoryViewMode) => {
    setViewMode(next)
    setPreviewTarget(null)
    if (next === 'columns' && graphSelectedId) {
      const target = entriesById.get(graphSelectedId)
      if (target) {
        setPinnedDetailEntry(target)
        setNav(target.status === 'active' ? { kind: 'all' } : { kind: 'history' })
        setSelectedId(target.id)
      }
    } else if (next === 'graph' && selectedId) {
      setGraphSelectedId(selectedId)
    }
  }

  return (
    <div className="fb-mem-shell">
      <div className="fb-view-bar">
        <CountSegmentedSwitch<MemoryViewMode>
          label="记忆库视图模式"
          value={viewMode}
          options={[
            { value: 'graph', label: '关系图谱', count: totalMemoryCount },
            { value: 'columns', label: '列表阅读' },
          ]}
          onChange={handleSwitchViewMode}
        />

        <div className="fb-view-bar-right">
          {viewMode === 'graph' && (
            <>
              {bots.length > 1 && (
                <SelectMenu
                  size="sm"
                  align="end"
                  value={effectiveBotId}
                  options={[
                    { value: '', label: '全部数字伙伴' },
                    ...bots.map((b) => ({ value: b.id, label: b.name })),
                  ]}
                  onChange={handleBotChange}
                />
              )}
              <div className="fb-mem-col-search fb-mem-graph-search">
                <IconSearchOutlineRegular size={14} className="fb-mem-search-icon" />
                <input
                  type="text"
                  aria-label="筛选图谱节点或标签"
                  placeholder="筛选节点或 #标签…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="fb-mem-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setQuery('')}
                  >
                    <IconCloseOutlineRegular size={12} />
                  </button>
                )}
              </div>
              <span className="fb-mem-bar-divider" aria-hidden="true" />
            </>
          )}

          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'dreaming'}
            className="fb-mem-dream-tab"
            onClick={() => handleSwitchViewMode('dreaming')}
          >
            <IconClockOutlineRegular size={14} className="fb-mem-dream-tab-icon" />
            <span>Dreaming 记录</span>
            <span className="fb-tab-count">{scopedDreamSessions.length}</span>
          </button>
        </div>
      </div>

      <div className="fb-mem-frame">
        {viewMode === 'graph' ? (
          <MemoryGraphView
            key={targetGraphBotKey}
            entries={scopedGraphEntries}
            semanticEdges={scopedGraphSemanticEdges}
            totalMemoryCount={totalMemoryCount}
            botsById={botsById}
            groups={groups}
            query={query}
            selectedEntryId={graphSelectedId}
            loading={graphLoading}
            onSelectEntryId={(id) => {
              setGraphSelectedId(id)
              if (id) setSelectedId(id)
            }}
            onCreate={openCreate}
            renderDrawerReader={(entry, linkedItems) => {
              const drawerLineage = resolveEntryLineage(entry)
              return (
                <MemoryReaderColumn
                  entry={entry}
                  bot={botsById.get(entry.botId)}
                  groups={groups}
                  replacementEntry={drawerLineage.replacementEntry}
                  predecessors={drawerLineage.predecessors}
                  markdownPath={markdownPath}
                  mutating={mutatingId === entry.id}
                  actions={readerActions}
                  onCreate={openCreate}
                  hasAnyEntries={totalMemoryCount > 0}
                  compact
                  linkedItems={linkedItems}
                  extraTool={
                    <button
                      type="button"
                      className="fb-mem-tool-btn"
                      title="在列表阅读模式中精读此记忆"
                      onClick={() => handleSwitchViewMode('columns')}
                    >
                      列表打开
                    </button>
                  }
                  onCloseDrawer={() => setGraphSelectedId(null)}
                />
              )
            }}
          />
        ) : viewMode === 'dreaming' ? (
          <MemoryDreamingView
            bots={bots}
            botsById={botsById}
            dreamSessions={dreamSessions}
            effectiveBotId={effectiveBotId}
            onBotIdChange={handleBotChange}
            runtimes={runtimes}
            models={models}
            activePreviewSessionId={previewTarget?.sessionId ?? null}
            onPreviewSession={setPreviewTarget}
            {...(onOpenSession ? { onOpenFullSession: onOpenSession } : {})}
            {...(onDeleteDreamSession ? { onDeleteDreamSession } : {})}
            onToast={onToast}
          />
        ) : (
          <div className="fb-mem-workspace">
            <MemoryNavColumn
              bots={bots}
              effectiveBotId={effectiveBotId}
              onBotIdChange={handleBotChange}
              nav={nav}
              onSelectNav={(next) => {
                setPinnedDetailEntry(null)
                setNav(next)
                if (next.kind === 'history') setHistoryFilter('all')
              }}
              activeCount={activeCount}
              pinnedCount={pinnedCount}
              historyCount={historyCount}
              typeCounts={typeCounts}
              hierarchy={hierarchy}
              topTags={topTags}
            />

            <MemoryListColumn
              heading={resolveNavHeading(nav, groups)}
              nav={nav}
              entries={listEntries}
              totalCount={listTotal}
              hasMore={hasMore}
              loadingMore={loadingMore}
              onLoadMore={() => void loadMoreList()}
              selectedId={selectedEntry?.id ?? null}
              onSelectId={(id) => {
                setPinnedDetailEntry(null)
                setSelectedId(id)
              }}
              query={query}
              onQueryChange={setQuery}
              sortBy={sortBy}
              onSortByChange={setSortBy}
              historyFilter={historyFilter}
              onHistoryFilterChange={setHistoryFilter}
              historyCounts={{
                total: historyCount,
                superseded: historyStatusCounts.superseded,
                archived: historyStatusCounts.archived,
              }}
              botsById={botsById}
              showBotName={bots.length > 1 && !effectiveBotId}
              groups={groups}
              loading={listLoading}
              hasActiveTotal={activeCount > 0}
              onClearToAll={() => {
                setPinnedDetailEntry(null)
                setQuery('')
                setHistoryFilter('all')
                setNav({ kind: 'all' })
              }}
              onCreate={openCreate}
            />

            <MemoryReaderColumn
              entry={selectedEntry}
              bot={selectedEntry ? botsById.get(selectedEntry.botId) : undefined}
              groups={groups}
              replacementEntry={replacementEntry}
              predecessors={predecessors}
              markdownPath={markdownPath}
              mutating={Boolean(selectedEntry && mutatingId === selectedEntry.id)}
              actions={readerActions}
              onCreate={openCreate}
              hasAnyEntries={totalMemoryCount > 0}
              extraTool={
                selectedEntry ? (
                  <button
                    type="button"
                    className="fb-mem-tool-btn"
                    title="切换到关系图谱并定位此记忆"
                    onClick={() => {
                      setGraphSelectedId(selectedEntry.id)
                      setViewMode('graph')
                    }}
                  >
                    图谱定位
                  </button>
                ) : undefined
              }
            />
          </div>
        )}
      </div>

      <SessionPreviewDrawer
        target={previewTarget}
        runtimes={runtimes}
        models={models}
        onClose={() => setPreviewTarget(null)}
        onSelectSessionId={(nextSessionId) =>
          setPreviewTarget((prev) => (prev ? { ...prev, sessionId: nextSessionId } : prev))
        }
        {...(onOpenSession ? { onOpenFullSession: onOpenSession } : {})}
        onToast={onToast}
      />
    </div>
  )
}
