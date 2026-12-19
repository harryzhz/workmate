/**
 * Compact human- and LLM-friendly plain-text formatters for high-frequency list
 * and observability CLI commands (`--compact`), reducing token overhead without
 * requiring shell `jq` / `python3` pipelines.
 */

function formatShortTime(ts) {
  if (ts === undefined || ts === null || ts === '') return '-'
  const date = typeof ts === 'number' ? new Date(ts) : new Date(String(ts))
  if (Number.isNaN(date.getTime())) return String(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function collapseInline(text, maxChars = 200) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean
}

export function formatSessionListCompact({
  sessions = [],
  dreamCount = 0,
  triageCount = 0,
  includeInternal = false,
  dreamSessions = [],
  triageSessions = [],
}) {
  const lines = []
  const internalHint = includeInternal
    ? `dream=${dreamCount}, triage=${triageCount}`
    : `已省略 dream=${dreamCount}, triage=${triageCount}（加 --include-internal 显示）`
  lines.push(`sessions=${sessions.length} (${internalHint})`)
  for (const b of sessions) {
    const sid = b.sessionId || '-'
    const botId = b.botId || '-'
    const chatName = collapseInline(b.chatName || b.chatId || '-', 40)
    const trigger = b.trigger || b.chatType || '-'
    const last = formatShortTime(b.lastActivityMs ?? b.updatedAtMs)
    const label = collapseInline(b.topicTitle || b.routeKey || '-', 60)
    lines.push(`${sid} | ${botId} | ${chatName} | ${trigger} | ${last} | ${label}`)
  }
  if (includeInternal && dreamSessions.length > 0) {
    lines.push(`--- dreamSessions (${dreamSessions.length}) ---`)
    for (const d of dreamSessions) {
      lines.push(
        `${d.sessionId || '-'} | ${d.botId || '-'} | ${d.status || '-'} | ${formatShortTime(d.startedAtMs ?? d.updatedAtMs)}`,
      )
    }
  }
  if (includeInternal && triageSessions.length > 0) {
    lines.push(`--- triageSessions (${triageSessions.length}) ---`)
    for (const t of triageSessions) {
      lines.push(
        `${t.sessionId || '-'} | ${t.botId || '-'} | ${collapseInline(t.chatName || t.chatId || '-', 40)} | ${formatShortTime(t.updatedAtMs)}`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}

export function formatHistoryCompact(data) {
  const messages = Array.isArray(data?.messages) ? data.messages : []
  const lines = [
    `history bot=${data?.botId || '-'} chat=${data?.chatId || '-'} thread=${data?.threadId || 'all'} count=${messages.length}`,
  ]
  for (const m of messages) {
    const ts = formatShortTime(m.createTimeMs)
    const sender = collapseInline(m.senderName || m.senderOpenId || m.senderType || 'unknown', 28)
    const tag = m.senderType === 'bot' ? 'bot' : 'user'
    const typeSuffix = m.msgType && m.msgType !== 'text' ? ` [${m.msgType}]` : ''
    const body = collapseInline(m.text || '(空)', 220)
    lines.push(`[${ts}] ${m.messageId || '-'} ${sender}(${tag})${typeSuffix}: ${body}`)
  }
  return `${lines.join('\n')}\n`
}

export function formatReminderListCompact(data) {
  const reminders = Array.isArray(data?.reminders) ? data.reminders : []
  const lines = [`reminders=${reminders.length}`]
  for (const r of reminders) {
    const mentions = Array.isArray(r.mentions)
      ? r.mentions.map((m) => `@${m.name || m.openId}`).join(',')
      : ''
    const botId = r.origin?.botId || '-'
    const chat = collapseInline(r.origin?.chatName || r.origin?.chatId || 'p2p', 32)
    const title = collapseInline(r.title || '-', 60)
    lines.push(
      `${r.id || '-'} | ${r.status || '-'} | ${formatShortTime(r.scheduledAt)} | ${botId} | ${chat} | ${title}${mentions ? ` | ${mentions}` : ''}`,
    )
  }
  return `${lines.join('\n')}\n`
}

export function formatMemoryListCompact(data) {
  const entries = Array.isArray(data?.entries) ? data.entries : []
  const total = typeof data?.total === 'number' ? data.total : entries.length
  const lines = [`memories=${entries.length}/${total}${data?.hasMore ? ' (hasMore)' : ''}`]
  for (const e of entries) {
    const pin = e.pinned ? '📌 ' : ''
    const scope = e.scopeId ? `${e.scope}:${e.scopeId}` : e.scope || '-'
    const title = collapseInline(e.title || '-', 80)
    const updated = formatShortTime(e.updatedAtMs ?? e.verifiedAtMs)
    lines.push(`${e.id || '-'} | [${e.type || '-'}/${scope}] | ${pin}${title} | ${updated}`)
  }
  return `${lines.join('\n')}\n`
}

function formatBytesShort(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '-'
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)}GB`
}

export function formatObservabilityCompact(data) {
  const win = data?.window || '-'
  const overview = data?.overview || {}
  const totals = overview.totals || {}
  const latency = overview.latency || data?.technical?.latency || {}
  const storage = data?.technical?.storage || {}
  const bots = Array.isArray(data?.byBot) ? data.byBot : []

  const lines = [`observability window=${win}`]
  const summaryParts = []
  if (totals.turns !== undefined) summaryParts.push(`turns=${totals.turns}`)
  if (totals.replies !== undefined) summaryParts.push(`replies=${totals.replies}`)
  if (totals.silenced !== undefined) summaryParts.push(`silenced=${totals.silenced}`)
  if (totals.errors !== undefined) summaryParts.push(`errors=${totals.errors}`)
  if (totals.totalTokens !== undefined) summaryParts.push(`tokens=${totals.totalTokens}`)
  if (summaryParts.length > 0) {
    lines.push(`totals: ${summaryParts.join(' | ')}`)
  }
  if (latency.p50Ms !== undefined || latency.p95Ms !== undefined) {
    lines.push(
      `latency: p50=${latency.p50Ms ?? '-'}ms | p95=${latency.p95Ms ?? '-'}ms${latency.queueWaitP95Ms !== undefined ? ` | queueWaitP95=${latency.queueWaitP95Ms}ms` : ''}`,
    )
  }
  if (storage.dbBytes !== undefined || storage.schemaVersion !== undefined) {
    lines.push(
      `storage: db=${formatBytesShort(storage.dbBytes)} wal=${formatBytesShort(storage.walBytes)} schema=v${storage.schemaVersion ?? '-'}`,
    )
  }
  if (bots.length > 0) {
    lines.push(`bots (${bots.length}):`)
    for (const b of bots.slice(0, 10)) {
      lines.push(
        `  ${b.botId || b.id || '-'} (${collapseInline(b.botName || b.name || '-', 24)}): turns=${b.turns ?? b.totalTurns ?? 0} err=${b.errors ?? 0} tokens=${b.totalTokens ?? 0}`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}
