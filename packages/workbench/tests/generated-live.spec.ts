import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBotTransport, type CardActionEvent, type InboundLarkMessage } from '@workmate/channel-lark'
import { controlsOf, describeLive, liveRequest, publicReply, readProgram } from '@workmate/live'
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
afterEach(() => { vi.restoreAllMocks(); db?.close() })

async function setup(source = program) {
  db = new BridgeDatabase(':memory:')
  const patchMessageCard = vi.fn(async (_message: string, _card: unknown) => {})
  const getBot = vi.fn(() => bot)
  const store = { db, getBot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => ({ botId: 'bot', sessionId: 'session', chatId: 'chat' }),
    getManagedSession: () => undefined }
  const host = { store: store as never, signal: new AbortController().signal,
    origin: () => 'https://example.org', transport: () => ({ patchMessageCard }) }
  const service = new LiveService(host)
  const ready = (await service.prepare(msg, 'session', 5, source, '调整步长试试。'))!
  const serialized = JSON.stringify(ready.card)
  const id = /"id":"([\w-]{32})"/.exec(serialized)![1]!
  const event: CardActionEvent = { botId: 'bot', larkAppId: 'app', chatId: 'chat',
    messageId: 'message', operatorOpenId: 'author',
    actionValue: { kind: 'live_answer', id, action: 'next', revision: 0 } }
  ready.confirm('message')
  return { service, event, serialized, id, getBot, host, patchMessageCard }
}

async function submitTrial(service: LiveService, id: string, event: CardActionEvent) {
  const click = (action: string) => service.onCard({ ...event, actionValue: { ...event.actionValue, action } })
  const trial = await service.sidebar({ id, op: 'preview', revision: 0, action: 'next' })
  const draft = trial.preview!.id
  const submitted = await service.sidebar({ id, op: 'submit', draft, revision: 0 })
  expect(submitted.preview?.submission).toBeDefined()
  const review = (await click('$review'))!
  return { review, click, draft }
}

async function queueApproval(summary: string, finalFirst = false) {
  const { service, event, id, patchMessageCard } = await setup(`function view(s) {
    s.n ??= 0
    return <section><h3>计数 {s.n}</h3><button id="next" onClick={()=>s.n+=3}>加三</button>
      <button id="direct" onClick={()=>s.n+=2}>加二</button>
      {Array.from({length:38},()=> <p>{'文'.repeat(90)}</p>)}</section>
  }`)
  const { review, click, draft } = await submitTrial(service, id, event)
  const apply = JSON.stringify(review.card).match(/\$apply:[\w-]{32}/)![0]
  const started = Promise.withResolvers<void>()
  const first = Promise.withResolvers<void>()
  const sending = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  patchMessageCard.mockImplementationOnce(() => { started.resolve(); return first.promise })
    .mockImplementationOnce(() => { sending.resolve(); return receipt.promise })
  const direct = click('direct')
  await started.promise
  const finish = () => service.complete(id, 6, summary)
  const confirm = () => click(apply)
  const queued = finalFirst ? { final: finish(), approval: confirm() } : { approval: confirm(), final: finish() }
  first.reject({ response: { status: 429 } })
  await sending.promise
  expect((await direct)?.toastType).toBe('warning')
  const read = () => service.sidebar({ id, op: 'read', draft })
  return { service, id, read, confirm, ...queued, receipt, patchMessageCard, draft }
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

  it('returns the acknowledged raw card through the SDK and refreshes old controls without a second write', async () => {
    const { service, event, patchMessageCard, serialized } = await setup()
    expect(serialized).not.toMatch(/编辑码|\$pair/)
    const transport = new LarkBotTransport({ ...bot, larkAppSecret: 'fixture' } as never, {
      onMessage: () => {}, onCardAction: e => service.onCard(e),
    })
    const dispatcher = transport['createEventDispatcher'](() => true)
    const trigger = (operator = 'author', revision: unknown = 0) => dispatcher.invoke({
      schema: '2.0', header: { event_type: 'card.action.trigger' },
      event: { operator: { open_id: operator }, context: { open_chat_id: 'chat', open_message_id: 'message' },
        action: { value: { ...event.actionValue, revision } } },
    }, { needCheck: false })
    const first = await trigger()
    const card = { type: 'raw', data: patchMessageCard.mock.calls[0]![1] }
    expect(first).toMatchObject({ card, toast: { type: 'success' } })
    expect(JSON.stringify(first)).toContain('位置 1')
    expect(await trigger()).toMatchObject({ card, toast: { type: 'warning' } })
    for (const rev of [-1, 2, '0', null, 0.1]) expect(await trigger('author', rev)).not.toHaveProperty('card')
    expect(await trigger('other')).not.toHaveProperty('card')
    expect(patchMessageCard).toHaveBeenCalledOnce()
  })

  it('resolves a delayed callback against the latest acknowledgement, including same-version text and recall', async () => {
    const { service, event, patchMessageCard, id } = await setup()
    const first = await service.onCard(event)
    const stale = await service.onCard(event)
    let ack!: () => void
    patchMessageCard.mockImplementationOnce(() => new Promise<void>(resolve => { ack = resolve }))
    const final = service.complete(id, 7, '追加说明')
    expect(first?.card).toBeUndefined()
    ack()
    await final
    expect(JSON.stringify(stale?.card)).toContain('追加说明')
    const next = { ...event, actionValue: { ...event.actionValue, revision: 1 } }
    const replies = await Promise.all([service.onCard(next), service.onCard(next)])
    expect(replies.filter(r => r?.toastType === 'success')).toHaveLength(1)
    expect(patchMessageCard).toHaveBeenCalledTimes(3)
    for (const reply of [first, stale, ...replies]) {
      expect(JSON.stringify(reply?.card)).toContain('位置 2')
      expect(reply?.card).toEqual(patchMessageCard.mock.calls.at(-1)![1])
    }
    service.revoke('bot', 'source')
    expect(first?.card).toBeUndefined()
  })

  it('keeps browser trials private until the asker reviews and applies one immutable result', async () => {
    const { service, event, host, patchMessageCard, id } = await setup()
    const request = { id, op: 'preview', action: 'stride', revision: 0 }
    for (const value of [-1, 1.1, 6, '2']) {
      expect((await service.owner('session', 5, { ...request, value })).error).toBeTruthy()
    }
    const step = await service.sidebar({ ...request, value: 3 })
    const trial = await service.sidebar({ ...request, draft: step.preview!.id, action: 'next' })
    expect(trial.preview?.steps).toEqual(['步长 1 → 3', '前进'])
    expect(trial.snapshot?.revision).toBe(0)
    expect(JSON.stringify(trial.preview)).not.toMatch(/program|state|author|ticket|session|grant/)
    const draft = trial.preview!.id
    const submit = { id, op: 'submit', draft, revision: 0, state: { pos: 99 }, tree: '伪造' }
    expect((await service.sidebar(submit)).preview?.submission).toBe(1)
    expect((await service.sidebar({ ...request, draft, value: 5 })).error).toBeTruthy()
    expect((await service.owner('session', 5, { op: 'read' })).preview).toBeUndefined()
    expect((await service.sidebar({ id, op: 'read' })).preview).toBeUndefined()
    const click = (action: string, operatorOpenId = 'author') =>
      service.onCard({ ...event, operatorOpenId, actionValue: { ...event.actionValue, action } })
    expect((await click('$review', 'other'))?.card).toBeUndefined()
    expect(JSON.stringify((await click('$apply:' + draft))?.card)).not.toContain('确认同步')
    const review = JSON.stringify((await click('$review'))?.card)
    for (const s of ['试算 1', '步长 1 → 3', '前进', '位置 0', '位置 3', '确认同步']) expect(review).toContain(s)
    expect(review).not.toContain(draft)
    const action = review.match(/\$apply:[\w-]{32}/)![0]
    const other = await service.sidebar({ ...request, value: 5 })
    await service.sidebar({ ...submit, draft: other.preview!.id })
    expect(JSON.stringify((await click('$review'))?.card)).toBe(review)
    expect((await click(action, 'other'))?.card).toBeUndefined()
    for (const op of ['act', 'pair', 'apply']) {
      const forged = { ...submit, op, action, grant: draft, author: 'author' }
      expect((await service.owner('session', 5, forged)).error).toBeTruthy()
      expect((await service.sidebar(forged)).error).toBeTruthy()
    }
    expect(patchMessageCard).not.toHaveBeenCalled()
    const approved = await Promise.all([click(action), click(action)])
    expect(approved.filter(r => r?.toastType === 'success')).toHaveLength(1)
    expect(patchMessageCard).toHaveBeenCalledOnce()
    expect(JSON.stringify((await click(action))?.card)).toContain('位置 3')
    const reopened = new LiveService(host)
    const { snapshot } = await reopened.owner('session', 5, { op: 'read' })
    expect(snapshot?.revision).toBe(1)
    expect(controlsOf(snapshot!.tree)[0]).toMatchObject({ value: 3 })
    expect(JSON.stringify(snapshot)).toContain('"3"')
    expect((await reopened.sidebar({ id, op: 'read' })).snapshot).toEqual(snapshot)
    expect((await service.sidebar({ id, op: 'read', draft })).preview).toBeUndefined()
    expect(patchMessageCard).toHaveBeenCalledOnce()
  })

  it.each(['discard', 'reject', 'expiry', 'newer', 'recall', 'disabled'])(
    'never commits a reviewed proposal after %s', async reason => {
      const { service, event, patchMessageCard, id, getBot } = await setup()
      const click = (action: string) => service.onCard({ ...event, actionValue: { ...event.actionValue, action } })
      const trial = await service.sidebar({ id, op: 'preview', revision: 0, action: 'stride', value: 4 })
      const body = { id, draft: trial.preview!.id, revision: 0 }
      await service.sidebar({ ...body, op: 'submit' })
      const review = await click('$review')
      const apply = JSON.stringify(review?.card).match(/\$apply:[\w-]{32}/)![0]
      if (reason === 'discard') await service.sidebar({ ...body, op: 'discard' })
      if (reason === 'reject') await click(apply.replace('$apply', '$reject'))
      if (reason === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181000)
      if (reason === 'newer') await service.onCard(event)
      if (reason === 'recall') service.revoke('bot', 'message')
      if (reason === 'disabled') getBot.mockReturnValue({ ...bot, enabled: false })
      expect((await click(apply))?.toastType).toBe('warning')
      expect(JSON.stringify(review?.card ?? {})).not.toContain('确认同步')
      expect(patchMessageCard).toHaveBeenCalledTimes(reason === 'newer' ? 1 : 0)
    },
  )

  it.each(['', '<h3>覆盖范围</h3>', '<h3>覆盖 {s.size}</h3>'])(
    'shows geometry and paint changes before confirming a drawing with heading %s', async heading => {
      const { service, event, patchMessageCard, id } = await setup(`function view(s) {
        s.size ??= 12
        return <section>${heading}<svg viewBox="0 0 100 100">
          <g><rect width={s.size} height={20}/><circle r={s.size/2} opacity={s.size/100}/></g>
        </svg><button id="next" onClick={()=>s.size=84}>调整</button></section>
      }`)
      const { review, click } = await submitTrial(service, id, event)
      const card = JSON.stringify(review.card)
      for (const change of ['宽度 12 → 84', '半径 6 → 42', '透明度 0.12 → 0.84']) expect(card).toContain(change)
      expect(patchMessageCard).not.toHaveBeenCalled()
      const action = card.match(/\$apply:[\w-]{32}/)![0]
      expect((await click(action))?.toastType).toBe('success')
      expect(patchMessageCard).toHaveBeenCalledOnce()
      expect(JSON.stringify((await service.sidebar({ id, op: 'read' })).snapshot)).toContain('"width":84')
    },
  )

  it('withholds blind approval for path changes and keeps the private trial usable', async () => {
    const { service, event, patchMessageCard, id } = await setup(`function view(s) {
      s.n ??= 0
      return <section><p>方案 {s.n}</p><svg><path d={s.n ? 'M0 0 L20 30' : 'M0 0 L20 10'}/></svg>
        <button id="next" onClick={()=>s.n++}>调整</button></section>
    }`)
    const { review, draft, click } = await submitTrial(service, id, event)
    expect(review.toastType).toBe('warning')
    expect(review.toast).toContain('直接在原卡操作')
    expect(JSON.stringify(review.card)).not.toContain('确认同步')
    expect(JSON.stringify(review.card)).toContain('方案 0')
    const base = { id, draft, revision: 0 }
    const status = await service.sidebar({ ...base, op: 'read' })
    expect(status.preview?.id).toBe(draft)
    expect(status.preview?.submission).toBeUndefined()
    expect(status.error).toContain('无法完整展示')
    expect((await service.sidebar({ ...base, op: 'submit' })).preview?.submission).toBeUndefined()
    expect((await click('$review'))?.toast).toContain('暂无')
    const second = await service.sidebar({ ...base, op: 'preview', action: 'next' })
    expect(JSON.stringify(second.preview?.tree)).toContain('"2"')
    expect(second.snapshot?.revision).toBe(0)
    expect(patchMessageCard).not.toHaveBeenCalled()
  })

  it.each(['dispatch', 'apply'])('withdraws an oversized review on %s after same-version final text', async phase => {
    const { service, event, patchMessageCard, id } = await setup(`function view(s) {
      s.n ??= 0
      return <section><p>选项 {s.n}</p><button id="next" onClick={()=>s.n++}>切换</button>
        {Array.from({length:39},()=> <p>{'段'.repeat(90)}</p>)}</section>
    }`)
    const { review, click, draft } = await submitTrial(service, id, event)
    const action = JSON.stringify(review.card).match(/\$apply:[\w-]{32}/)![0]
    expect(await service.complete(id, 6, '终'.repeat(2000))).toBe('updated')
    const result = phase === 'dispatch' ? review : await click(action)
    expect(result?.card).toEqual(patchMessageCard.mock.calls[0]![1])
    expect(result?.toastType).toBe('warning')
    expect(result?.toast).toContain('超出原卡容量')
    expect(JSON.stringify(review.card)).not.toContain('确认同步')
    expect((await click(action))?.toastType).toBe('warning')
    expect(patchMessageCard).toHaveBeenCalledOnce()
    const status = await service.sidebar({ id, op: 'read', draft })
    expect(status.snapshot).toMatchObject({ revision: 0, summary: '终'.repeat(2000), locked: false })
    expect(status.preview?.submission).toBeUndefined()
    expect(status.error).toContain('超出原卡容量')
  })

  it.each([false, true])('rechecks queued approval against the final card (final first=%s)', async finalFirst => {
    const summary = '尾'.repeat(2000)
    const h = await queueApproval(summary, finalFirst)
    h.receipt.resolve()
    expect(await h.final).toBe('updated')
    const denied = await h.approval
    expect(denied?.toast).toContain('超出原卡容量')
    expect(denied?.card).toEqual(h.patchMessageCard.mock.calls[1]![1])
    const shared = await h.read()
    expect(shared.snapshot).toMatchObject({ revision: 0, summary, locked: false })
    expect(describeLive(shared.snapshot!.tree)).toContain('计数 0')
    expect(shared.preview?.id).toBe(h.draft)
    expect(shared.preview?.submission).toBeUndefined()
    expect(shared.error).toContain('超出原卡容量')
    expect((await h.confirm())?.toastType).toBe('warning')
    const edited = await h.service.sidebar({ id: h.id, op: 'preview', draft: h.draft, revision: 0, action: 'next' })
    expect(describeLive(edited.preview!.tree)).toContain('计数 6')
    expect(h.patchMessageCard).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('applies a queued trial exactly once after short text (final first=%s)', async finalFirst => {
    const h = await queueApproval('短终答', finalFirst)
    const pending = await h.read()
    h.receipt.resolve()
    expect(await h.final).toBe('updated')
    expect((await h.approval)?.toastType).toBe('success')
    expect(pending.preview?.submission).toBeDefined()
    expect((await h.confirm())?.toastType).toBe('warning')
    const shared = await h.read()
    expect(shared.snapshot).toMatchObject({ revision: 1, summary: '短终答', locked: false })
    expect(shared.preview).toBeUndefined()
    expect(h.patchMessageCard).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(h.patchMessageCard.mock.calls[2]![1])).toContain('计数 3')
  })

  it.each(['recall', 'unknown', 'expiry'])('blocks an approval that encounters %s in the final wait', async reason => {
    const h = await queueApproval('短终答')
    if (reason === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181000)
    if (reason === 'recall') h.service.revoke('bot', 'message')
    if (reason === 'unknown') h.receipt.reject(Error('lost acknowledgement'))
    else h.receipt.resolve()
    expect(await h.final).toBe(reason === 'recall' ? 'retired' : reason === 'unknown' ? 'unconfirmed' : 'updated')
    const denied = await h.approval
    expect(denied?.toastType).toBe('warning')
    if (reason !== 'expiry') expect(denied?.card).toBeUndefined()
    const shared = await h.read()
    if (reason === 'recall') expect(shared.snapshot).toBeUndefined()
    else expect(shared.snapshot).toMatchObject({ revision: 0, locked: reason === 'unknown' })
    if (reason === 'unknown') expect(shared.preview?.id).toBe(h.draft)
    expect((await h.confirm())?.toastType).toBe('warning')
    expect(h.patchMessageCard).toHaveBeenCalledTimes(2)
  })

  it.each(['recall', 'unknown'])('suppresses a late review entirely on %s', async reason => {
    const { service, event, patchMessageCard, id } = await setup()
    const { review } = await submitTrial(service, id, event)
    if (reason === 'recall') service.revoke('bot', 'message')
    else {
      patchMessageCard.mockRejectedValueOnce(Error('lost acknowledgement'))
      expect(await service.complete(id, 6, '终答')).toBe('unconfirmed')
      expect((await service.sidebar({ id, op: 'read' })).snapshot?.locked).toBe(true)
    }
    expect(review.card).toBeUndefined()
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
    expect((await service.onCard(event))?.card).toBeUndefined()
    expect((await service.sidebar({ id, op: 'preview', revision: 0, action: 'next' })).error).toContain('未知')
    expect(patchMessageCard).toHaveBeenCalledTimes(1)
  })
})
