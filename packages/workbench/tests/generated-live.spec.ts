import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildLarkPostPayload, pageLinks, type InboundLarkMessage, type LarkBotTransport } from '@workmate/channel-lark'
import { controlsOf, describeLive, liveRequest, publicReply, readProgram } from '@workmate/live'
import { BridgeDatabase } from '../src/storage/database.js'
import { evaluateLive } from '../src/live/sandbox.js'
import { TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import { deliverLive } from '../src/live/delivery.js'
import { LiveService } from '../src/live/service.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'
import { liveReminder, routeLive } from '../src/live.js'

const program = `function view(s) {
  s.pos ??= 0
  s.step ??= 1
  return <section><h3>位置 {s.pos}</h3>
    <input id="stride" type="range" label="步长" value={s.step} min={1} max={5} step={1} onChange={v=>s.step=v}/>
    <button id="next" onClick={()=>s.pos=(s.pos+s.step)%7}>前进</button>
    <bar value={s.pos*10}/>
  </section>
}`
const raw = ['从起点开始。', '```workmate-live-jsx', program, '```'].join('\n')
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
  const host = { store: store as never, signal: new AbortController().signal,
    origin: () => 'https://example.org' }
  const service = new LiveService(host)
  const ready = (await service.prepare(msg, 'session', 5, source, 'reply'))!
  expect(ready.delivered(receiptFor('message'))).toBe(true)
  return { service, id: ready.entry.id, getBot, host }
}

describe('generated Live answers', () => {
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
    expect(prompt).not.toMatch(/<h3>|<details|打开 Live|\/live\b/)
    expect(readProgram(raw)).toBe(program)
    expect(readProgram(raw + '\n' + raw)).toBeUndefined()
    expect(readProgram('````md\n' + raw + '\n````')).toBeUndefined()
    expect(readProgram(raw.slice(0, -2))).toBeUndefined()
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

  it('retains safe drawing properties and rejects active paint references', async () => {
    const paint = '#' + '4b82ce'
    const draw = (fill: string) => 'function view(){return <section><svg viewBox="0 0 100 100">' +
      '<circle fill="' + fill + '" opacity="0.25" strokeDasharray="4 3" />' +
      '<text textAnchor="middle">位置</text></svg><button id="a" onClick={()=>0}>试试</button></section>}'
    const { tree } = await evaluateLive(draw(paint), {})
    expect(tree).toMatchObject({ children: [{ children: [
      { attrs: { fill: paint, opacity: .25, strokeDasharray: '4 3' } }, { attrs: { textAnchor: 'middle' } },
    ] }, { tag: 'button' }] })
    await expect(evaluateLive(draw('url(https://example.org)'), {})).rejects.toThrow()
  })

  it('projects labeled results and bounded equal columns without guest CSS or duplicate readouts', async () => {
    const tone = '#' + '239aba'
    const source = `function view(){return <section>
      <div style={{display:'grid',gridTemplateColumns:'repeat(5, 1fr)', gap:8}}>
        <div style={{backgroundColor:'${tone}',padding:12,borderRadius:8}}>当前</div>
        <div style={{display:'none',gridTemplateColumns:'repeat(999, 1fr)',backgroundColor:'url(https://example.org)',color:'var(--x)',position:'fixed',padding:1000}}>安全</div>
      </div>
      <metric label="总长" value={12} unit="米"/>
      <swatch label="标记 ${tone}" value="${tone}"/>
      <bar label="完成" value={75}/>
      <input id="range" type="range" label="距离 · 6" value={6} min={0} max={10} step={1} onChange={v=>v}/>
      <details label="依据"><p>按比例计算</p></details>
      <button id="pick" selected={true} variant="primary" onClick={()=>0}>等分</button>
    </section>}`
    const { tree } = await evaluateLive(source, {})
    expect(tree).toMatchObject({ children: expect.arrayContaining([
      { tag: 'div', attrs: {}, style: { display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 },
        children: [expect.objectContaining({ style: { backgroundColor: tone, padding: 12, borderRadius: 8 } }),
          expect.objectContaining({ style: {} })] },
    ]) })
    const result = describeLive(tree)
    for (const item of ['总长 12米', '标记 ' + tone.toUpperCase(), '完成 75%', '距离 6', '已选 · 等分']) {
      expect(result).toContain(item)
    }
    expect(result.split(tone.toUpperCase())).toHaveLength(2)
    expect(controlsOf(tree)[1]).toMatchObject({ selected: true, primary: true })
    await expect(evaluateLive(source.replace('value="' + tone + '"', 'value="url(https://example.org)"'), {}))
      .rejects.toThrow()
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

  it('executes different generated rules with no host globals, untrusted DOM, or unbounded loops', async () => {
    const check = 'function view(s){return <button id="a" onClick={()=>s.out=[typeof process,typeof require,typeof fetch,typeof document]}>试试</button>}'
    expect((await evaluateLive(check, {}, { id: 'a' })).state).toEqual({ out: Array(4).fill('undefined') })
    expect((await evaluateLive(program.replace('%7','%3'), { pos: 2 }, { id: 'next' })).state).toMatchObject({ pos: 0 })
    for (const src of ['while(true){}', 'return <script/>', 'return <iframe/>', 'return <div/>',
      'return <button id="a" onClick={()=>0}>{"A".repeat(70000)}</button>']) {
      await expect(evaluateLive('function view(){' + src + '}', {})).rejects.toThrow()
    }
    const stop = new AbortController()
    const pending = evaluateLive('while(true){}', {}, undefined, stop.signal)
    stop.abort()
    await expect(pending).rejects.toThrow()
  }, 15000)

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

  it('keeps page actions private across tabs and Web, even after 24 steps, and supports reset', async () => {
    const { service, id, host } = await setup()
    const read = (cursor?: string) => service.sidebar({ id, op: 'read', cursor })
    const initial = (await read()).snapshot!
    const action = { id, op: 'act', action: 'next' }
    const first = await service.sidebar(action)
    expect(first.cursor).toBeTruthy()
    const other = await service.sidebar({ ...action, action: 'stride', value: 4 })
    expect(other.cursor).not.toEqual(first.cursor)
    let cursor = first.cursor
    for (let i = 1; i < 26; i++) {
      const result = await service.sidebar({ ...action, cursor })
      expect(result.error).toBeUndefined()
      expect(result.cursor).toBeTruthy()
      cursor = result.cursor
    }
    expect(describeLive((await read(cursor)).snapshot!.tree)).toContain('位置 5')
    expect(describeLive((await read(other.cursor)).snapshot!.tree)).toContain('步长 4')
    expect((await service.owner('session', 5, { op: 'read' })).snapshot).toEqual(initial)
    expect((await new LiveService(host).sidebar({ id, op: 'read' })).snapshot).toEqual(initial)
    expect((await service.sidebar({ id, op: 'reset', cursor })).snapshot).toEqual(initial)
    expect((await read(cursor)).error).toBeTruthy()
    expect((await read(other.cursor)).error).toBeUndefined()
  }, 20000)

  it('checks state, answer identity and expiry, and cannot write the source answer', async () => {
    const { service, id } = await setup()
    const next = { id, op: 'act', action: 'next' }
    const first = await service.sidebar(next)
    expect(JSON.stringify(first)).not.toMatch(/function view|author|session|messageId|state|program/)
    for (const input of [{ op: 'submit' }, { op: 'preview' }, { op: 'act', action: 'stride', value: 1.5 },
      { op: 'act', action: 'next', value: 3 }, { op: 'act', action: 'missing' }]) {
      expect((await service.sidebar({ id, ...input })).snapshot).toBeUndefined()
    }
    const second = (await service.prepare({ ...msg, messageId: 'other' }, 'session', 6, program, 'reply'))!
    second.delivered(receiptFor('another'))
    expect((await service.sidebar({ ...next, id: second.entry.id, cursor: first.cursor })).error).toBeTruthy()
    const pending = service.sidebar({ ...next, cursor: first.cursor })
    service.revoke(msg.botId, 'message')
    expect((await pending).unavailable).toBe(true)
    expect((await service.sidebar(next)).unavailable).toBe(true)
    expect((await service.owner('session', 6, { op: 'read' })).snapshot).toBeDefined()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400000)
    expect((await service.owner('session', 6, { op: 'read' })).unavailable).toBe(true)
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

  it('recovers legacy layouts from the sandbox once, retaining saved input without writing to the original', async () => {
    const source = `function view(s){ s.n??=0;return <div style={{display:'grid',gridTemplateColumns:'repeat(5, 1fr)'}}>
      <button id="next" onClick={()=>s.n++}>下一步</button><p>第 {s.n} 步</p>
    </div> }`
    const { service, id } = await setup(source)
    const load = () => String(db.prepare('SELECT payload FROM live_answers WHERE id=?').get(id)!.payload)
    const saved = JSON.parse(load())
    saved.tree.style = {}
    saved.revision = 1
    saved.state = { n: 3 }
    const old = JSON.stringify(saved)
    db.prepare('UPDATE live_answers SET payload=? WHERE id=?').run(old, id)
    const read = () => service.sidebar({ id, op: 'read' })
    const [before, again] = await Promise.all([read(), read()])
    expect(before.snapshot!.tree).toMatchObject({ style: { gridTemplateColumns: 'repeat(5, 1fr)' } })
    expect(describeLive(before.snapshot!.tree)).toContain('第 3 步')
    expect(again.snapshot).toEqual(before.snapshot)
    const step = await service.sidebar({ id, op: 'act', action: 'next' })
    expect(describeLive(step.snapshot!.tree)).toContain('第 4 步')
    expect(load()).toEqual(old)
  })

  it('restores saved terminal results without allowing inert or unsafe initial programs', async () => {
    const source = `function view(s) {
      if(s.total) return <section><h3>已完成</h3><metric label="结果" value={s.total}/></section>
      return <button id="finish" onClick={()=>s.total=81}>完成</button>
    }`
    const { service, id } = await setup(source)
    const final = await evaluateLive(source, {}, { id: 'finish' })
    expect(controlsOf(final.tree)).toEqual([])
    const stored = () => String(db.prepare('SELECT payload FROM live_answers WHERE id=?').get(id)!.payload)
    const old = JSON.stringify({ ...JSON.parse(stored()), ...final, revision: 1 })
    db.prepare('UPDATE live_answers SET payload=?, revision=1 WHERE id=?').run(old, id)
    const restored = (await service.sidebar({ id, op: 'read' })).snapshot!
    expect(restored.tree).toEqual(final.tree)
    expect(describeLive(restored.tree)).toContain('结果 81')
    expect((await service.owner('session', 5, { op: 'read' })).snapshot).toEqual(restored)
    expect((await service.sidebar({ id, op: 'act', action: 'finish' })).error).toBeTruthy()
    expect(stored()).toBe(old)
    await expect(service.prepare(msg, 'session', 6, 'function view(){return <p>纯文本</p>}', 'reply')).rejects.toThrow()
    await expect(evaluateLive('function view(){return <script/>}', {}, undefined, undefined, 'restore')).rejects.toThrow()
    service.revoke(bot.id, 'message')
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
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
      const retired = order === 'reply first' || order === 'source'
      if (retired) expect(ended).toMatchObject({ retired: true })
      expect(record).toHaveBeenCalledTimes(retired ? 0 : 1)
      expect(send).toHaveBeenCalledOnce()
      if (order === 'receipt first') recall(bot.id, 'late')
      const visible = !retired && order !== 'receipt first'
      expect(registry.isMessageRecalled(bot.id, 'late')).toBe(order.includes('first'))
      expect(!!(await service.sidebar({ id, op: 'read' })).snapshot).toBe(visible)
      expect(!!(await service.owner('session', 6, { op: 'read' })).snapshot).toBe(visible)
    })
})
