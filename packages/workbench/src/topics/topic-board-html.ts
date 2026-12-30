import { TOPIC_STATUSES, topicStatusLabel, type TopicStatus } from '@workmate/channel-lark'
import type { ChatTopicStatusCounts } from '../storage/topic-repo.js'

export const BOARD_STATUSES = ['waiting', 'active', 'done'] as const satisfies readonly TopicStatus[]

// Deliberate allowlist shared by the initial HTML and subsequent requests.
// No interaction, actor, summary or internal topic/session data belongs here.
export interface PublicTopicBoardItem {
  readonly title: string
  readonly status: TopicStatus
  readonly ownerName?: string
  readonly turnCount: number
  readonly updatedAtMs: number
  readonly threadUrl?: string
  readonly sessionUrl?: string
}

export interface PublicTopicBoardPayload {
  readonly ok: true
  readonly chatId: string
  readonly chatName: string
  readonly counts: ChatTopicStatusCounts
  readonly totalMatched: number
  readonly limit: number
  readonly offsets: Readonly<Partial<Record<TopicStatus | 'list', number>>>
  readonly items: readonly PublicTopicBoardItem[]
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

// Like the isolated Live page, this document cannot load the authenticated host's CSS.
const PAGE_THEME = `
:root {
  color-scheme: light dark;
  --dsw-alias-bg-base: Canvas;
  --dsw-alias-label-primary: CanvasText;
  --dsw-alias-label-secondary: color-mix(in srgb, CanvasText 64%, Canvas);
  --dsw-alias-border-l2: color-mix(in srgb, CanvasText 14%, Canvas);
  --dsw-alias-interactive-bg-hover: color-mix(in srgb, CanvasText 6%, Canvas);
  --dsw-alias-state-business-primary: color-mix(in srgb, LinkText 68%, CanvasText);
  --dsw-alias-state-warn-primary: oklch(from var(--dsw-alias-state-business-primary) max(l, .65) .15 73);
  --dsw-alias-state-success-primary: oklch(from var(--dsw-alias-state-business-primary) max(l, .58) .14 153);
  --ink: var(--dsw-alias-label-primary);
  --muted: var(--dsw-alias-label-secondary);
  --line: var(--dsw-alias-border-l2);
  --paper: var(--dsw-alias-bg-base);
  --hover: var(--dsw-alias-interactive-bg-hover);
  --accent: var(--dsw-alias-state-business-primary);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  color: var(--ink);
  background: var(--paper);
  font: 14px/1.55 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  font-variant-numeric: tabular-nums;
}
h1, h2, p { margin: 0; }
h1 { font-size: 21px; font-weight: 560; }
`

export function renderChatBoardErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(title)} · WorkMate</title>
  <style>
    ${PAGE_THEME}
    body { min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    p { margin-top: 8px; color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`
}

const BOARD_PAGE_STYLES = `
${PAGE_THEME}
[hidden] { display: none !important; }
button, input {
  margin: 0; padding: 0; min-width: 0; font: inherit; color: inherit;
  border: 0; border-radius: 8px; background: transparent;
}
button { cursor: pointer; min-height: 34px; padding-inline: 12px; }
button:hover:not(:disabled), button[aria-pressed="true"] { background: var(--hover); color: var(--ink); }
button:disabled { opacity: .5; cursor: default; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
small, time, .empty, .meta, .tab, .pager, #refresh-btn { color: var(--muted); font-size: 13px; }
time, small, .state, .tab { white-space: nowrap; }
.fb-container { width: 100%; padding: 24px clamp(24px, 3vw, 48px) 36px; }
.line, .between, .tabs, .state, .pager { display: flex; align-items: center; gap: 8px; }
.between { justify-content: space-between; }
.scope { color: var(--muted); font-size: 12px; padding: 3px 8px; border-radius: 6px; background: var(--hover); }
.controls { margin: 14px 0 16px; flex-wrap: wrap; }
.segment { padding: 3px; border-radius: 10px; background: var(--hover); gap: 2px; }
.segment button { min-height: 32px; padding-inline: 16px; color: var(--muted); border: 1px solid transparent; }
.segment button[aria-pressed="true"] { background: var(--paper); border-color: var(--line); font-weight: 550; }
.tabs { flex-wrap: wrap; gap: 4px; }
.tab { border-radius: 16px; min-height: 28px; display: flex; align-items: center; gap: 5px; }
.search { width: 100%; padding: 0 12px; height: 38px; background: var(--hover); margin-bottom: 18px; }
.err { color: var(--muted); margin-bottom: 10px; }
.board { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(16px, 1.6vw, 28px); }
.column { min-width: 0; }
.column h2 { font-size: 15px; font-weight: 560; padding-inline: 3px; margin-bottom: 8px; min-height: 38px; }
.column h2 small { font-weight: 400; }
.state::before {
  content: ''; display: inline-block; box-sizing: border-box; width: 14px; height: 14px; flex: none;
  border: 1.6px solid currentColor; border-radius: 50%; color: var(--accent);
}
.state.waiting::before {
  color: var(--dsw-alias-state-warn-primary);
  background: linear-gradient(currentColor, currentColor) 50% 25% / 1.5px 40% no-repeat,
    linear-gradient(35deg, transparent 38%, currentColor 40% 60%, transparent 62%) 78% 70% / 45% 45% no-repeat;
}
.state.active::before {
  background: linear-gradient(to right, currentColor 50%, transparent 50%);
  box-shadow: inset 0 0 0 1.5px var(--paper);
}
.state.failed::before, .state.unverified::before {
  text-align: center; line-height: 11px; font-size: 11px; font-weight: 650;
}
.state.failed::before { content: '!'; color: var(--dsw-alias-state-warn-primary); }
.state.unverified::before { content: '?'; color: var(--muted); }
.state.done::before {
  content: '✓'; text-align: center; line-height: 14px; font-size: 11px; font-weight: 700;
  background: var(--dsw-alias-state-success-primary); color: var(--paper); border: none;
}
.card {
  width: 100%; text-align: left; display: flex; flex-direction: column; gap: 6px;
  padding: 15px 16px 13px; border: 1px solid var(--line); border-radius: 12px; margin-bottom: 12px;
}
.card .title { font-size: 15px; font-weight: 550; overflow-wrap: anywhere; }
.foot { margin-top: 10px; }
.foot, .foot time { color: var(--muted); font-size: 12px; }
.empty { padding: 24px 4px; text-align: center; }
.list { border: 1px solid var(--line); border-radius: 12px; }
.row, .thead {
  display: grid; align-items: center; width: 100%; text-align: left; min-height: 54px;
  grid-template-columns: minmax(0, 2.4fr) 100px minmax(0, 1fr) 88px 96px;
  gap: 12px; padding: 0 16px; border-radius: 0; border-bottom: 1px solid var(--line);
}
.thead { min-height: 40px; font-size: 12px; color: var(--muted); background: var(--hover); border-radius: 12px 12px 0 0; }
.row:last-child { border-bottom: none; border-radius: 0 0 12px 12px; }
.row .title, .meta { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.row .state, .turns { font-size: 13px; }
.row time, .thead span:last-child { text-align: right; }
.pager { justify-content: center; padding-block: 10px; }
dialog {
  margin: 0 0 0 auto; padding: 18px 26px; width: min(100%, 505px); height: 100%; max-height: 100%;
  max-width: 100%; border: 0; border-left: 1px solid var(--line); background: var(--paper); color: var(--ink);
  box-shadow: -8px 0 28px color-mix(in srgb, var(--ink) 10%, transparent); overflow-wrap: anywhere;
}
dialog::backdrop { background: color-mix(in srgb, var(--ink) 10%, transparent); }
body:has(dialog[open]) { overflow: hidden; }
#close-detail { font-size: 20px; }
#detail-body { margin-top: 22px; }
#detail-body h2 { margin: 14px 0 8px; font-size: 20px; font-weight: 560; }
#detail-body p { color: var(--muted); font-size: 13px; }
.links { margin: 28px 0; gap: 22px; }
.links a { color: var(--accent); text-decoration: none; }
.links a:hover { text-decoration: underline; }
@media (max-width: 760px) {
  .fb-container { padding: 16px; }
  .board { grid-template-columns: minmax(0, 1fr); }
  .tabs[data-view='list'] {
    display: grid; width: 100%; grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 2px;
  }
  .tab { justify-content: center; min-height: 38px; padding-inline: 5px; font-size: 12px; }
  button, .search, .segment button { min-height: 42px; }
  .thead { display: none; }
  .row { grid-template-columns: minmax(0, 1fr) auto; padding: 12px; gap: 6px 10px; }
  .row .title { white-space: normal; overflow-wrap: anywhere; }
  .row .turns { display: none; }
  .row:first-of-type { border-radius: 12px 12px 0 0; }
  dialog { width: 100%; padding: 16px 20px; }
}
@media (max-width: 385px) { #stamp { display: none; } }
`

const BOARD_PAGE_CLIENT_SCRIPT = `
(function () {
  const byId = id => document.getElementById(id);
  const boot = JSON.parse(byId('board-bootstrap').textContent);
  const labels = { all: '全部', ...boot.labels };
  const otherStatuses = Object.keys(boot.labels).filter(key => !boot.statuses.includes(key));
  const tasks = byId('topic-list'), tabs = byId('status-tabs'), input = byId('search-input');
  const dialog = byId('detail'), body = byId('detail-body');
  const refresh = byId('refresh-btn'), error = byId('board-err');
  let data = boot.initial, view = 'board', status = 'all';
  let searchTimer, controller;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function time(ts) {
    const date = new Date(ts), minutes = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    const display = minutes < 1 ? '刚刚' : minutes < 60 ? minutes + ' 分钟前' :
      minutes < 1440 ? Math.floor(minutes / 60) + ' 小时前' :
      date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    const node = el('time', '', display);
    node.title = date.toLocaleString('zh-CN');
    node.dateTime = date.toISOString();
    return node;
  }

  function state(key) {
    return el('span', 'state ' + key, labels[key]);
  }

  function showDetail(item) {
    body.textContent = '';
    const head = el('div', 'between');
    head.append(state(item.status), time(item.updatedAtMs));
    const meta = [data.chatName, item.ownerName, item.turnCount + ' 轮'].filter(Boolean);
    const links = el('div', 'line links');
    for (const [label, url] of [['查看原话题', item.threadUrl], ['查看会话', item.sessionUrl]]) {
      if (!url) continue;
      const link = el('a', '', label);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.append(link);
    }
    body.append(head, el('h2', '', item.title), el('p', '', meta.join(' · ')), links);
    dialog.showModal();
  }

  function task(item) {
    const button = el('button', view === 'board' ? 'card' : 'row');
    button.type = 'button';
    button.onclick = () => showDetail(item);
    const title = el('span', 'title', item.title);
    title.title = item.title;
    const owner = el('span', 'meta', item.ownerName || '—');
    owner.title = owner.textContent;
    const turns = el('span', 'turns', item.turnCount + ' 轮');
    if (view === 'board') {
      const foot = el('span', 'between foot');
      foot.append(turns, time(item.updatedAtMs));
      button.append(title, owner, foot);
    } else {
      button.append(title, state(item.status), owner, turns, time(item.updatedAtMs));
    }
    return button;
  }

  function page(parent, key, items, count) {
    if (!items.length) {
      const text = input.value.trim() || (key === 'list' && status !== 'all')
        ? '没有匹配的任务' : key === 'list' ? '本群暂无任务' : '暂无' + labels[key] + '任务';
      parent.append(el('p', 'empty', text));
      return;
    }
    for (const item of items) parent.append(task(item));
    const limit = data.limit, offset = data.offsets[key] || 0;
    if (count <= limit) return;
    const pager = el('div', 'pager');
    const go = (name, dir, disabled) => {
      const button = el('button', '', name);
      button.disabled = disabled;
      button.onclick = () => load({ ...data.offsets, [key]: offset + dir * limit });
      return button;
    };
    pager.append(go('上一页', -1, offset === 0),
      el('span', '', (1 + Math.floor(offset / limit)) + ' / ' + Math.ceil(count / limit)),
      go('下一页', 1, offset + limit >= count));
    parent.append(pager);
  }

  function controls() {
    byId('view-board').setAttribute('aria-pressed', String(view === 'board'));
    byId('view-list').setAttribute('aria-pressed', String(view === 'list'));
    const list = view === 'list';
    tabs.hidden = false;
    tabs.setAttribute('data-view', view);
    tabs.setAttribute('aria-label', list ? '列表状态筛选' : '查看其他任务');
    tabs.textContent = '';
    const keys = list ? ['all', ...boot.statuses, ...otherStatuses] : otherStatuses;
    for (const key of keys) {
      const selected = list && status === key;
      const button = el('button', 'tab' + (selected ? ' active' : ''));
      const count = key === 'all' ? Object.values(data.counts).reduce((a, b) => a + b, 0) : data.counts[key] ?? 0;
      button.setAttribute('aria-pressed', String(selected));
      button.append(el('span', '', labels[key]), el('small', '', count));
      button.onclick = () => {
        if (selected) return;
        view = 'list';
        status = key;
        controls();
        load();
      };
      tabs.append(button);
    }
  }

  function render() {
    controls();
    tasks.textContent = '';
    tasks.className = view;
    byId('stamp').textContent = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 更新';
    if (view === 'list') {
      const head = el('div', 'thead');
      for (const name of ['任务', '状态', '数字伙伴', '对话轮数', '最近更新']) head.append(el('span', '', name));
      tasks.append(head);
      page(tasks, 'list', data.items, data.totalMatched);
      return;
    }
    for (const key of boot.statuses) {
      const column = el('section', 'column');
      const heading = el('h2', 'line');
      heading.append(state(key), el('small', '', data.counts[key]));
      column.append(heading);
      page(column, key, data.items.filter(item => item.status === key), data.counts[key]);
      tasks.append(column);
    }
  }

  async function load(offsets = {}) {
    clearTimeout(searchTimer);
    if (controller) controller.abort();
    const current = new AbortController();
    controller = current;
    refresh.disabled = true;
    error.hidden = true;
    tasks.setAttribute('aria-busy', 'true');
    const params = new URLSearchParams({ chat: boot.initial.chatId, view });
    if (input.value.trim()) params.set('q', input.value.trim());
    if (view === 'list' && status !== 'all') params.set('status', status);
    for (const [key, offset] of Object.entries(offsets)) {
      params.set(key === 'list' ? 'offset' : key + 'Offset', String(offset));
    }
    try {
      const response = await fetch(boot.apiPath + '?' + params, {
        credentials: 'omit', redirect: 'error', signal: current.signal,
        headers: { 'x-workmate-board-ticket': boot.ticket }
      });
      if (current.signal.aborted) return;
      if (response.status === 403) {
        if (dialog.open) dialog.close();
        body.textContent = tasks.textContent = tabs.textContent = '';
        byId('stamp').textContent = '';
        error.textContent = '链接已失效或本群已关闭任务页，请从群顶栏重新打开。';
        error.hidden = false;
        return;
      }
      const result = await response.json();
      if (current.signal.aborted) return;
      if (!response.ok || !result.ok || result.chatId !== boot.initial.chatId) throw new Error('invalid response');
      data = result;
      render();
    } catch (err) {
      if (current.signal.aborted) return;
      tasks.textContent = '';
      error.textContent = '任务加载失败，请点击刷新重试。';
      error.hidden = false;
    } finally {
      if (controller === current) {
        controller = undefined;
        refresh.disabled = false;
        tasks.setAttribute('aria-busy', 'false');
      }
    }
  }

  for (const name of ['board', 'list']) {
    byId('view-' + name).onclick = () => {
      if (view === name) return;
      view = name;
      controls();
      load();
    };
  }
  input.addEventListener('input', () => {
    if (controller) controller.abort();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(load, 250);
  });
  refresh.onclick = () => load();
  byId('close-detail').onclick = () => dialog.close();
  dialog.onclick = event => {
    if (event.target === dialog && event.clientX < dialog.getBoundingClientRect().left) dialog.close();
  };
  render();
})();
`

/** A self-contained, read-only task page used by the group tab and existing signed links. */
export function renderChatBoardHtml(options: {
  readonly initialPayload: PublicTopicBoardPayload
  readonly apiPath: string
  readonly ticket: string
}): string {
  const { initialPayload, apiPath, ticket } = options
  const labels = Object.fromEntries(TOPIC_STATUSES.map(status => [status, topicStatusLabel(status)]))
  const bootstrapJson = serializeSafeInlineJson({ apiPath, ticket, labels, statuses: BOARD_STATUSES, initial: initialPayload })
  const pageTitle = initialPayload.chatName ? `${initialPayload.chatName} · 任务` : '本群任务'

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(pageTitle)} · WorkMate</title>
  <style>${BOARD_PAGE_STYLES}</style>
</head>
<body>
  <main class="fb-container">
    <header class="between">
      <div class="line"><h1>任务</h1><span class="scope">本群只读</span></div>
      <div class="line"><small id="stamp"></small><button type="button" id="refresh-btn">刷新</button></div>
    </header>
    <div class="between controls">
      <div class="line segment" role="group" aria-label="查看方式">
        <button type="button" id="view-board" aria-pressed="true">任务状态</button>
        <button type="button" id="view-list" aria-pressed="false">列表</button>
      </div>
      <div class="tabs" id="status-tabs" role="group" aria-label="列表状态筛选" hidden></div>
    </div>
    <input id="search-input" class="search" type="search" aria-label="搜索任务" placeholder="搜索本群任务" maxlength="200" />
    <div id="board-err" class="err" role="alert" hidden></div>
    <section id="topic-list" class="board" aria-live="polite"></section>
  </main>
  <dialog id="detail" aria-label="任务详情">
    <div class="between"><strong>任务详情</strong><button id="close-detail" type="button" aria-label="关闭详情">×</button></div>
    <article id="detail-body"></article>
  </dialog>
  <script id="board-bootstrap" type="application/json">${bootstrapJson}</script>
  <script>${BOARD_PAGE_CLIENT_SCRIPT}</script>
</body>
</html>`
}
