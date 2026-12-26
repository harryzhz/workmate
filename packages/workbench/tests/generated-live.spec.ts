import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CardActionEvent, InboundLarkMessage } from '@workmate/channel-lark'
import { controlsOf, liveRequest, publicReply, readProgram } from '@workmate/live'
import { BridgeDatabase } from '../src/storage/database.js'
import { evaluateLive } from '../src/live/sandbox.js'
import { LiveStream } from '../src/live/stream.js'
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
const bot = { id: 'bot', larkAppId: 'app', enabled: true, experimental: { live: true } }
let db: BridgeDatabase
afterEach(() => db?.close())

async function setup() {
  db = new BridgeDatabase(':memory:')
  const patchMessageCard = vi.fn(async () => {})
  const getBot = vi.fn(() => bot)
  const store = { db, getBot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => ({ botId: 'bot', sessionId: 'session', chatId: 'chat' }),
    getManagedSession: () => undefined }
  const host = { store: store as never, signal: new AbortController().signal,
    origin: () => 'https://example.org', transport: () => ({ patchMessageCard }) }
  const service = new LiveService(host)
  const ready = (await service.prepare(msg, 'session', 5, program, '调整步长试试。'))!
  const serialized = JSON.stringify(ready.card)
  const id = /"id":"([\w-]{32})"/.exec(serialized)![1]!
  const event: CardActionEvent = { botId: 'bot', larkAppId: 'app', chatId: 'chat',
    messageId: 'message', operatorOpenId: 'author',
    actionValue: { kind: 'live_answer', id, action: 'next', revision: 0 } }
  ready.confirm('message')
  return { service, event, serialized, id, getBot, host, patchMessageCard }
}

describe('generated Live answers', () => {
  it('recognizes direct prefixes only and strips complete and truncated guest programs', () => {
    for (const s of ['/live 调一下', ' 交互演示：试试', '交互演示:试试']) expect(liveRequest(s)).toBe('explicit')
    for (const s of ['/lively', '    /live 示例', '> /live 示例', '讲讲 /live', '```\n/live 示例']) expect(liveRequest(s)).toBe('auto')
    expect(liveRequest('/live')).toBe('empty')
    expect(liveReminder(bot as never, 'session', 'mention', '/live 调一下')).toContain('必须生成')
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
      userText: text, trigger, steerMode: 'auto', allowSilentEmptyReply: true, useCard: false,
    } as never, router as never)
    for (const text of ['/live', '/live 调整', '交互演示：调一下']) {
      expect(route(text, 'active-thread')).toMatchObject({
        router: { enabled: false, coalesceQueuedMessages: false },
        decision: { steerMode: undefined, allowSilentEmptyReply: false, useCard: true },
      })
    }
    expect(route('/live x', 'listener').router).toBe(router)
    expect(route('/live x', 'mention', { ...msg, senderType: 'bot' }).router).toBe(router)
    expect(route('> /live x').router).toBe(router)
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

  it('binds the card to one app, chat, message and requester and exposes only a scoped read link', async () => {
    const { service, event, serialized, id, patchMessageCard, getBot } = await setup()
    const pc = new URL(JSON.parse(serialized).body.elements.at(-1).columns[0].elements[0].behaviors[0].pc_url)
    expect(pc.pathname).toBe('/client/web_url/open')
    expect(pc.searchParams.get('mode')).toBe('sidebar-semi')
    expect(pc.searchParams.get('url')).toBe('https://example.org/workmate-live#' + id)
    expect(serialized).not.toMatch(/author|launchToken|ticket|function view|session|grant/)
    for (const field of ['botId', 'larkAppId', 'messageId', 'chatId', 'operatorOpenId']) {
      for (const value of [undefined, 'other']) {
        expect((await service.onCard({ ...event, [field]: value }))?.toastType).toBe('warning')
      }
    }
    expect((await service.owner('session', 5, { op: 'act', action: 'next', revision: 0 })).error).toBeTruthy()
    expect((await service.sidebar({ op: 'read', id: id + 'x' })).snapshot).toBeUndefined()
    expect(patchMessageCard).not.toHaveBeenCalled()
    getBot.mockReturnValue({ ...bot, enabled: false })
    expect((await service.sidebar({ id, op: 'read' })).snapshot).toBeUndefined()
    expect((await service.onCard(event))?.toastType).toBe('warning')
  })

  it('pairs once, rejects invalid inputs and stale concurrent writes, and reopens committed state', async () => {
    const { service, event, host, patchMessageCard, id } = await setup()
    const pair = await service.onCard({ ...event, actionValue: { ...event.actionValue, action: '$pair' } })
    const code = pair?.toast?.match(/\d{8}/)?.[0]
    expect(code).toBeTruthy()
    const { grant } = await service.sidebar({ id, op: 'pair', code })
    expect(grant).toBeTruthy()
    expect((await service.sidebar({ id, op: 'pair', code })).grant).toBeUndefined()
    const request = { op: 'act', grant, action: 'stride', revision: 0 }
    for (const value of [-1, 1.1, 6, '2']) {
      expect((await service.owner('session', 5, { ...request, value })).error).toBeTruthy()
    }
    expect((await service.sidebar({ ...request, value: 3, id })).snapshot?.revision).toBe(1)
    expect((await service.onCard(event))?.toastType).toBe('warning')
    const next = { ...event, actionValue: { ...event.actionValue, revision: 1 } }
    const replies = await Promise.all([service.onCard(next), service.onCard(next)])
    expect(replies.filter(r => r?.toastType === 'success')).toHaveLength(1)
    expect(patchMessageCard).toHaveBeenCalledTimes(2)
    const reopened = new LiveService(host)
    const { snapshot } = await reopened.owner('session', 5, { op: 'read' })
    expect(snapshot?.revision).toBe(2)
    expect(controlsOf(snapshot!.tree)[0]).toMatchObject({ value: 3 })
    expect(JSON.stringify(snapshot)).toContain('"3"')
    expect((await reopened.sidebar({ id, op: 'read' })).snapshot).toEqual(snapshot)
    reopened.revoke('bot', 'source')
    expect((await reopened.sidebar({ id, op: 'read' })).snapshot).toBeUndefined()
  })

  it.each(['before', 'after'])('keeps the selection when a paragraph arrives %s a click', async order => {
    const { service, host, patchMessageCard } = await setup()
    const sendReply = vi.fn(async () => ({ messageId: 'preview-message' }))
    const stream = new LiveStream({ service, msg: { ...msg, messageId: 'stream-source' }, bot: bot as never,
      session: 'session', transport: { sendReply, patchMessageCard }, replyMode: 'reply',
      signal: host.signal, suppressed: () => false, warn: vi.fn() })
    const src = '// live:publish\n' + program
    const push = (text: string, type = 'text-delta') =>
      stream.observe({ type: 'chunk', attemptId: 'try', chunk: { type, text } } as never, 2)
    stream.observe({ type: 'start', attemptId: 'try' } as never, 2)
    push(raw.replace(program, src) + '\n', 'reasoning-delta')
    push('草稿不可发布\n```workmate-live-jsx\n' + src + '\n``')
    expect(sendReply).not.toHaveBeenCalled()
    push('`\n正文仍在生成')
    await vi.waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1))
    const serialized = JSON.stringify(sendReply.mock.calls[0])
    expect(serialized).not.toMatch(/草稿不可发布|正文仍在生成|live:publish/)
    const id = /"id":"([\w-]{32})"/.exec(serialized)![1]!
    const finish = () => stream.finish({ program: src, seq: 12 }, '补充说明')
    if (order === 'before') await finish()
    const click = await service.onCard({ botId: 'bot', larkAppId: 'app', chatId: 'chat', messageId: 'preview-message',
      operatorOpenId: 'author', actionValue: { kind: 'live_answer', id, action: 'next', revision: 0 } })
    expect(click?.toastType).toBe('success')
    if (order === 'after') await finish()
    expect((await service.owner('session', 12, { op: 'read' })).snapshot)
      .toMatchObject({ summary: '补充说明', revision: 1 })
    expect(JSON.stringify(patchMessageCard.mock.calls.at(-1))).toContain('补充说明')
    expect(JSON.stringify(patchMessageCard.mock.calls.at(-1))).toContain('位置 1')
    expect(sendReply).toHaveBeenCalledTimes(1)
  })

  it('waits for a known explanation write before authorizing the same-version click', async () => {
    const { service, event, patchMessageCard, id } = await setup()
    let confirm!: () => void
    patchMessageCard.mockImplementationOnce(() => new Promise<void>(resolve => { confirm = resolve }))
    const pending = service.complete(id, 5, '新说明')
    const click = service.onCard(event)
    confirm()
    await pending
    expect((await click)?.toastType).toBe('success')
    expect((await service.owner('session', 5, { op: 'read' })).snapshot)
      .toMatchObject({ summary: '新说明', revision: 1 })
  })

  it('never advertises an unacknowledged patch as committed or retries over it', async () => {
    const { service, event, patchMessageCard, id } = await setup()
    patchMessageCard.mockRejectedValueOnce(Error('remote'))
    expect((await service.onCard(event))?.toast).toContain('未知')
    expect((await service.sidebar({ id, op: 'read' })).snapshot).toMatchObject({ revision: 0, locked: true })
    await service.onCard(event)
    expect(patchMessageCard).toHaveBeenCalledTimes(1)
  })
})
