import { useMemo, useState } from 'react'
import {
  IconCloseOutlineRegular,
  IconSearchOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GroupView } from '../types.js'
import { Avatar } from './fields.js'

export function ChatSearchPicker({
  groups,
  loading = false,
  values,
  onChange,
  placeholder = '输入群名称或 oc_xxx 搜索添加…',
}: {
  groups: readonly GroupView[]
  loading?: boolean
  values: readonly string[]
  onChange: (next: string[]) => void
  placeholder?: string
}) {
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)

  const byChatId = useMemo(() => {
    const map = new Map<string, GroupView>()
    for (const g of groups) {
      map.set(g.chatId, g)
    }
    return map
  }, [groups])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? groups.filter(
          (g) =>
            g.chatName.toLowerCase().includes(q) || g.chatId.toLowerCase().includes(q),
        )
      : groups
    return [...filtered].sort((a, b) => {
      if (a.config.enabled !== b.config.enabled) return a.config.enabled ? -1 : 1
      return (a.chatName || a.chatId).localeCompare(b.chatName || b.chatId, 'zh-Hans-CN')
    })
  }, [groups, query])

  const addChat = (chatId: string) => {
    const clean = chatId.trim()
    if (!clean || values.includes(clean)) return
    onChange([...values, clean])
    setQuery('')
  }

  const removeChat = (chatId: string) => {
    onChange(values.filter((id) => id !== chatId))
  }

  return (
    <>
      {values.length > 0 && (
        <div className="fb-chips">
          {values.map((chatId) => {
            const g = byChatId.get(chatId)
            const label = g?.chatName?.trim() || chatId
            return (
              <span key={chatId} className="fb-tag-chip" title={chatId}>
                <Avatar src={g?.avatar} name={label} kind="group" size="chip" />
                <span>{label}</span>
                <button
                  type="button"
                  aria-label={`移除 ${label}`}
                  onClick={() => removeChat(chatId)}
                >
                  <IconCloseOutlineRegular size={12} />
                </button>
              </span>
            )
          })}
        </div>
      )}

      <div className="fb-picker">
        <Input
          className="fb-search"
          icon={<IconSearchOutlineRegular size={16} />}
          placeholder={placeholder}
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={() => window.setTimeout(() => setFocused(false), 180)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && query.trim().startsWith('oc_')) {
              e.preventDefault()
              addChat(query.trim())
            }
          }}
          onChange={(e) => setQuery(e.target.value)}
        />
        {focused && (loading || candidates.length > 0 || query.trim().length > 0 || groups.length === 0) && (
          <div className="fb-picker-results">
            {loading ? (
              <div className="fb-row-desc" style={{ padding: '8px 10px' }}>
                正在加载群聊列表…
              </div>
            ) : candidates.length === 0 ? (
              <div className="fb-row-desc" style={{ padding: '8px 10px' }}>
                {query.trim().startsWith('oc_')
                  ? `按回车添加群聊 ${query.trim()}`
                  : groups.length === 0
                    ? '暂无已发现的群聊，可直接输入 oc_xxx 后回车添加'
                    : '未找到匹配的群聊'}
              </div>
            ) : (
              candidates.map((g) => {
                const already = values.includes(g.chatId)
                const label = g.chatName?.trim() || g.chatId
                return (
                  <button
                    key={g.chatId}
                    type="button"
                    className="fb-picker-item"
                    disabled={already}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => addChat(g.chatId)}
                  >
                    <Avatar src={g.avatar} name={label} kind="group" size="sm" />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13.5 }}>{label}</div>
                      <div className="fb-picker-meta">
                        {g.config.enabled ? '已启用' : '未启用'} · {g.chatId}
                      </div>
                    </div>
                    <span className="fb-picker-meta">{already ? '已添加' : '选择'}</span>
                  </button>
                )
              })
            )}
          </div>
        )}
      </div>
    </>
  )
}
