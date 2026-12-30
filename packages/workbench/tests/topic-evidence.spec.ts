import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { deliveredMessageIds, rememberDeliveredSources } from '../src/storage/topic-admissions.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'

function fixture(db = new BridgeDatabase(':memory:')) {
  onTestFinished(() => db.close())
  const topic = (anchor: string, chat = 'team', session = 's-' + anchor, reason: string | null = null) => {
    db.prepare(`INSERT INTO chat_topics(chat_id,topic_anchor,root_message_id,thread_id,owner_bot_id,
      last_actor_bot_id,latest_session_id,turn_count,status_reason,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,'owner','peer',?,1,?,100,100)`).run(chat, anchor, anchor, 'omt_' + anchor, session, reason)
    return { chatId: chat, topicAnchor: anchor }
  }
  const status = (anchor: string, chat = 'team') => db.prepare(`SELECT status, status_reason, task_outcome,
    closed_at_ms, last_closed_at_ms, updated_at_ms FROM chat_topics WHERE chat_id=? AND topic_anchor=?`).get(chat, anchor)
  const follow = (id: string, root?: string, sid?: string, status = 'scheduled', mode = 'thread') => {
    const origin = { botId: 'other', chatType: 'group', chatId: 'team', deliveryMode: mode,
      replyToMessageId: root, sourceSessionId: sid }
    db.prepare(`INSERT INTO reminders(id,bot_id,status,scheduled_at,scheduled_at_ms,updated_at_ms,payload_json)
      VALUES (?, 'other', ?, '', 500, 300, ?)`).run(id, status, JSON.stringify({ id, status, origin, kind: 'delegation' }))
  }
  const pending = (id: string, msg: Record<string, string>, scope: string, sid?: string, status = 'running') => {
    db.prepare(`INSERT INTO pending_turns(id,bot_id,chat_id,message_id,route_key,reply_mode,trigger,
      allow_silent_empty_reply,started_at_ms,status,inbound_msg_json,session_id)
      VALUES (?, 'peer', 'team', ?, ?, 'new-topic', 'mention', 0, 200, ?, ?, ?)`)
      .run(id, msg.messageId ?? id, 'app:team:' + scope, status, JSON.stringify(msg), sid ?? null)
  }
  const audit = (anchor: string, kind: string, trace = anchor) =>
    db.prepare(`INSERT INTO audit_events(id,timestamp_ms,bot_id,chat_id,route_key,session_id,trace_id,kind,summary)
      VALUES (?, ?, 'peer', 'team', ?, ?, ?, ?, 'ignored')`).run(trace + '-' + kind,
      kind === 'inbound' ? 10 : 110, 'app:team:' + anchor, 's-' + anchor, trace, kind)
  function receipt(anchor: string) {
    const answer = { format: 'html-sandbox-v1', id: anchor, group: true, chat: 'team', bot: 'peer', app: 'app', seq: 1,
      source: anchor, message: 'reply-' + anchor, session: 's-' + anchor, expires: 500, html: '<p>ok</p>' }
    db.prepare(`INSERT INTO live_answers(id,bot,source,message,session,seq,expires,revision,payload)
      VALUES (?, ?, ?, ?, ?, 1, 500, 0, ?)`).run(anchor, answer.bot, anchor, answer.message, answer.session, JSON.stringify(answer))
    audit(anchor, 'inbound')
    audit(anchor, 'reply')
  }
  return { db, topic, status, follow, pending, audit, receipt }
}

describe('topic lifecycle evidence', () => {
  it('upgrades v44 without changing a topic or replaying its events and remains readable by the old schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topic-evidence-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'test.db')
    const migrations = ALL_MIGRATIONS.filter(m => m.version <= 44)
    const original = new BridgeDatabase(file, { migrations })
    original.exec(`INSERT INTO chat_topics(chat_id,topic_anchor,owner_bot_id,created_at_ms,updated_at_ms)
      VALUES ('team','root','bot',1,2)`)
    original.close()
    const upgraded = new BridgeDatabase(file)
    try {
      expect(upgraded.getStats().schemaVersion).toBe(50)
      expect(upgraded.prepare('SELECT * FROM chat_topics').get()).toMatchObject({
        task_outcome: null, task_source_id: null, task_source_at_ms: null, status: 'active', updated_at_ms: 2,
      })
    } finally { upgraded.close() }
    const old = new BridgeDatabase(file, { migrations })
    try { expect(old.prepare('SELECT status FROM chat_topics').get()?.status).toBe('active') } finally { old.close() }
  })

  it.each([46, 47, 49])('upgrades a v%s store without changing the winning receipt', version => {
    const dir = mkdtempSync(join(tmpdir(), 'task-upgrade-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'prior.db')
    const original = new BridgeDatabase(file, { migrations: ALL_MIGRATIONS.filter(m => m.version <= version) })
    original.exec(`INSERT INTO chat_topics(chat_id,topic_anchor,owner_bot_id,created_at_ms,updated_at_ms,
      status,status_reason,task_outcome,task_source_id,task_source_at_ms,latest_session_id)
      VALUES ('team','root','writer',1,3,'done','auto_done','delivered','source',2,'session')`)
    const history = original.listAppliedMigrations()
    original.close()
    const upgraded = new BridgeDatabase(file)
    try {
      expect(upgraded.listAppliedMigrations().filter(m => m.version <= version)).toEqual(history)
      expect(upgraded.prepare('SELECT * FROM chat_topics').get()).toMatchObject({
        status: 'done', task_source_id: 'source', task_source_at_ms: 2, latest_session_id: 'session',
        task_follow_up_error: null, updated_at_ms: 3,
        task_result_started_at_ms: null, task_result_order: null, task_result_session_id: null,
      })
      expect(upgraded.getStats().tableCounts.topic_handoffs).toBe(0)
      expect(upgraded.getStats().tableCounts.topic_admissions).toBe(0)
      expect(upgraded.getStats().tableCounts.topic_delivered_sources).toBe(0)
      expect(upgraded.integrityCheck().ok).toBe(true)
    } finally { upgraded.close() }
  })

  it.each([45, 48])('preserves independent migrations through v%s when adding task evidence', version => {
    const dir = mkdtempSync(join(tmpdir(), 'task-upgrade-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'prior.db')
    // Apps could be installed before any of the topic migrations.
    const migrations = ALL_MIGRATIONS.filter(m => m.version <= version && m.version !== 46 && m.version !== 47)
    const original = new BridgeDatabase(file, { migrations })
    const history = original.listAppliedMigrations()
    original.close()

    const upgraded = new BridgeDatabase(file)
    try {
      expect(upgraded.getStats().schemaVersion).toBe(50)
      const previous = new Set(history.map(m => m.version))
      expect(upgraded.listAppliedMigrations().filter(m => previous.has(m.version))).toEqual(history)
      expect(upgraded.integrityCheck().ok).toBe(true)
    } finally { upgraded.close() }
  })

  it('bounds credited inputs by topic and distinguishes applications and receiving bots', () => {
    const { db, topic } = fixture()
    const key = topic('root')
    const other = topic('root', 'another')
    const peer = { botId: 'peer', larkAppId: 'app', messageId: 'shared' }
    const input = Array.from({ length: 520 }, (_, i) => ({ ...peer, messageId: 'input-' + i }))
    const before = deliveredMessageIds(db, key, peer)
    db.transaction(() => {
      rememberDeliveredSources(db, other, [peer])
      rememberDeliveredSources(db, key, [...input, input.at(-1)!])
    })
    expect(before.size).toBe(0)
    expect(deliveredMessageIds(db, key, peer)).toEqual(new Set(input.slice(-512).map(msg => msg.messageId)))
    expect(deliveredMessageIds(db, key, { ...peer, botId: 'other' }).size).toBe(0)
    expect(deliveredMessageIds(db, key, { ...peer, larkAppId: 'other' }).size).toBe(0)
    db.prepare('DELETE FROM chat_topics WHERE chat_id = ?').run(key.chatId)
    expect(db.getStats().tableCounts.topic_delivered_sources).toBe(1)
    expect(deliveredMessageIds(db, other, peer)).toEqual(new Set([peer.messageId]))
  })

  it('resolves only live work in the original chat, with one result per canonical topic', async () => {
    const { db, topic, follow, pending } = fixture()
    const a = topic('om_a')
    topic('om_a', 'another')
    topic('om_other')
    pending('p', { threadId: 'omt_om_a', rootId: 'om_a' }, 'omt_om_a', 's-om_other')
    pending('q', { threadId: 'omt_om_a' }, 'omt_om_a', undefined, 'recovering')
    follow('r', 'om_a', 's-om_other')
    follow('r2', 'om_a', undefined, 'pending_confirm')
    const { readTopicWork } = await import('../src/storage/topic-evidence.js')
    expect(readTopicWork(db)).toEqual([{ ...a, pending: true, followUp: true }])
    expect(readTopicWork(db, a)).toEqual([{ ...a, pending: true, followUp: true }])
    expect(readTopicWork(db, undefined, { turnId: 'p' })).toEqual([{ ...a, pending: true, followUp: false }])
    expect(readTopicWork(db, undefined, { reminderId: 'r2' })).toEqual([{ ...a, pending: false, followUp: true }])
    db.exec("UPDATE reminders SET status='archived'; DELETE FROM pending_turns")
    expect(readTopicWork(db)).toEqual([])
  })

  it('does not attribute unrelated reminders, quotes, ambiguous sessions or interrupted turns', async () => {
    const { db, topic, follow, pending } = fixture()
    topic('om_a', 'team', 'shared')
    topic('om_b', 'team', 'shared')
    topic('om_c')
    follow('unknown', 'om_elsewhere', 's-om_c')
    follow('shared', undefined, 'shared')
    follow('broadcast', undefined, 's-om_c', 'running', 'chat')
    follow('old', 'om_c', undefined, 'archived')
    pending('quoted', { rootId: 'om_c', messageId: 'om_new' }, 'om_new')
    pending('stale', { threadId: 'omt_om_b' }, 'omt_om_b', undefined, 'interrupted')
    pending('private', { chatType: 'p2p', threadId: 'omt_om_b' }, 'omt_om_b')
    const { readTopicWork } = await import('../src/storage/topic-evidence.js')
    expect(readTopicWork(db)).toEqual([])
    follow('bound', undefined, 's-om_c', 'running')
    expect(readTopicWork(db)).toEqual([{ chatId: 'team', topicAnchor: 'om_c', pending: false, followUp: true }])
  })

  it('follows a unique associated partner session after the latest speaker changes', async () => {
    const { db, topic, follow } = fixture()
    const first = topic('om_first')
    db.exec(`INSERT INTO collab_task_sessions(chat_id,task_anchor,session_id,bot_id,thread_id,first_turn_at_ms,last_activity_ms)
      VALUES ('team','omt_om_first','previous','other','omt_om_first',1,2)`)
    follow('one', undefined, 'previous')
    const { readTopicWork } = await import('../src/storage/topic-evidence.js')
    expect(readTopicWork(db)).toEqual([{ ...first, followUp: true, pending: false }])
  })

  it('requires proof that an explicitly targeted child is an alias of the same session', async () => {
    const { db, topic, follow } = fixture()
    const a = topic('om_a')
    const b = topic('om_b')
    db.exec(`INSERT INTO session_bindings(route_key,session_id,bot_id,lark_app_id,chat_id,workspace_name,
      agent_preset,working_dir,trigger,created_at_ms,last_activity_ms) VALUES
      ('app:team:omt_om_a','s-om_a','other','app','team','','','','mention',1,2);
      INSERT INTO binding_aliases(alias_route_key,primary_route_key)
        VALUES ('app:team:om_child','app:team:omt_om_a')`)
    follow('one','om_child','s-om_a')
    follow('two','om_b','s-om_a')
    follow('three','om_child','s-om_b')
    const { readTopicWork } = await import('../src/storage/topic-evidence.js')
    const find = (reminderId: string) => readTopicWork(db, undefined, { reminderId })
    expect(find('one')).toEqual([{ ...a, followUp: true, pending: false }])
    expect(find('two')).toEqual([{ ...b, followUp: true, pending: false }])
    expect(find('three')).toEqual([])
  })

  it('retains an active reminder’s resolved alias across unbinding, restart and archival', async () => {
    const { db, topic, follow, status } = fixture()
    const a = topic('om_a')
    db.exec(`INSERT INTO session_bindings(route_key,session_id,bot_id,lark_app_id,chat_id,workspace_name,
      agent_preset,working_dir,trigger,created_at_ms,last_activity_ms) VALUES
      ('app:team:omt_om_a','s-om_a','other','app','team','','','','mention',1,2);
      INSERT INTO binding_aliases(alias_route_key,primary_route_key)
        VALUES ('app:team:om_child','app:team:omt_om_a');
      UPDATE chat_topics SET task_outcome='delivered'`)
    follow('audit', 'om_child', 's-om_a')
    const { readTopicWork, reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    const original = db.prepare('SELECT * FROM reminders').get()
    reconcileTopicHistory(db)
    expect(db.prepare('SELECT * FROM reminders').get()).toEqual(original)
    db.exec("DELETE FROM session_bindings; UPDATE chat_topics SET latest_session_id='replacement'")
    expect(readTopicWork(db, a)?.[0]?.followUp).toBe(true)
    expect(reconcileTopicHistory(db)).toBe(0)
    expect(status('om_a')?.status).toBe('active')
    db.exec("UPDATE reminders SET status='archived'")
    expect(reconcileTopicHistory(db)).toBe(1)
    expect(status('om_a')?.status).toBe('done')
    db.exec("UPDATE reminders SET status='scheduled'")
    expect(readTopicWork(db, a)).toEqual([])
  })

  it('tracks only the original unique root until a reminder changes target or is deleted', async () => {
    const { LarkBridgeStore } = await import('../src/store.js')
    const dir = mkdtempSync(join(tmpdir(), 'topic-link-'))
    const store = new LarkBridgeStore(dir)
    onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
    const a = { chatId: 'team', topicAnchor: 'om_one' }
    const b = { chatId: 'second', topicAnchor: 'om_two' }
    const create = (key: typeof a) => store.topicRepo.upsertTopic({ ...key, ownerBotId: 'other', latestSessionId: 'shared' })
    create(a)
    create(b)
    const changes: unknown[] = []
    store.onTopicWorkChanged(({ chatId, topicAnchor }, failed) => changes.push({ chatId, topicAnchor, ...(failed && { failed }) }))
    const item = store.upsertReminder({
      id: 'assignment', title: '复查', prompt: '检查', scheduledAt: '2026-01-01T12:00:00Z',
      status: 'scheduled', createdAtMs: 20, updatedAtMs: 20,
      origin: { botId: 'other', chatType: 'group', chatId: a.chatId, deliveryMode: 'thread', sourceSessionId: 'shared' },
    })
    store.db.exec("UPDATE chat_topics SET latest_session_id='new' WHERE chat_id='team'")
    create({ ...a, topicAnchor: 'om_third' })
    const { readTopicWork } = await import('../src/storage/topic-evidence.js')
    store.upsertReminder({ ...item, status: 'running' })
    expect(readTopicWork(store.db)).toEqual([{ ...a, pending: false, followUp: true }])
    const moved = store.upsertReminder({ ...item, origin: { ...item.origin, chatId: b.chatId } })
    expect(readTopicWork(store.db)).toEqual([{ ...b, pending: false, followUp: true }])
    store.upsertReminder({ ...moved, status: 'archived', resolution: 'error', archivedAtMs: 40 })
    store.upsertReminder(item)
    store.deleteReminder(item.id)
    expect(changes).toEqual([a, a, b, { ...b, failed: true },
      { ...a, topicAnchor: 'om_third' }, { ...a, topicAnchor: 'om_third' }])
    expect(readTopicWork(store.db)).toEqual([])
  })

  it.each(['before', 'after'])('matches an app-only stop %s the acknowledgement to the sending batch', async order => {
    const { db, topic } = fixture()
    const key = topic('root', 'team', 'session')
    const { TopicRepo } = await import('../src/storage/topic-repo.js')
    const { trackHandoff, terminateHandoff, hasTerminalHandoff, pendingHandoffTriggers } =
      await import('../src/storage/topic-handoffs.js')
    const repo = new TopicRepo(db)
    const receiver = { senderType: 'bot' as const, botId: 'reviewer', larkAppId: 'cli_review', messageId: 'transfer' }
    const acknowledge = () => trackHandoff(db, repo, {
      id: 'dispatch', kind: 'handoff', mode: 'feishu', chatId: key.chatId, threadId: 'omt_root',
      fromBotId: 'writer', fromSessionId: 'sender-session', triggerMessageId: receiver.messageId,
      status: 'ok', summary: 'review', createdAtMs: 100,
    }, { targetAppId: receiver.larkAppId, sourceIds: ['first', 'latest'] })
    if (order === 'after') acknowledge()
    expect(terminateHandoff(db, key, receiver, 'other')).toBe(false)
    expect(terminateHandoff(db, key, { ...receiver, larkAppId: 'cli_other' }, 'writer')).toBe(false)
    if (order === 'after') expect(pendingHandoffTriggers(db, key, receiver)).toEqual(new Set(['transfer']))
    expect(terminateHandoff(db, key, receiver, 'writer')).toBe(order === 'after')
    if (order === 'before') acknowledge()
    acknowledge()
    expect(pendingHandoffTriggers(db, key, receiver).size).toBe(0)
    for (const source of ['first', 'latest']) {
      expect(hasTerminalHandoff(db, key, source, 'sender-session')).toBe(true)
      expect(hasTerminalHandoff(db, key, source, 'another-session')).toBe(false)
    }
    expect(hasTerminalHandoff(db, key, 'next-turn', 'sender-session')).toBe(false)
  })

  it('bounds early receipts independently and cannot complete on overflow or audit pruning', async () => {
    const { db, topic, status } = fixture()
    const key = topic('root', 'team', 'session')
    const { TopicRepo } = await import('../src/storage/topic-repo.js')
    const { trackHandoff, receiveHandoff } = await import('../src/storage/topic-handoffs.js')
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    const repo = new TopicRepo(db)
    repo.recordTaskOutcome(key, 'delivered')
    const receive = (messageId: string) => receiveHandoff(db, key, {
      senderType: 'bot', messageId, botId: 'reviewer', larkAppId: 'cli_review',
    })
    db.transaction(() => {
      for (let i = 0; i < 520; i++) {
        trackHandoff(db, repo, {
          id: 'event-' + i, kind: 'handoff', mode: 'feishu', chatId: key.chatId, threadId: 'omt_root',
          fromBotId: 'writer', toBotId: 'reviewer', triggerMessageId: 'transfer-' + i,
          status: 'ok', summary: 'review', createdAtMs: 100,
        }, {})
        receive('unrelated-' + i)
      }
    })
    expect(db.getStats().tableCounts.topic_handoffs).toBe(512 + 512 + 1)
    reconcileTopicHistory(db)
    expect(status('root')).toMatchObject({ status: 'active', status_reason: 'handoff' })
    db.transaction(() => { for (let i = 0; i < 512; i++) receive('transfer-' + i) })
    reconcileTopicHistory(db)
    expect(status('root')?.status).toBe('unverified')
    expect(reconcileTopicHistory(db)).toBe(0)
    repo.updateStatus(key.chatId, key.topicAnchor, 'done', { reason: 'manual_done', closedAtMs: 200 })
    expect(db.getStats().tableCounts.topic_handoffs).toBe(0)
  })

  it('separates abandoned waits from manual closes and retains their outstanding follow-ups', async () => {
    const { db, topic, follow, status } = fixture()
    topic('abandoned')
    topic('tracked')
    db.exec("UPDATE chat_topics SET status='waiting',status_reason='pending_interaction'")
    follow('continue', 'tracked')
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    reconcileTopicHistory(db)
    expect(status('abandoned')).toMatchObject({ status: 'failed', status_reason: 'interrupted' })
    expect(status('tracked')).toMatchObject({ status: 'active', status_reason: 'follow_up_failed' })
  })

  it('requires a final receipt and one matching unambiguous trace, independent of age or reaction', async () => {
    const { db, topic, status, receipt, audit } = fixture()
    for (const key of ['ok', 'conflict', 'late', 'hop', 'revoked', 'wrong', 'two']) {
      topic(key)
      receipt(key)
    }
    topic('other-session')
    receipt('other-session')
    db.exec(`INSERT INTO audit_events(id,timestamp_ms,bot_id,chat_id,route_key,session_id,trace_id,kind,summary)
      VALUES ('next',120,'other','team','app2:team:omt_other-session','different','new','inbound',''),
             ('error',130,'other','team','app2:team:omt_other-session','different','new','error','')`)
    topic('unknown')
    audit('unknown', 'inbound')
    audit('unknown', 'reply')
    audit('conflict', 'error')
    audit('late', 'inbound', 'later')
    db.exec(`UPDATE chat_topics SET status_reaction_emoji='DONE' WHERE topic_anchor='unknown';
      UPDATE chat_topics SET turn_count=2 WHERE topic_anchor='two';
      UPDATE live_answers SET payload=json_set(payload, '$.chat', 'other') WHERE id='wrong';
      INSERT INTO peer_collab_events(id,kind,mode,chat_id,thread_anchor,from_bot_id,status,created_at_ms)
        VALUES ('hop','handoff','local','team','hop','peer','ok',120);
      INSERT INTO outbound_card_contents(message_id,bot_id,chat_id,text,updated_at_ms)
        VALUES ('reply-revoked','peer','team','',200)`)
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    reconcileTopicHistory(db)
    expect(status('ok')).toMatchObject({ status: 'done', task_outcome: 'delivered', status_reason: 'auto_done',
      updated_at_ms: 100, closed_at_ms: null })
    for (const key of ['conflict', 'late', 'hop', 'revoked', 'wrong', 'unknown', 'two', 'other-session']) {
      expect(status(key), key).toMatchObject({ status: 'unverified', status_reason: 'history' })
    }
    db.exec('DELETE FROM audit_events; DELETE FROM live_answers')
    reconcileTopicHistory(db)
    expect(status('ok')?.status).toBe('done')
  })

  it('preserves manual decisions and re-evaluates unfinished work without replaying prior effects', async () => {
    const { db, topic, status, follow, pending } = fixture()
    topic('done')
    topic('reopened', 'team', 'reopened', 'console_reopen')
    for (const key of ['queued','crash','later','failed']) topic(key)
    pending('p', { rootId: 'queued', threadId: 'omt_queued' }, 'omt_queued')
    follow('due', 'later')
    follow('stale', 'done')
    db.exec(`UPDATE chat_topics SET status='done', status_reason='board_done', closed_at_ms=200 WHERE topic_anchor='done';
      UPDATE chat_topics SET task_outcome='running' WHERE topic_anchor IN ('queued','crash');
      UPDATE chat_topics SET task_outcome='delivered' WHERE topic_anchor='later';
      UPDATE chat_topics SET task_outcome='failed' WHERE topic_anchor='failed'`)
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    reconcileTopicHistory(db)
    expect(status('done')).toMatchObject({ status: 'done', status_reason: 'board_done', closed_at_ms: 200 })
    expect(status('reopened')).toMatchObject({ status: 'active', task_outcome: 'manual_reopen' })
    expect(status('queued')?.status).toBe('active')
    expect(status('crash')).toMatchObject({ status: 'failed', status_reason: 'interrupted' })
    expect(status('failed')?.status).toBe('failed')
    expect(status('later')?.status).toBe('active')
    db.exec("UPDATE reminders SET status='archived'; DELETE FROM pending_turns")
    reconcileTopicHistory(db)
    expect(status('later')?.status).toBe('done')
    expect(status('queued')?.status).toBe('failed')
  })

  it('retains an interrupted result behind a follow-up and leaves an unrelated completed topic alone', async () => {
    const { db, topic, status, follow, pending } = fixture()
    for (const root of ['legacy', 'interrupted', 'active', 'reliable']) topic(root)
    pending('old', { threadId: 'omt_legacy' }, 'omt_legacy', 's-legacy', 'interrupted')
    pending('remaining', { threadId: 'omt_active' }, 'omt_active')
    follow('due', 'interrupted')
    db.exec(`UPDATE chat_topics SET task_outcome='running' WHERE topic_anchor IN ('active','interrupted');
      UPDATE chat_topics SET task_outcome='delivered',status='done',status_reason='auto_done' WHERE topic_anchor='reliable'`)
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    reconcileTopicHistory(db)
    expect(status('legacy')).toMatchObject({ status: 'failed', task_outcome: 'interrupted' })
    expect(status('interrupted')).toMatchObject({ status: 'active', task_outcome: 'interrupted', status_reason: 'follow_up_failed' })
    expect(status('active')).toMatchObject({ status: 'active', task_outcome: 'running' })
    expect(status('reliable')).toMatchObject({ status: 'done', task_outcome: 'delivered' })
    db.exec("DELETE FROM reminders")
    reconcileTopicHistory(db)
    expect(status('interrupted')?.status).toBe('failed')
  })

  it('reclassifies 1,500 synthetic records in batches without changing events, cards or original timestamps', async () => {
    const { db, topic, receipt, follow } = fixture()
    db.transaction(() => {
      for (let n = 1; n <= 300; n++) {
        topic('sent' + n)
        receipt('sent' + n)
        topic('due' + n)
        follow('work' + n, 'due' + n)
        topic('unknown' + n, 'other')
        topic('abandoned' + n)
        topic('manual' + n)
      }
      db.exec(`UPDATE chat_topics SET status='waiting', status_reason='approval' WHERE topic_anchor GLOB 'abandoned*';
        UPDATE chat_topics SET status='done', status_reason='command_done', closed_at_ms=200
          WHERE topic_anchor GLOB 'manual*'`)
    })
    const fingerprint = () => db.prepare(`SELECT
      (SELECT count(*) FROM chat_topics) AS total,
      (SELECT sum(updated_at_ms) FROM chat_topics) AS updated,
      (SELECT group_concat(id ORDER BY seq) FROM audit_events) AS audits,
      (SELECT group_concat(id ORDER BY id) FROM live_answers) AS cards,
      (SELECT group_concat(id ORDER BY id) FROM reminders) AS reminders`).get()
    const counts = () => Object.fromEntries(db.prepare(
      'SELECT status,count(*) AS n FROM chat_topics GROUP BY status',
    ).all().map(row => [row.status, row.n]))
    const snapshot = fingerprint()
    expect(counts()).toEqual({ active: 900, waiting: 300, done: 300 })
    const { reconcileTopicHistory } = await import('../src/storage/topic-evidence.js')
    const before = db.getPerfSnapshot().totalQueries
    expect(reconcileTopicHistory(db)).toBe(1200)
    expect(db.getPerfSnapshot().totalQueries - before).toBeLessThan(30)
    expect(counts()).toEqual({ active: 300, done: 600, failed: 300, unverified: 300 })
    expect(reconcileTopicHistory(db)).toBe(0)
    expect(fingerprint()).toEqual(snapshot)
    expect(snapshot?.total).toBe(1500)
  })
})
