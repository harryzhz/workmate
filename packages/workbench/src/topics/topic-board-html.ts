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

export function renderChatBoardErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(title)} · WorkMate</title>
  <style>
    :root { color-scheme: light dark; --bg: #f6f7f9; --surface: #ffffff; --border: #e4e7ec; --fg: #181a1f; --muted: #667085; }
    @media (prefers-color-scheme: dark) { :root { --bg: #121418; --surface: #1b1e24; --border: #2c313c; --fg: #f2f4f7; --muted: #98a2b3; } }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; padding: 24px; }
    .box { max-width: 440px; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    p { margin: 0; color: var(--muted); }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`
}

const BOARD_PAGE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f7f8fa;
  --surface: #ffffff;
  --surface-hover: #f2f4f7;
  --border: #e5e7eb;
  --fg: #14171f;
  --fg-secondary: #475467;
  --fg-muted: #667085;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.10);
  --warn: #d97706;
  --warn-soft: rgba(217, 119, 6, 0.12);
  --ok: #15803d;
  --ok-soft: rgba(21, 128, 61, 0.12);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111318;
    --surface: #191c24;
    --surface-hover: #212530;
    --border: #2a2f3d;
    --fg: #f3f5f8;
    --fg-secondary: #c2c9d6;
    --fg-muted: #8b95a7;
    --accent: #60a5fa;
    --accent-soft: rgba(96, 165, 250, 0.16);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.16);
    --ok: #4ade80;
    --ok-soft: rgba(74, 222, 128, 0.16);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
}
.wrap {
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 20px clamp(16px, 3vw, 32px) 40px;
}
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.title-group h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.sub {
  margin-top: 2px;
  font-size: 12px;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}
.tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.tab {
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 15px;
  background: transparent;
  color: var(--fg-muted);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab:hover { background: var(--surface-hover); color: var(--fg); }
.tab.active { background: var(--surface-hover); color: var(--fg); font-weight: 500; }
.tab .cnt { color: var(--fg-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.right-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 240px;
  justify-content: flex-end;
}
.search {
  width: 100%;
  max-width: 300px;
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  font: inherit;
  font-size: 13px;
}
.search:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
.btn {
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.btn:hover { background: var(--surface-hover); }
.btn:disabled { opacity: 0.6; cursor: default; }
.list {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.row:last-child { border-bottom: 0; }
.row-main { min-width: 0; flex: 1; }
.row-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 500;
  color: var(--fg);
}
.row-title-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.badge {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 999px;
}
.badge.active { background: var(--accent-soft); color: var(--accent); }
.badge.waiting { background: var(--warn-soft); color: var(--warn); }
.badge.done { background: var(--ok-soft); color: var(--ok); }
.row-meta {
  margin-top: 3px;
  font-size: 12px;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  font-size: 12px;
}
.link {
  color: var(--accent);
  text-decoration: none;
  white-space: nowrap;
}
.link:hover { text-decoration: underline; }
.empty {
  padding: 36px 20px;
  text-align: center;
  color: var(--fg-muted);
  font-size: 13px;
}
.err {
  margin-bottom: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  display: none;
}
@media (max-width: 640px) {
  .row { flex-direction: column; align-items: flex-start; gap: 8px; }
  .right-tools { width: 100%; justify-content: stretch; }
  .search { max-width: none; }
}
`

const BOARD_PAGE_CLIENT_SCRIPT = `
    (function () {
      var boot = JSON.parse(document.getElementById('board-bootstrap').textContent || '{}');
      var state = {
        status: 'all',
        query: '',
        data: boot.initial,
        loading: false
      };
      var statusMeta = {
        active: { label: '进行中', cls: 'active' },
        waiting: { label: '待确认', cls: 'waiting' },
        done: { label: '已完成', cls: 'done' }
      };
      var tabsEl = document.getElementById('status-tabs');
      var listEl = document.getElementById('topic-list');
      var subEl = document.getElementById('board-sub');
      var errEl = document.getElementById('board-err');
      var searchEl = document.getElementById('search-input');
      var refreshBtn = document.getElementById('refresh-btn');

      function relTime(ts) {
        var diff = Math.max(0, Date.now() - Number(ts || 0));
        var mins = Math.floor(diff / 60000);
        if (mins < 1) return '刚刚';
        if (mins < 60) return mins + ' 分钟前';
        var hours = Math.floor(mins / 60);
        if (hours < 24) return hours + ' 小时前';
        var days = Math.floor(hours / 24);
        if (days < 30) return days + ' 天前';
        var d = new Date(ts);
        return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      }

      function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function render() {
        var d = state.data || { counts: { active: 0, waiting: 0, done: 0 }, items: [] };
        var c = d.counts || { active: 0, waiting: 0, done: 0 };
        var total = (c.active || 0) + (c.waiting || 0) + (c.done || 0);
        subEl.textContent = '只读任务看板 · 进行中 ' + c.active + ' · 待确认 ' + c.waiting + ' · 已完成 ' + c.done;

        tabsEl.textContent = '';
        var tabDefs = [
          { key: 'all', label: '全部', count: total },
          { key: 'active', label: '进行中', count: c.active || 0 },
          { key: 'waiting', label: '待确认', count: c.waiting || 0 },
          { key: 'done', label: '已完成', count: c.done || 0 }
        ];
        tabDefs.forEach(function (t) {
          var btn = el('button', 'tab' + (state.status === t.key ? ' active' : ''));
          btn.type = 'button';
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', state.status === t.key ? 'true' : 'false');
          btn.appendChild(el('span', '', t.label));
          btn.appendChild(el('span', 'cnt', String(t.count)));
          btn.onclick = function () {
            if (state.status === t.key) return;
            state.status = t.key;
            render();
            fetchLatest();
          };
          tabsEl.appendChild(btn);
        });

        listEl.textContent = '';
        var items = Array.isArray(d.items) ? d.items : [];
        if (items.length === 0) {
          listEl.appendChild(el('div', 'empty', state.query.trim() || state.status !== 'all' ? '没有匹配的话题记录' : '本群暂无话题任务记录'));
          return;
        }
        items.forEach(function (item) {
          var row = el('div', 'row');
          var main = el('div', 'row-main');
          var titleRow = el('div', 'row-title');
          var metaInfo = statusMeta[item.status] || statusMeta.active;
          var titleSpan = el('span', 'row-title-text', item.title || '未命名话题');
          titleSpan.title = item.title || '未命名话题';
          titleRow.appendChild(titleSpan);
          titleRow.appendChild(el('span', 'badge ' + metaInfo.cls, metaInfo.label));
          main.appendChild(titleRow);

          var metaBits = [];
          if (item.actorName || item.ownerName) metaBits.push(item.actorName || item.ownerName);
          if (item.turnCount > 0) metaBits.push(item.turnCount + ' 轮');
          metaBits.push(relTime(item.updatedAtMs));
          main.appendChild(el('div', 'row-meta', metaBits.join(' · ')));
          row.appendChild(main);

          var actions = el('div', 'row-actions');
          if (item.threadUrl) {
            var threadLink = el('a', 'link', '进入话题');
            threadLink.href = item.threadUrl;
            threadLink.target = '_blank';
            threadLink.rel = 'noopener noreferrer';
            actions.appendChild(threadLink);
          }
          if (item.sessionUrl) {
            var sessLink = el('a', 'link', '查看会话');
            sessLink.href = item.sessionUrl;
            sessLink.target = '_blank';
            sessLink.rel = 'noopener noreferrer';
            actions.appendChild(sessLink);
          }
          if (actions.childNodes.length > 0) row.appendChild(actions);
          listEl.appendChild(row);
        });
      }

      var searchTimer = null;
      var requestSeq = 0;
      var activeController = null;
      function fetchLatest() {
        var seq = ++requestSeq;
        if (activeController) {
          try { activeController.abort(); } catch (e) {}
          activeController = null;
        }
        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        activeController = controller;
        state.loading = true;
        refreshBtn.disabled = true;
        errEl.style.display = 'none';
        var params = new URLSearchParams();
        params.set('chat', boot.chatId);
        params.set('ticket', boot.ticket);
        if (state.status !== 'all') params.set('status', state.status);
        if (state.query.trim()) params.set('q', state.query.trim());
        var fetchOpts = { credentials: 'omit' };
        if (controller) fetchOpts.signal = controller.signal;
        fetch(boot.apiPath + '?' + params.toString(), fetchOpts)
          .then(function (r) {
            return r.json().then(function (j) { return { ok: r.ok, json: j }; });
          })
          .then(function (res) {
            if (seq !== requestSeq) return;
            if (!res.ok || !res.json || res.json.ok === false) {
              throw new Error((res.json && res.json.error) || '加载失败');
            }
            state.data = res.json;
            render();
          })
          .catch(function (err) {
            if (seq !== requestSeq || (err && err.name === 'AbortError')) return;
            errEl.textContent = '刷新失败：' + (err && err.message ? err.message : '请稍后重试');
            errEl.style.display = 'block';
          })
          .finally(function () {
            if (seq !== requestSeq) return;
            activeController = null;
            state.loading = false;
            refreshBtn.disabled = false;
          });
      }

      searchEl.addEventListener('input', function () {
        state.query = searchEl.value || '';
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(fetchLatest, 250);
      });
      refreshBtn.addEventListener('click', fetchLatest);
      render();
    })();
`

/**
 * Renders the self-contained, zero-CDN, read-only group task board HTML page
 * served at `GET /workmate/chat-board?chat=<chatId>&ticket=<hmac>`.
 */
export function renderChatBoardHtml(options: {
  readonly initialPayload: PublicTopicBoardPayload
  readonly apiPath: string
  readonly ticket: string
}): string {
  const { initialPayload, apiPath, ticket } = options
  const bootstrapJson = serializeSafeInlineJson({
    apiPath,
    chatId: initialPayload.chatId,
    ticket,
    initial: initialPayload,
  })
  const pageTitle = initialPayload.chatName
    ? `${initialPayload.chatName} · 任务看板`
    : '本群任务看板'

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
  <main class="wrap">
    <header class="head">
      <div class="title-group">
        <h1 id="board-title">${escapeHtml(pageTitle)}</h1>
        <div class="sub" id="board-sub">只读视图</div>
      </div>
    </header>
    <div id="board-err" class="err" role="alert"></div>
    <section class="controls">
      <div class="tabs" id="status-tabs" role="tablist" aria-label="话题状态筛选"></div>
      <div class="right-tools">
        <input id="search-input" class="search" type="search" placeholder="搜索话题标题或参与成员" />
        <button id="refresh-btn" class="btn" type="button">刷新</button>
      </div>
    </section>
    <section id="topic-list" class="list" aria-live="polite"></section>
  </main>
  <script id="board-bootstrap" type="application/json">${bootstrapJson}</script>
  <script>${BOARD_PAGE_CLIENT_SCRIPT}</script>
</body>
</html>`
}
