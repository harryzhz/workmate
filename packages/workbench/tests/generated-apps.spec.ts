import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildLarkPostPayload, appsLinks, type InboundLarkMessage, type LarkBotTransport } from '@workmate/channel-lark'
import { publicReply } from '@workmate/apps'
import { BridgeDatabase } from '../src/storage/database.js'
import { TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import { deliverApps } from '../src/apps/delivery.js'
import { AppsService } from '../src/apps/service.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'
import { appsReminder, routeApps } from '../src/apps.js'

const program = `<button>前进</button><script>
  let position = 0
  document.querySelector("button").addEventListener("click", event => {
    position = (position + 1) % 7
    event.target.textContent = "位置 " + position
  })
</script>`
const raw = ['从起点开始。', '```workmate-page', program, '```'].join('\n')
const msg = { botId: 'bot', chatId: 'chat', chatType: 'group', messageId: 'source', larkAppId: 'app',
  senderType: 'user', senderOpenId: 'author', msgType: 'text' } as InboundLarkMessage
const bot = { id: 'bot', larkAppId: 'app', enabled: true, groupAccessMode: 'all_joined', experimental: { apps: true } }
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
  const service = new AppsService(host)
  const ready = (await service.prepare(msg, 'session', 5, source, 'reply'))!
  expect(ready.delivered(receiptFor('message'))).toBe(true)
  return { service, id: ready.entry.id, getBot, host, lifetime }
}

describe('published sandbox pages', () => {
  it('routes only explicit, authorized human requests into an independent non-silent turn', () => {
    const router = { enabled: true, coalesceQueuedMessages: true }
    const route = (text: string, trigger = 'mention', source = msg) => routeApps(bot as never, source, {
      userText: text, trigger, steerMode: 'auto', allowSilentEmptyReply: true, useCard: true, cotEnabled: true,
    } as never, router as never)
    for (const text of ['/apps', '/apps 旋转', '交互演示：调一下']) {
      expect(route(text, 'active-thread')).toMatchObject({
        router: { enabled: false, coalesceQueuedMessages: false },
        decision: { steerMode: undefined, allowSilentEmptyReply: false, useCard: true, cotEnabled: false },
      })
    }
    expect(route('/apps x', 'listener').router).toBe(router)
    expect(route('/apps x', 'mention', { ...msg, senderType: 'bot' }).router).toBe(router)
    expect(route('> /apps x').router).toBe(router)
    expect(route('/live x').router).toBe(router)
    expect(route('普通问题').router).toBe(router)
  })

  it('keeps the public conclusion separate and drops superseded/interrupted proposals', () => {
    const t = new TurnFinalReplyTracker()
    const emit = (text: string, interrupted = false) => t.onEvent({ type: 'assistant/message', seq: 4,
      data: { turn: 1, interrupted, message: { content: text.split('\n').map(line => ({ type: 'text', text: line })) } } } as never)
    emit(raw)
    expect(t.result()).toBe('从起点开始。')
    expect(t.answerRef()).toEqual({ seq: 4, redacted: true })
    emit('普通回答')
    expect(t.answerRef()).toEqual({ seq: 4, redacted: false })
    emit(raw, true)
    expect(t.answerRef()).toEqual({ seq: 4, redacted: false })
  })

  it.each([
    ['``', '`workmate-page'], ['`', '``workmate-page'], ['`', '`', '`workmate-page'], ['``', '`workmate-pa', 'ge'],
  ])('protects a split apps following a public code block in progress and final delivery %#', async (...header) => {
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
    expect(tracker.hasAppsOutput).toBe(true)
    expect(tracker.answerRef()).toEqual({ seq: 6, redacted: true, usedTools: true })

    const { service } = await setup()
    const prepare = vi.spyOn(service, 'prepare')
    for (const useCard of [false, true]) {
      const sendReply = vi.fn<LarkBotTransport['sendReply']>().mockResolvedValue(receiptFor('reply')[0]!)
      await deliverApps({ service, msg, session: 'session', transport: { sendReply },
        signal: new AbortController().signal, cancelled: () => false, record: vi.fn(), warn: vi.fn(),
        empty: false, useCard, footer: { ...footer, sessionUrl: 'https://example.org/privateSession' },
        replyMode: 'reply', text: tracker.result() })
      expect(sendReply).toHaveBeenCalledOnce()
      const sent = sendReply.mock.calls[0]![0]
      const payload = JSON.stringify(useCard ? sent.card : sent.post)
      expect(payload).toContain('const n=1')
      expect(payload).toContain('公开结论')
      expect(payload).not.toMatch(/privateSource|workmate-page|打开 Apps|privateSession/)
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  function deliverCandidate(service: AppsService, reply: string) {
    const sendReply = vi.fn<LarkBotTransport['sendReply']>().mockResolvedValue(receiptFor('answer')[0]!)
    const warn = vi.fn()
    const deliver = () => deliverApps({
      service, msg, session: 'session', proposal: { seq: 9, program: reply }, transport: { sendReply },
      signal: new AbortController().signal, cancelled: () => false, record: vi.fn(), warn,
      empty: false, useCard: true, footer, replyMode: 'reply', text: '从起点开始。',
    })
    return { sendReply, warn, deliver }
  }

  it.each([
    ['oversize', '<p>' + '文'.repeat(17000) + '</p>', '大小限制'],
    ['privacy', '<p>launchToken</p>' + program, '敏感信息'],
    ['syntax', program.replace('let position = 0', 'let position = ;'), '代码有误'],
    ['unsafe', program.replace('let position = 0', 'fetch("/")'), '安全检查'],
    ['empty', '<canvas></canvas>', '没有可显示'],
    ['inactive', '<button>前进</button>', '缺少有效操作'],
    ['empty', '<canvas></canvas><script>const c=document.querySelector("canvas");Number(c.width);c.onclick=()=>c.getContext("2d").fillRect(0,0,10,10)</script>', '没有可显示'],
    ['inactive', '<button>前进</button><script>function run(){}document.querySelector("button").onclick=run</script>', '缺少有效操作'],
    ['inactive', '<style>#other:checked+output{display:block}</style><input id="flag" type="checkbox"><output>详情</output>', '缺少有效操作'],
    ['address', program, '发布地址不可用'],
    ['disabled', program, '未启用'],
    ['access', program, '无法发布'],
  ])('keeps the body once and withholds the capability on %s', async (reason, reply, notice) => {
    const { service, host, getBot } = await setup()
    if (reason === 'address') host.origin = () => 'https://example.org/private-address'
    if (reason === 'disabled') getBot.mockReturnValue({ ...bot, experimental: { apps: false } })
    if (reason === 'access') host.store.getBindingBySessionId = () => undefined
    const { sendReply, warn, deliver } = deliverCandidate(service, reply)
    const result = await deliver()
    expect(result.text).toContain('从起点开始。')
    expect(result.text).toContain(notice)
    expect(sendReply).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('（' + reason + '）'))
    const sent = JSON.stringify(sendReply.mock.calls)
    expect(sent).toContain(notice)
    expect(sent + JSON.stringify(warn.mock.calls)).not.toMatch(/请补充|重试|打开 Apps|private-address|launchToken|<button>|<script>|workmate-page/)
    expect((await service.owner('session', 9, { op: 'read' })).apps).toBeUndefined()
  })

  it('publishes the corrected apps only on the final receipt and rechecks it on both read paths', async () => {
    const { service } = await setup()
    const candidate = '<style>/* chart */button{padding:1em}</style>' + program
    const { deliver, sendReply } = deliverCandidate(service, candidate)
    sendReply.mockImplementationOnce(async () => {
      expect((await service.owner('session', 9, { op: 'read' })).apps).toBeUndefined()
      return receiptFor('answer')[0]!
    })
    await deliver()
    expect(sendReply).toHaveBeenCalledOnce()
    const body = JSON.stringify(sendReply.mock.calls)
    expect(body.match(/打开 Apps/g)).toHaveLength(1)
    const id = body.match(/workmate-apps#([\w-]{32})/)![1]!
    const owner = await service.owner('session', 9, { op: 'read' })
    expect(owner.apps?.html).toBe('<style>button{padding:1em}</style>' + program)
    expect(await service.sidebar({ id, op: 'read' })).toEqual(owner)
    service.revoke('bot', 'answer')
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
  })

  it.each(['rejected', 'unknown', 'access', 'storage'] as const)('distinguishes %s without repeating a final card', async mode => {
    const { service, getBot } = await setup()
    const { deliver, sendReply } = deliverCandidate(service, program)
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
    expect((await service.owner('session', 9, { op: 'read' })).apps).toBeUndefined()
  })

  it('keeps full text and sends one native link with no session, credentials or navigation parameters', () => {
    const id = 'a'.repeat(32)
    const { content } = buildLarkPostPayload('简短结论'.repeat(200), { apps: { origin: 'https://example.org', id } }).zh_cn
    expect(content).toHaveLength(3)
    expect(content[1]).toEqual([{ tag: 'hr' }])
    expect(content[0]![0]).toEqual({ tag: 'md', text: '简短结论'.repeat(200) })
    const link = content[2]![0]!
    expect(link).toMatchObject({ tag: 'a', text: '打开 Apps' })
    const target = new URL('href' in link ? link.href : '')
    expect(target.origin + target.pathname).toBe('https://applink.feishu.cn/client/web_url/open')
    expect(target.searchParams.get('mode')).toBe('sidebar-semi')
    expect(target.searchParams.get('url')).toBe('https://example.org/workmate-apps#' + id)
    for (const origin of ['javascript:alert(1)', 'https://example.org/base', 'https://example.org/?secret=bad',
      'http://127.0.0.1', 'http://[::1]', 'http://localhost:9000', 'https://name@example.org']) {
      expect(() => appsLinks({ origin, id })).toThrow()
    }
  })

  it('stores a single validated apps and returns only it or the lease after restart', async () => {
    const { service, id, host } = await setup()
    const stored = () => String(db.prepare('SELECT payload FROM apps_answers WHERE id=?').get(id)!.payload)
    const original = stored()
    const { expires } = JSON.parse(original)
    expect(expires).toBeGreaterThan(Date.now())
    const apps = { format: 'html-sandbox-v1', html: program, expires }
    expect(JSON.parse(original)).toMatchObject(apps)
    expect(original).not.toMatch(/"program"|"tree"|"state"/)
    for (const active of [service, new AppsService(host)]) {
      const owner = (op: string) => active.owner('session', 5, { op })
      const sidebar = (op: string) => active.sidebar({ id, op })
      for (const read of [owner, sidebar]) {
        expect(await read('read')).toEqual({ apps })
        expect(await read('check')).toEqual({ expires })
      }
      expect((await active.owner('different', 5, { op: 'read' })).unavailable).toBe(true)
      expect((await active.owner('session', 6, { op: 'check' })).unavailable).toBe(true)
      expect((await active.sidebar({ id: id.slice(1), op: 'read' })).unavailable).toBe(true)
    }
    expect(stored()).toBe(original)
  })

  it.each(['act', 'reset', 'submit', 'preview', 'share', 'unknown'])(
    'rejects the unsupported operation %s on either route without exposing or changing the apps', async op => {
      const { service, id } = await setup()
      const before = await service.sidebar({ id, op: 'read' })
      const body = { op, action: 'next', value: 0, cursor: 'previous', html: '<button>替换</button>' }
      for (const result of [await service.sidebar({ ...body, id }), await service.owner('session', 5, body)]) {
        expect(result).toMatchObject({ error: expect.any(String) })
      }
      expect(await service.sidebar({ id, op: 'read' })).toEqual(before)
    })

  it.each(['expired', 'shutdown', 'app', 'disabled', 'recall'])(
    'rechecks authorization for reads and heartbeats after %s', async reason => {
      const { service, id, getBot, lifetime } = await setup()
      const { apps } = await service.sidebar({ id, op: 'read' })
      expect(apps).toBeDefined()
      if (reason === 'expired') vi.spyOn(Date, 'now').mockReturnValue(apps!.expires)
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
    expect(db.prepare('SELECT count(*) AS n FROM apps_answers').get()?.n).toBe(1)
    db.prepare("UPDATE apps_answers SET payload=json_set(payload, '$.html', ?) WHERE id=?").run(unsafe, id)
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

  it.each(['reply first', 'receipt first', 'source', 'other bot', 'normal'])(
    'checks recalls before binding an Apps post and recording its receipt (%s)', async order => {
      const { service } = await setup()
      const registry = new TurnStateRegistry({
        appsAnswers: service, isDisposed: () => false, connections: { isActiveTransport: () => true },
        store: { listPendingTurns: () => [] },
      } as never)
      const started = Promise.withResolvers<void>()
      const receipt = Promise.withResolvers<{ messageId: string }>()
      const send = vi.fn<LarkBotTransport['sendReply']>(() => { started.resolve(); return receipt.promise })
      const transport = { sendReply: send }
      const record = vi.fn()
      const source = { ...msg, messageId: 'pending' }
      const result = deliverApps({ service, msg: source, session: 'session', proposal: { seq: 6, program },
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
      expect(!!(await service.sidebar({ id, op: 'read' })).apps).toBe(visible)
      expect(!!(await service.owner('session', 6, { op: 'read' })).apps).toBe(visible)
    })
})
