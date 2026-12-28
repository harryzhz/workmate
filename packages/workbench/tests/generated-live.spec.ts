import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildLarkPostPayload, pageLinks, type InboundLarkMessage, type LarkBotTransport } from '@workmate/channel-lark'
import { describeLive, liveRequest, publicReply, readPage } from '@workmate/live'
import { BridgeDatabase } from '../src/storage/database.js'
import { legacyAnswer } from './legacy-live-fixture.js'
import { TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import { deliverLive } from '../src/live/delivery.js'
import { LiveService } from '../src/live/service.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'
import { liveReminder, routeLive } from '../src/live.js'

const program = `<button>前进</button><script>
  let position = 0
  document.querySelector("button").addEventListener("click", event => {
    position = (position + 1) % 7
    event.target.textContent = "位置 " + position
  })
</script>`
const raw = ['从起点开始。', '```workmate-page', program, '```'].join('\n')
const msg = { botId: 'bot', chatId: 'chat', chatType: 'group', messageId: 'source', larkAppId: 'app',
  senderType: 'user', senderOpenId: 'author' } as InboundLarkMessage
const bot = { id: 'bot', larkAppId: 'app', enabled: true, groupAccessMode: 'all_joined', experimental: { live: true } }
const receiptFor = (messageId: string) => [{ messageId, larkAppId: msg.larkAppId, chatId: msg.chatId }]
const footer = { bot: { replyFooterEnabled: false, replyFooterSignature: false, replyFooterModel: false,
  signature: '', dshSessionLinkInCard: true } }
let db: BridgeDatabase
afterEach(() => { vi.restoreAllMocks(); db?.close() })

async function setup(source = program) {
  db = new BridgeDatabase(':memory:')
  const getBot = vi.fn(() => bot)
  const store = { db, getBot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => ({ botId: 'bot', sessionId: 'session', chatId: 'chat' }),
    getManagedSession: () => undefined }
  const lifetime = new AbortController()
  const host = { store: store as never, signal: lifetime.signal,
    origin: () => 'https://example.org' }
  const service = new LiveService(host)
  const ready = (await service.prepare(msg, 'session', 5, source, 'reply'))!
  expect(ready.delivered(receiptFor('message'))).toBe(true)
  return { service, id: ready.entry.id, getBot, host, lifetime }
}

describe('published sandbox pages', () => {
  it('recognizes direct prefixes only and strips complete and truncated guest programs', () => {
    for (const s of ['/page 调一下', '   /page 试试', '交互页：试试', ' 交互演示：试试', '交互演示:试试']) {
      expect(liveRequest(s)).toBe('explicit')
    }
    for (const s of ['/live', '/live 调整', '/pages', '    /page 示例', '\n    /page', '\t/page',
      '> /page 示例', '讲讲 /page', '```\n/page 示例']) expect(liveRequest(s)).toBe('auto')
    expect(liveRequest('/page')).toBe('empty')
    const prompt = liveReminder(bot as never, 'session', 'mention', '/page 调一下')
    expect(prompt).toContain('必须生成')
    expect(prompt).toContain('打开交互页')
    expect(prompt).toContain('workmate-page')
    expect(prompt).not.toMatch(/workmate-live|workmate-history|JSX/)
    expect(prompt).not.toMatch(/<h3>|<details|打开 Live|\/live\b/)
    expect(readPage(raw)).toBe(program)
    expect(readPage(raw + '\n' + raw)).toBeUndefined()
    expect(readPage('````md\n' + raw + '\n````')).toBeUndefined()
    expect(readPage(raw.slice(0, -2))).toBeUndefined()
    expect(publicReply(raw.slice(0, -2))).toBe('从起点开始。')
    expect(publicReply(raw + '\n补充')).toBe('从起点开始。\n\n补充')
  })

  it('routes only explicit, authorized human requests into an independent non-silent turn', () => {
    const router = { enabled: true, coalesceQueuedMessages: true }
    const route = (text: string, trigger = 'mention', source = msg) => routeLive(bot as never, source, {
      userText: text, trigger, steerMode: 'auto', allowSilentEmptyReply: true, useCard: true, cotEnabled: true,
    } as never, router as never)
    for (const text of ['/page', '/page 调整', '交互演示：调一下']) {
      expect(route(text, 'active-thread')).toMatchObject({
        router: { enabled: false, coalesceQueuedMessages: false },
        decision: { steerMode: undefined, allowSilentEmptyReply: false, useCard: true, cotEnabled: true },
      })
    }
    expect(route('/page x', 'listener').router).toBe(router)
    expect(route('/page x', 'mention', { ...msg, senderType: 'bot' }).router).toBe(router)
    expect(route('> /page x').router).toBe(router)
    expect(route('/live x').router).toBe(router)
    expect(route('普通问题').router).toBe(router)
  })

  it('keeps the public conclusion separate and drops superseded/interrupted proposals', () => {
    const t = new TurnFinalReplyTracker()
    const emit = (text: string, interrupted = false) => t.onEvent({ type: 'assistant/message', seq: 4,
      data: { turn: 1, interrupted, message: { content: text.split('\n').map(line => ({ type: 'text', text: line })) } } } as never)
    emit(raw)
    expect(t.result()).toBe('从起点开始。')
    expect(t.liveProposal()).toEqual({ seq: 4, program })
    emit('普通回答')
    expect(t.liveProposal()).toBeUndefined()
    emit(raw, true)
    expect(t.liveProposal()).toBeUndefined()
  })

  it.each([
    ['``', '`workmate-page'], ['`', '``workmate-page'], ['`', '`', '`workmate-page'], ['``', '`workmate-pa', 'ge'],
  ])('protects a split page following a public code block in progress and final delivery %#', async (...header) => {
    const example = '公开结论\n```js\nconst n=1\n```'
    const parts = [example, ...header.slice(0, -1), header.at(-1) + '\n<div>privateSource</div>\n```']
    const content = parts.map(text => ({ type: 'text', text }))
    const progress = vi.fn()
    const tracker = new TurnFinalReplyTracker({ onIntermediate: progress })
    const emit = (seq: number, blocks: object[]) => tracker.onEvent({
      type: 'assistant/message', seq, data: { turn: 1, message: { content: blocks } },
    } as never)
    emit(5, [...content, { type: 'text', text: '公开补充' }, { type: 'tool-call' }])
    emit(6, content)
    await tracker.flush()
    expect(progress.mock.calls).toEqual([[example + '\n\n公开补充']])
    expect(tracker.result()).toBe(example)
    expect(tracker.hasPageOutput).toBe(true)
    expect(tracker.liveProposal()).toEqual({ seq: 6, issue: 'format' })

    const { service } = await setup()
    const prepare = vi.spyOn(service, 'prepare')
    for (const useCard of [false, true]) {
      const sendReply = vi.fn<LarkBotTransport['sendReply']>().mockResolvedValue(receiptFor('reply')[0]!)
      await deliverLive({ service, msg, session: 'session', proposal: tracker.liveProposal(), transport: { sendReply },
        signal: new AbortController().signal, cancelled: () => false, record: vi.fn(), warn: vi.fn(),
        empty: false, useCard, footer: { ...footer, sessionUrl: 'https://example.org/privateSession' },
        replyMode: 'reply', text: tracker.result() })
      expect(sendReply).toHaveBeenCalledOnce()
      const sent = sendReply.mock.calls[0]![0]
      const payload = JSON.stringify(useCard ? sent.card : sent.post)
      expect(payload).toContain('const n=1')
      expect(payload).toContain('公开结论')
      expect(payload).not.toMatch(/privateSource|workmate-page|打开交互页|privateSession/)
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  function deliverCandidate(service: LiveService, reply: string) {
    const tracker = new TurnFinalReplyTracker()
    tracker.onEvent({ type: 'assistant/message', seq: 9,
      data: { turn: 1, message: { content: reply.split('\n').map(text => ({ type: 'text', text })) } } } as never)
    const sendReply = vi.fn<LarkBotTransport['sendReply']>().mockResolvedValue(receiptFor('answer')[0]!)
    const warn = vi.fn()
    const deliver = () => deliverLive({
      service, msg, session: 'session', proposal: tracker.liveProposal(), transport: { sendReply },
      signal: new AbortController().signal, cancelled: () => false, record: vi.fn(), warn,
      empty: false, useCard: true, footer, replyMode: 'reply', text: tracker.result(),
    })
    return { sendReply, warn, deliver }
  }

  it.each([
    ['missing', '从起点开始。', '没有生成'],
    ['incomplete', raw.slice(0, -3), '生成不完整'],
    ['multiple', raw + '\n' + raw, '多个页面'],
    ['format', raw + '\n结论', '格式不正确'],
    ['oversize', raw.replace(program, '<p>' + '文'.repeat(17000) + '</p>'), '大小限制'],
    ['privacy', raw.replace(program, '<p>launchToken</p>' + program), '敏感信息'],
    ['syntax', raw.replace('let position = 0', 'let position = ;'), '代码有误'],
    ['unsafe', raw.replace('let position = 0', 'fetch("/")'), '安全检查'],
    ['empty', raw.replace(program, '<canvas></canvas>'), '没有可显示'],
    ['inactive', raw.replace(program, '<button>前进</button>'), '缺少有效操作'],
    ['empty', raw.replace(program, '<canvas></canvas><script>const c=document.querySelector("canvas");Number(c.width);c.onclick=()=>c.getContext("2d").fillRect(0,0,10,10)</script>'), '没有可显示'],
    ['inactive', raw.replace(program, '<button>前进</button><script>function run(){}document.querySelector("button").onclick=run</script>'), '缺少有效操作'],
    ['inactive', raw.replace(program, '<style>#other:checked+output{display:block}</style><input id="flag" type="checkbox"><output>详情</output>'), '缺少有效操作'],
    ['address', raw, '发布地址不可用'],
    ['disabled', raw, '未启用'],
    ['access', raw, '无法发布'],
  ])('keeps the body once and withholds the capability on %s', async (reason, reply, notice) => {
    const { service, host, getBot } = await setup()
    if (reason === 'address') host.origin = () => 'https://example.org/private-address'
    if (reason === 'disabled') getBot.mockReturnValue({ ...bot, experimental: { live: false } })
    if (reason === 'access') host.store.getBindingBySessionId = () => undefined
    const { sendReply, warn, deliver } = deliverCandidate(service, reply)
    const result = await deliver()
    expect(result.text).toContain('从起点开始。')
    expect(result.text).toContain(notice)
    expect(sendReply).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('（' + reason + '）'))
    const sent = JSON.stringify(sendReply.mock.calls)
    expect(sent).toContain(notice)
    expect(sent + JSON.stringify(warn.mock.calls)).not.toMatch(/请补充|重试|打开交互页|private-address|launchToken|<button>|<script>|workmate-page/)
    expect((await service.owner('session', 9, { op: 'read' })).page).toBeUndefined()
  })

  it('publishes the corrected page only on the final receipt and rechecks it on both read paths', async () => {
    const { service } = await setup()
    const candidate = raw.replace(program, '<style>/* chart */button{padding:1em}</style>' + program)
    const { deliver, sendReply } = deliverCandidate(service, candidate)
    sendReply.mockImplementationOnce(async () => {
      expect((await service.owner('session', 9, { op: 'read' })).page).toBeUndefined()
      return receiptFor('answer')[0]!
    })
    await deliver()
    expect(sendReply).toHaveBeenCalledOnce()
    const body = JSON.stringify(sendReply.mock.calls)
    expect(body.match(/打开交互页/g)).toHaveLength(1)
    const id = body.match(/workmate-live#([\w-]{32})/)![1]!
    const owner = await service.owner('session', 9, { op: 'read' })
    expect(owner.page?.html).toBe('<style>button{padding:1em}</style>' + program)
    expect(await service.sidebar({ id, op: 'read' })).toEqual(owner)
    service.revoke('bot', 'answer')
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
  })

  it.each(['rejected', 'unknown', 'access', 'storage'] as const)('distinguishes %s without repeating a final card', async mode => {
    const { service, getBot } = await setup()
    const { deliver, sendReply } = deliverCandidate(service, raw)
    sendReply.mockImplementationOnce(async options => {
      if (mode === 'rejected') options.onAttemptState?.('rejected')
      if (mode === 'unknown' || mode === 'rejected') throw Error('private failure')
      if (mode === 'access') getBot.mockReturnValue({ ...bot, enabled: false })
      if (mode === 'storage') db.prepare('PRAGMA query_only=ON').run()
      return receiptFor('answer')[0]!
    })
    const expected = { rejected: '渠道已拒绝', unknown: '回复未确认', access: '权限已失效', storage: '正文已送达' }
    await expect(deliver()).rejects.toThrow(expected[mode])
    expect(sendReply).toHaveBeenCalledOnce()
    expect((await service.owner('session', 9, { op: 'read' })).page).toBeUndefined()
  })

  it('keeps full text and sends one native link with no session, credentials or navigation parameters', () => {
    const id = 'a'.repeat(32)
    const { content } = buildLarkPostPayload('简短结论'.repeat(200), { page: { origin: 'https://example.org', id } }).zh_cn
    expect(content).toHaveLength(3)
    expect(content[1]).toEqual([{ tag: 'hr' }])
    expect(content[0]![0]).toEqual({ tag: 'md', text: '简短结论'.repeat(200) })
    const link = content[2]![0]!
    expect(link).toMatchObject({ tag: 'a', text: '打开交互页' })
    const target = new URL('href' in link ? link.href : '')
    expect(target.origin + target.pathname).toBe('https://applink.feishu.cn/client/web_url/open')
    expect(target.searchParams.get('mode')).toBe('sidebar-semi')
    expect(target.searchParams.get('url')).toBe('https://example.org/workmate-live#' + id)
    for (const origin of ['javascript:alert(1)', 'https://example.org/base', 'https://example.org/?secret=bad',
      'http://127.0.0.1', 'http://[::1]', 'http://localhost:9000', 'https://name@example.org']) {
      expect(() => pageLinks({ origin, id })).toThrow()
    }
  })

  it('stores a single validated page and returns only it or the lease after restart', async () => {
    const { service, id, host } = await setup()
    const stored = () => String(db.prepare('SELECT payload FROM live_answers WHERE id=?').get(id)!.payload)
    const original = stored()
    const { expires } = JSON.parse(original)
    expect(expires).toBeGreaterThan(Date.now())
    const page = { format: 'html-sandbox-v1', html: program, expires }
    expect(JSON.parse(original)).toMatchObject(page)
    expect(original).not.toMatch(/"program"|"tree"|"state"/)
    for (const active of [service, new LiveService(host)]) {
      const owner = (op: string) => active.owner('session', 5, { op })
      const sidebar = (op: string) => active.sidebar({ id, op })
      for (const read of [owner, sidebar]) {
        expect(await read('read')).toEqual({ page })
        expect(await read('check')).toEqual({ expires })
      }
      expect((await active.owner('different', 5, { op: 'read' })).unavailable).toBe(true)
      expect((await active.owner('session', 6, { op: 'check' })).unavailable).toBe(true)
      expect((await active.sidebar({ id: id.slice(1), op: 'read' })).unavailable).toBe(true)
    }
    expect(stored()).toBe(original)
  })

  it.each(['act', 'reset', 'submit', 'preview', 'share', 'unknown'])(
    'rejects the unsupported operation %s on either route without exposing or changing the page', async op => {
      const { service, id } = await setup()
      const before = await service.sidebar({ id, op: 'read' })
      const body = { op, action: 'next', value: 0, cursor: 'previous', html: '<button>替换</button>' }
      for (const result of [await service.sidebar({ ...body, id }), await service.owner('session', 5, body)]) {
        expect(result).toEqual({ error: expect.any(String) })
      }
      expect(await service.sidebar({ id, op: 'read' })).toEqual(before)
    })

  it.each(['expired', 'shutdown', 'app', 'disabled', 'recall'])(
    'rechecks authorization for reads and heartbeats after %s', async reason => {
      const { service, id, getBot, lifetime } = await setup()
      const { page } = await service.sidebar({ id, op: 'read' })
      expect(page).toBeDefined()
      if (reason === 'expired') vi.spyOn(Date, 'now').mockReturnValue(page!.expires)
      if (reason === 'shutdown') lifetime.abort()
      if (reason === 'app') getBot.mockReturnValue({ ...bot, larkAppId: 'another-app' })
      if (reason === 'disabled') getBot.mockReturnValue({ ...bot, enabled: false })
      if (reason === 'recall') service.revoke(bot.id, 'message')
      for (const op of ['read', 'check']) {
        const denied = { error: expect.any(String), unavailable: true }
        expect(await service.sidebar({ id, op })).toEqual(denied)
        expect(await service.owner('session', 5, { op })).toEqual(denied)
      }
    })

  it('rejects invalid or aborted proposals before issuing a capability and rechecks stored HTML on reads', async () => {
    const { service, id } = await setup()
    const unsafe = '<button>试试</button><script>fetch("/private")</script>'
    for (const invalid of [unsafe, '', 'function view(){return <button>旧版</button>}', '<iframe></iframe>']) {
      expect(await service.prepare(msg, 'session', 6, invalid, 'reply')).toBeUndefined()
    }
    expect(await service.prepare(msg, 'session', 6, program, 'reply', AbortSignal.abort())).toBeUndefined()
    expect(db.prepare('SELECT count(*) AS n FROM live_answers').get()?.n).toBe(1)
    db.prepare("UPDATE live_answers SET payload=json_set(payload, '$.html', ?) WHERE id=?").run(unsafe, id)
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
    expect((await service.owner('session', 5, { op: 'read' })).unavailable).toBe(true)
  })

  it('drops a late receipt after cancellation and refuses recalled sources', async () => {
    const { service, id } = await setup()
    const stop = new AbortController()
    const ready = (await service.prepare(msg, 'session', 6, program, 'reply', stop.signal))!
    stop.abort()
    expect(ready.delivered(receiptFor('late'))).toBe(false)
    expect((await service.sidebar({ id: ready.entry.id, op: 'read' })).unavailable).toBe(true)
    service.revoke(msg.botId, msg.messageId)
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
  })

  it.each([undefined, 'legacy-jsx'])(
    'reads a legacy snapshot with format %s without evaluating its program or changing the saved result', async format => {
      const { service, id, host } = await setup()
      const original = legacyAnswer(db, id, { format })
      const first = await service.sidebar({ id, op: 'read' })
      expect(first.snapshot?.tree).toMatchObject({ tag: 'button', children: ['第5题'], control: { disabled: true } })
      expect(first.snapshot?.summary).toBe('')
      expect(JSON.stringify(first)).not.toMatch(/function view|state|revision|私有摘要|program|session|html/)
      expect(await new LiveService(host).owner('session', 5, { op: 'read' })).toEqual(first)
      expect(await service.sidebar({ id, op: 'check' })).toEqual({ expires: first.expires })
      for (const op of ['act', 'reset']) {
        expect((await service.sidebar({ id, op, action: 'go' })).error).toBeTruthy()
        expect((await service.owner('session', 5, { op, action: 'go' })).error).toBeTruthy()
      }
      expect(db.prepare('SELECT payload FROM live_answers WHERE id=?').get(id)?.payload).toBe(original)
      service.revoke(bot.id, 'message')
      expect((await service.sidebar({ id, op: 'check' })).unavailable).toBe(true)
    })

  it('preserves saved legacy layout, paint and terminal results without restoring active styles or guest state', async () => {
    const { service, id } = await setup()
    const tone = '#' + '239aba'
    legacyAnswer(db, id, { tree: {
      tag: 'section', attrs: {}, style: { display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 },
      children: [
        { tag: 'svg', attrs: { viewBox: '0 0 100 100' }, style: {}, children: [
          { tag: 'circle', attrs: { fill: tone, opacity: 0.25, strokeDasharray: '4 3' }, children: [], style: {} },
        ] },
        { tag: 'div', attrs: {}, style: { display: 'none', gridTemplateColumns: 'repeat(999, 1fr)',
          backgroundColor: 'url(https://example.org)', color: 'var(--x)', position: 'fixed', padding: 1000 }, children: ['安全'] },
        { tag: 'metric', attrs: { label: '总长', value: 12, unit: '米' }, children: [] },
        { tag: 'swatch', attrs: { label: '标记 ' + tone, value: tone }, children: [] },
        { tag: 'bar', attrs: { label: '完成', value: 75 }, children: [] },
        { tag: 'input', attrs: {}, children: [], control: { id: 'range', kind: 'range', label: '距离 · 6',
          value: 6, min: 0, max: 10, step: 1, disabled: false } },
        { tag: 'button', attrs: {}, children: ['等分'], control: {
          id: 'pick', kind: 'button', selected: true, primary: true, disabled: false } },
      ],
    } })
    const { tree } = (await service.sidebar({ id, op: 'read' })).snapshot!
    expect(tree).toMatchObject({
      style: { display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 },
      children: expect.arrayContaining([
        expect.objectContaining({ style: {}, children: ['安全'] }),
        expect.objectContaining({ children: [expect.objectContaining({
          attrs: { fill: tone, opacity: 0.25, strokeDasharray: '4 3' },
        })] }),
        expect.objectContaining({ control: expect.objectContaining({ selected: true, primary: true, disabled: true }) }),
      ]),
    })
    const result = describeLive(tree)
    for (const text of ['总长 12米', '标记 ' + tone.toUpperCase(), '完成 75%', '距离 6', '已选 · 等分']) {
      expect(result).toContain(text)
    }
    expect(result.split(tone.toUpperCase())).toHaveLength(2)
  })

  it.each([
    { format: 'future-v2', html: program }, { format: null }, { format: 'html-sandbox-v1' },
    { tree: undefined }, { tree: { tag: 'script', attrs: {}, children: ['unsafe'] } },
    { tree: { tag: 'svg', attrs: { fill: 'url(https://example.org)' }, children: [] } },
    { tree: { tag: 'swatch', attrs: { value: 'url(https://example.org)' }, children: [] } },
    { session: 'not-this-session' }, { anchors: 'wrong type' },
  ])('fails closed on an unsupported or corrupt stored answer %#', async change => {
    const { service, id } = await setup()
    legacyAnswer(db, id, change)
    for (const op of ['read', 'check']) {
      expect((await service.sidebar({ id, op })).unavailable).toBe(true)
      expect((await service.owner('session', 5, { op })).unavailable).toBe(true)
    }
  })

  it('never reuses a cached legacy view when the stored format or snapshot is no longer readable', async () => {
    const { service, id } = await setup()
    legacyAnswer(db, id, { tree: { tag: 'metric', attrs: { label: '结果', value: 81 }, children: [] } })
    const read = () => service.sidebar({ id, op: 'read' })
    expect(describeLive((await read()).snapshot!.tree)).toBe('结果 81')
    db.prepare("UPDATE live_answers SET payload=json_set(payload, '$.format', 'future-v2') WHERE id=?").run(id)
    expect((await read()).unavailable).toBe(true)
    db.prepare('UPDATE live_answers SET payload=? WHERE id=?').run('{', id)
    expect((await read()).unavailable).toBe(true)
    expect((await service.owner('session', 5, { op: 'check' })).unavailable).toBe(true)
    expect(() => service.revoke(msg.botId, 'message')).not.toThrow()
  })

  it.each(['reply first', 'receipt first', 'source', 'other bot', 'normal'])(
    'checks recalls before binding a Live post and recording its receipt (%s)', async order => {
      const { service } = await setup()
      const registry = new TurnStateRegistry({
        liveAnswers: service, isDisposed: () => false, connections: { isActiveTransport: () => true },
        store: { listPendingTurns: () => [] },
      } as never)
      const started = Promise.withResolvers<void>()
      const receipt = Promise.withResolvers<{ messageId: string }>()
      const send = vi.fn<LarkBotTransport['sendReply']>(() => { started.resolve(); return receipt.promise })
      const transport = { sendReply: send }
      const record = vi.fn()
      const source = { ...msg, messageId: 'pending' }
      const result = deliverLive({ service, msg: source, session: 'session', proposal: { seq: 6, program },
        transport, signal: new AbortController().signal, cancelled: () => false, record, warn: vi.fn(),
        empty: false, useCard: false, footer, replyMode: 'reply', text: '测量' }).catch(error => error)
      await started.promise
      const post = send.mock.calls[0]![0].post as ReturnType<typeof buildLarkPostPayload>
      const link = post.zh_cn.content[2]![0]!
      const id = new URL(new URL('href' in link ? link.href : '').searchParams.get('url')!).hash.slice(1)
      const recall = (who: string, messageId: string) => registry.handleMessageRecalled(who,
        transport as unknown as LarkBotTransport, { messageId, chatId: msg.chatId } as never,
        { cancelMessage: () => false } as never)
      if (order === 'reply first') recall(bot.id, 'late')
      if (order === 'source') recall(bot.id, source.messageId)
      if (order === 'other bot') recall('other', 'late')
      receipt.resolve(receiptFor('late')[0]!)
      const ended = await result
      const retired = order === 'reply first' || order === 'source' || order === 'other bot'
      if (retired) expect(ended).toMatchObject({ retired: true })
      expect(record).toHaveBeenCalledTimes(retired ? 0 : 1)
      expect(send).toHaveBeenCalledOnce()
      if (order === 'receipt first') recall(bot.id, 'late')
      const visible = !retired && order !== 'receipt first'
      expect(registry.isMessageRecalled(bot.id, 'late')).toBe(order.includes('first'))
      expect(!!(await service.sidebar({ id, op: 'read' })).page).toBe(visible)
      expect(!!(await service.owner('session', 6, { op: 'read' })).page).toBe(visible)
    })
})
