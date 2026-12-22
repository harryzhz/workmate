import { WORKMATE_FAVICON_DATA_URI } from '@workmate/brand'
import type { TopicStatus } from '@workmate/channel-lark'

export interface PublicTopicBoardItem {
  readonly topicAnchor: string
  readonly title: string
  readonly status: TopicStatus
  readonly ownerName?: string
  readonly actorName?: string
  readonly turnCount: number
  readonly updatedAtMs: number
  readonly createdAtMs: number
  readonly closedAtMs?: number
  readonly summaryText?: string
  readonly threadUrl?: string
  readonly sessionUrl?: string
}

export interface PublicTopicBoardPayload {
  readonly ok: true
  readonly chatId: string
  readonly chatName: string
  readonly counts: {
    readonly active: number
    readonly waiting: number
    readonly done: number
  }
  readonly totalMatched: number
  readonly pages?: Partial<Record<TopicStatus, number>>
  readonly pageSize?: number
  readonly items: readonly PublicTopicBoardItem[]
  readonly lastSyncedAtMs?: number
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function serializeSafeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

// This document runs without the console theme. Reuse the board palette as the
// standalone defaults for the same semantic roles in both color schemes.
const BOARD_PAGE_STYLES = `
:root {
  color-scheme: light dark;
  --dsw-alias-bg-base: light-dark(#f7f8fa, #111318);
  --dsw-alias-bg-surface: light-dark(#ffffff, #191c24);
  --dsw-alias-label-primary: light-dark(#14171f, #f3f5f8);
  --dsw-alias-label-secondary: light-dark(#475467, #c2c9d6);
  --dsw-alias-label-tertiary: light-dark(#667085, #98a2b3);
  --dsw-alias-border-l2: light-dark(#e5e7eb, #2a2f3d);
  --dsw-alias-state-info-primary: light-dark(#2563eb, #60a5fa);
  --dsw-alias-state-warn-primary: light-dark(#d97706, #fbbf24);
  --dsw-alias-state-success-primary: light-dark(#15803d, #4ade80);
  --paper: var(--dsw-alias-bg-surface);
  --ink: var(--dsw-alias-label-primary);
  --secondary: var(--dsw-alias-label-secondary);
  --muted: var(--dsw-alias-label-tertiary);
  --line: var(--dsw-alias-border-l2);
  --blue: var(--dsw-alias-state-info-primary);
  --amber: var(--dsw-alias-state-warn-primary);
  --green: var(--dsw-alias-state-success-primary);
  --fog: color-mix(in srgb, var(--blue) 1.5%, var(--dsw-alias-bg-base));
  --pad: clamp(22px, 3vw, 48px);
  --gap: clamp(16px, 1.6vw, 28px);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  color: var(--ink);
  background: var(--fog);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
h1, h2, p { margin: 0; }
button, input { color: inherit; font: inherit; }
button, a { -webkit-tap-highlight-color: transparent; }
a { text-decoration: none; color: inherit; }
button { border: none; background: none; padding: 0; cursor: pointer; }
button:disabled { opacity: .38; cursor: default; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
.bar, .brand, .tools, .search, .refresh, .heading, .meta, .owner, .pager, .tab {
  display: flex; align-items: center;
}
.bar {
  min-height: 74px; gap: 20px; background: var(--paper); border-bottom: 1px solid var(--line);
  padding: 16px var(--pad);
}
.brand { flex-shrink: 0; gap: 9px; font-size: 17px; font-weight: 650; letter-spacing: -.5px; }
.brand img { display: block; border-radius: 7px; }
.bar h1 {
  font-weight: 600; font-size: 17px; padding-left: 20px; border-left: 1px solid var(--line);
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis; line-height: 22px;
}
.tools { margin-left: auto; flex-shrink: 0; gap: 10px; }
.search, .refresh {
  gap: 9px; height: 36px; padding: 0 12px; font-size: 13px;
  border: 1px solid var(--line); border-radius: 9px; color: var(--secondary);
}
.search { width: clamp(190px, 21vw, 330px); color: var(--muted); background: var(--dsw-alias-bg-base); }
.search::before {
  content: ''; flex: 0 0 16px; height: 16px;
  background: radial-gradient(circle at 42% 42%, transparent 4.35px, currentColor 4.8px 5.8px, transparent 6.3px),
    linear-gradient(45deg, transparent 37%, currentColor 40% 59%, transparent 62%) right 1px bottom 1px / 5px 5px no-repeat;
}
.search:focus-within { border-color: var(--blue); box-shadow: 0 0 0 3px color-mix(in srgb, var(--blue) 10%, transparent); }
.search input { border: 0; padding: 0; outline: none; flex: 1; min-width: 0; background: transparent; color: var(--ink); }
.search input::placeholder { color: var(--muted); }
.refresh { font-weight: 500; white-space: nowrap; }
.refresh:hover, .pager button:enabled:hover { background: var(--fog); color: var(--ink); }
.refresh span { font: 21px/1 system-ui; }
.refresh[aria-busy=true] span { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .refresh[aria-busy=true] span { animation: none; } }
.board { padding: 24px var(--pad) 40px; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--gap); }
.column { min-width: 0; }
.active { --tone: var(--blue); }
.waiting { --tone: var(--amber); }
.done { --tone: var(--green); }
.heading { min-height: 32px; margin: 0 2px 14px; gap: 9px; }
.heading h2 { font-size: 15px; font-weight: 600; }
.status { position: relative; width: 16px; height: 16px; border-radius: 50%; color: var(--tone); flex: none; }
.active .status { border: 2px solid currentColor; }
.active .status::after { content: ''; position: absolute; inset: 2px; border-radius: 50%; background: linear-gradient(90deg, transparent 50%, currentColor 50%); }
.waiting .status, .done .status { background: currentColor; }
.waiting .status::after {
  content: ''; position: absolute; inset: 4px 5px; border-inline: 2px solid var(--paper);
}
.done .status::after {
  content: ''; position: absolute; left: 4px; top: 4px; width: 7px; height: 4px;
  transform: rotate(-45deg); border: solid var(--paper); border-width: 0 0 2px 2px;
}
.count {
  font-size: 12px; line-height: 21px; text-align: center; min-width: 23px; font-weight: 600;
  padding: 0 6px; border-radius: 6px; font-variant-numeric: tabular-nums;
  color: color-mix(in srgb, var(--tone) 78%, var(--ink)); background: color-mix(in srgb, var(--tone) 10%, transparent);
}
.pager { gap: 7px; margin-left: auto; color: var(--muted); font: 12px/1 system-ui; font-variant-numeric: tabular-nums; }
.pager button { width: 28px; height: 28px; font: 19px/1 system-ui; border-radius: 7px; color: var(--secondary); }
.card {
  position: relative; border-radius: 13px; padding: 17px 18px 15px; margin-bottom: 12px;
  border: 1px solid var(--line); background: var(--paper);
  box-shadow: 0 2px 4px color-mix(in srgb, var(--ink) 2.5%, transparent);
}
.card:has(.thread):hover, .card:focus-within { border-color: color-mix(in srgb, var(--blue) 42%, var(--line)); }
.title {
  font-weight: 550; font-size: 15px; line-height: 1.55; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden;
}
.done .title { color: var(--secondary); font-weight: 500; }
.thread { padding-right: 23px; }
.thread::before { content: ''; position: absolute; inset: 0; border-radius: 13px; }
.thread::after { content: '↗'; font: 15px/1.5 system-ui; position: absolute; top: 17px; right: 17px; color: var(--muted); opacity: .7; }
.thread:hover, .thread:hover::after, .session:hover { color: var(--blue); opacity: 1; }
.meta { margin-top: 18px; font-size: 12px; flex-wrap: wrap; gap: 8px; font-variant-numeric: tabular-nums; }
.owner { gap: 7px; min-width: 0; flex: 1; font-size: 13px; color: var(--secondary); }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.avatar {
  width: 23px; height: 23px; border-radius: 50%; display: grid; place-items: center;
  font: 600 11px/1 system-ui; flex: none; background: color-mix(in srgb, var(--avatar) 12%, var(--paper));
  color: color-mix(in srgb, var(--avatar) 75%, var(--ink));
}
time, .session { color: var(--muted); white-space: nowrap; }
.session { position: relative; padding-left: 10px; border-left: 1px solid var(--line); line-height: 1.1; }
.tabs { display: none; }
.empty { color: var(--muted); text-align: center; padding: 38px 10px; font-size: 13px; border: 1px dashed var(--line); border-radius: 13px; }
.message { grid-column: 1/-1; padding: 14vh 20px; text-align: center; color: var(--muted); }
.message strong, .message h1 { display: block; color: var(--ink); font-size: 18px; margin: 16px 0 6px; font-weight: 600; }
.message .reset { color: var(--blue); margin-top: 14px; font-size: 14px; }
.error:not(:empty) { margin: 16px var(--pad) 0; color: var(--secondary); }
.sr { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; white-space: nowrap; }
@media (max-width: 900px) {
  .card { padding: 14px; }
  .thread::after { top: 14px; right: 14px; }
  .meta { gap: 6px; }
  .owner { font-size: 12px; }
  .heading { gap: 6px; }
  .pager { gap: 2px; }
}
@media (max-width: 760px) {
  :root { --pad: 16px; }
  .bar { flex-wrap: wrap; gap: 14px; padding-block: 15px; }
  .brand { font-size: 15px; gap: 7px; }
  .brand img { width: 24px; height: 24px; }
  .bar h1 { flex: 1; min-width: 0; padding-left: 14px; font-size: 15px; }
  .tools, .search { flex: 1; min-width: 0; }
  .tools { flex-basis: 100%; }
  .tabs { display: flex; gap: 5px; padding: 15px var(--pad) 0; }
  .tab { flex: 1; justify-content: center; gap: 6px; height: 36px; font-weight: 500; color: var(--secondary); font-size: 13px; border-radius: 9px; }
  .tab[aria-pressed=true] { color: var(--ink); background: var(--paper); box-shadow: 0 0 0 1px var(--line); }
  .tab .count { padding: 0 4px; font-size: 11px; min-width: 17px; }
  .board { grid-template-columns: minmax(0, 1fr); padding-top: 15px; }
  .column:not(.selected) { display: none; }
  .heading:not(:has(.pager)) { display: none; }
  .heading { margin-bottom: 9px; }
  .heading h2, .heading .status, .heading .count { display: none; }
  .card { padding: 16px; margin-bottom: 10px; }
  .meta { margin-top: 15px; }
}
`

const BOARD_PAGE_CLIENT_SCRIPT = `
(() => {
  const byId = id => document.getElementById(id)
  const boot = JSON.parse(byId('board-bootstrap').textContent)
  const tabs = byId('status-tabs')
  const board = byId('topic-list')
  const search = byId('search-input')
  const refresh = byId('refresh-btn')
  const error = byId('board-err')
  const live = byId('board-sub')
  const labels = { active: '进行中', waiting: '待确认', done: '已完成' }
  const statuses = Object.keys(labels)
  let data = boot.initial
  let selected = statuses.find(s => data.counts[s]) || 'active'
  let query = ''
  let controller, debounce, pendingUrl
  let hidden = document.hidden

  function el(tag, cls, text) {
    const node = document.createElement(tag)
    node.className = cls
    if (text !== undefined) node.textContent = String(text)
    return node
  }

  function relativeTime(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return minutes + ' 分钟前'
    if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前'
    if (minutes < 43200) return Math.floor(minutes / 1440) + ' 天前'
    return new Date(ms).toLocaleDateString('zh-CN')
  }

  function link(cls, text, url) {
    const a = el('a', cls, text)
    a.href = url
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    return a
  }

  function card(item) {
    const row = el('article', 'card')
    const title = item.threadUrl ? link('title thread', item.title, item.threadUrl) : el('div', 'title', item.title)
    title.title = item.title
    title.id = 'topic-' + item.topicAnchor
    row.appendChild(title)
    const meta = el('div', 'meta')
    const owner = el('span', 'owner')
    const name = item.ownerName || '未分配'
    owner.title = '负责人 · ' + name
    const avatar = el('span', 'avatar', item.ownerName ? Array.from(name)[0].toUpperCase() : '–')
    const colors = ['var(--blue)', 'var(--green)', 'var(--amber)', 'color-mix(in srgb, var(--blue), var(--green))']
    avatar.style.setProperty('--avatar', colors[name.codePointAt(0) % colors.length])
    avatar.setAttribute('aria-hidden', 'true')
    owner.appendChild(avatar)
    owner.appendChild(el('span', 'name', name))
    meta.appendChild(owner)
    const time = el('time', '', relativeTime(item.updatedAtMs))
    time.dateTime = new Date(item.updatedAtMs).toISOString()
    time.title = '更新于 ' + new Date(item.updatedAtMs).toLocaleString('zh-CN')
    meta.appendChild(time)
    if (item.sessionUrl) {
      const session = link('session', '查看会话', item.sessionUrl)
      session.id = 'session-' + item.topicAnchor
      meta.appendChild(session)
    }
    row.appendChild(meta)
    return row
  }

  function pager(status, page, last) {
    const nav = el('div', 'pager')
    for (const direction of [-1, 1]) {
      const button = el('button', '', direction < 0 ? '‹' : '›')
      button.id = status + (direction < 0 ? '-prev' : '-next')
      button.type = 'button'
      button.setAttribute('aria-label', labels[status] + (direction < 0 ? '上一页' : '下一页'))
      button.disabled = page + direction < 1 || page + direction > last
      button.onclick = () => load({ ...data.pages, [status]: page + direction })
      nav.appendChild(button)
      if (direction < 0) nav.appendChild(el('span', '', page + ' / ' + last))
    }
    return nav
  }

  function select(status) {
    selected = status
    for (const key of statuses) {
      byId('filter-' + key).setAttribute('aria-pressed', String(status === key))
      const column = byId('column-' + key)
      if (column) column.className = 'column ' + key + (key === status ? ' selected' : '')
    }
  }

  const filters = statuses.map(status => {
    const button = el('button', 'tab ' + status)
    button.id = 'filter-' + status
    button.type = 'button'
    button.appendChild(el('span', '', labels[status]))
    const count = el('span', 'count')
    button.appendChild(count)
    button.onclick = () => select(status)
    tabs.appendChild(button)
    return count
  })

  function render() {
    const focus = document.activeElement
    const restore = board.contains(focus) && focus.id
    board.textContent = ''
    const total = data.totalMatched
    live.textContent = (query ? '匹配 ' : '共 ') + total + ' 项任务'
    statuses.forEach((status, i) => { filters[i].textContent = data.counts[status] })
    if (!total) {
      const empty = el('div', 'message')
      empty.appendChild(el('strong', '', query ? '没有匹配的任务' : '暂时没有任务'))
      empty.appendChild(el('p', '', query ? '试试其他标题或负责人。' : '群内有新话题后，任务会显示在这里。'))
      if (query) {
        const reset = el('button', 'reset', '清空搜索')
        reset.onclick = () => { search.value = ''; search.focus(); load({}) }
        empty.appendChild(reset)
      }
      board.appendChild(empty)
    } else {
      for (const status of statuses) {
        const column = el('section', 'column ' + status)
        column.id = 'column-' + status
        column.setAttribute('aria-label', labels[status])
        const head = el('div', 'heading')
        const n = data.counts[status]
        head.appendChild(el('span', 'status'))
        head.appendChild(el('h2', '', labels[status]))
        head.appendChild(el('span', 'count', n))
        if (n > data.pageSize) head.appendChild(pager(status, data.pages[status], Math.ceil(n / data.pageSize)))
        column.appendChild(head)
        for (const item of data.items) if (item.status === status) column.appendChild(card(item))
        if (!n) column.appendChild(el('p', 'empty', query ? '本列没有匹配的任务' : '暂无' + labels[status] + '任务'))
        board.appendChild(column)
      }
    }
    select(selected)
    if (restore) {
      const next = byId(restore)
      const target = next?.disabled ? next.parentElement.querySelector('button:enabled') : next
      ;(target || search).focus({ preventScroll: true })
    }
  }

  function busy(value) {
    refresh.setAttribute('aria-busy', String(value))
    board.setAttribute('aria-busy', String(value))
    if (value) live.textContent = '正在刷新任务'
  }

  async function load(pages = data.pages) {
    clearTimeout(debounce)
    const term = search.value.trim()
    if (term !== query) pages = {}
    const params = new URLSearchParams({ chat: boot.chatId, view: 'columns' })
    if (term) params.set('q', term)
    for (const status of statuses) if (pages[status] > 1) params.set(status + 'Page', pages[status])
    const url = boot.apiPath + '?' + params
    if (controller && pendingUrl === url) return
    controller?.abort()
    const request = new AbortController()
    pendingUrl = url
    controller = request
    const timeout = setTimeout(() => request.abort(), 15000)
    busy(true)
    error.textContent = ''
    try {
      const response = await fetch(url, {
        signal: request.signal, credentials: 'omit', cache: 'no-store',
        headers: { 'x-workmate-board-ticket': boot.ticket }
      })
      if (controller !== request) return
      if (response.status === 403 || response.status === 401) {
        board.textContent = ''
        tabs.hidden = true
        error.textContent = '看板链接已失效或已停用，请联系管理员重新挂载。'
        return
      }
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (controller !== request || request.signal.aborted) return
      if (!result.ok || result.chatId !== boot.chatId) throw new Error()
      if (query !== term && !result.counts[selected]) selected = statuses.find(s => result.counts[s]) || selected
      query = term
      data = result
      tabs.hidden = false
      render()
    } catch {
      if (controller !== request) return
      error.textContent = '暂时无法更新看板，请稍后刷新。'
      if (term !== query) {
        board.textContent = ''
        tabs.hidden = true
      }
    } finally {
      clearTimeout(timeout)
      if (controller === request) {
        controller = null
        busy(false)
        if (error.textContent) live.textContent = ''
      }
    }
  }

  search.addEventListener('input', () => {
    clearTimeout(debounce)
    controller?.abort()
    controller = null
    busy(true)
    debounce = setTimeout(() => load({}), 250)
  })
  refresh.addEventListener('click', () => load())
  document.addEventListener('visibilitychange', () => {
    if (hidden && !document.hidden && !controller) load()
    hidden = document.hidden
  })
  render()
})()
`

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)} · WorkMate</title>
  <link rel="icon" href="${WORKMATE_FAVICON_DATA_URI}">
  <style>${BOARD_PAGE_STYLES}</style>
</head>
<body>${body}</body>
</html>`
}

const brand = `<div class="brand"><img src="${WORKMATE_FAVICON_DATA_URI}" alt="" width="28" height="28">WorkMate</div>`

export function renderChatBoardErrorHtml(title: string, message: string): string {
  return page(title, `<header class="bar">${brand}</header>
    <main class="message"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
    <p>请联系管理员重新挂载群内的任务看板。</p></main>`)
}

export function renderChatBoardHtml(options: {
  readonly initialPayload: PublicTopicBoardPayload
  readonly apiPath: string
  readonly ticket: string
}): string {
  const { initialPayload: initial, apiPath, ticket } = options
  const bootstrap = serializeSafeInlineJson({ apiPath, chatId: initial.chatId, ticket, initial })
  const title = initial.chatName || '群聊任务看板'
  return page(title.endsWith('任务看板') ? title : title + ' · 任务看板', `
  <header class="bar">
    ${brand}
    <h1 title="${escapeHtml(title)}">${escapeHtml(title)}</h1>
    <div class="tools">
      <label class="search"><input id="search-input" aria-label="搜索任务或负责人" type="search" maxlength="120" autocomplete="off" placeholder="搜索任务或负责人"></label>
      <button id="refresh-btn" class="refresh" type="button"><span aria-hidden="true">↻</span>刷新</button>
    </div>
  </header>
  <nav class="tabs" id="status-tabs" aria-label="按状态查看任务"></nav>
  <div class="sr" id="board-sub" role="status"></div>
  <div class="error" id="board-err" role="alert"></div>
  <main id="topic-list" class="board" aria-label="只读任务看板"></main>
  <script id="board-bootstrap" type="application/json">${bootstrap}</script>
  <script>${BOARD_PAGE_CLIENT_SCRIPT}</script>`)
}
