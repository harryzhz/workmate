import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FEISHU_CARD_FALLBACK_TEXT,
  LarkBotConfigSchema,
  LarkBotTransport,
  OUTBOUND_CARD_TEXT_MAX_CHARS,
} from '@workmate/channel-lark'
import {
  OUTBOUND_CARD_MAX_ROWS,
  OUTBOUND_CARD_RETENTION_MS,
  OutboundCardRepo,
} from '../src/storage/outbound-card-repo.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-card-repo-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Migration 032 & OutboundCardRepo (cross-bot persistent card backfill)', () => {
  it('applies migration 032, persists outbound card contents across store restarts, and shares across bots', async () => {
    const dir = makeTempDir()
    const store1 = new LarkBridgeStore(dir)
    const fields = ['更新后的真实 Markdown 正文', '```js', 'const a = 1', '```', 'workmate-page 是本文介绍的标记。', '公开尾句']
    const botA = LarkBotConfigSchema.parse({
      id: 'bot-a',
      name: 'Alpha',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: dir,
    })
    const botB = LarkBotConfigSchema.parse({
      id: 'bot-b',
      name: 'Beta',
      larkAppId: 'cli_b',
      larkAppSecret: 'sec_b',
      defaultWorkingDir: dir,
    })

    try {
      expect(store1.getStorageStats().schemaVersion).toBe(48)
      expect(store1.getStorageStats().tableCounts.outbound_card_contents).toBe(0)

      const transportA = new LarkBotTransport(
        botA,
        { onMessage: () => {} },
        { outboundMessageStore: store1.outboundCardRepo },
      )
      ;(transportA as unknown as { client: Record<string, unknown> }).client = {
        im: {
          message: {
            create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_shared_1' } })),
            patch: vi.fn(async () => ({ code: 0 })),
          },
        },
      }

      await transportA.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: 'oc_team',
        msgType: 'interactive',
        content: JSON.stringify({
          schema: '2.0',
          body: { elements: [{ tag: 'markdown', content: '初始内容' }] },
        }),
      })
      await transportA.patchMessageCard('om_shared_1', {
        schema: '2.0',
        body: { elements: fields.map(content => ({ tag: 'markdown', content })) },
      })
    } finally {
      store1.close()
    }

    // Reopen SQLite after hot-reload / restart and verify Bot B reads Bot A's card text
    const store2 = new LarkBridgeStore(dir)
    try {
      const transportB = new LarkBotTransport(
        botB,
        { onMessage: () => {} },
        { outboundMessageStore: store2.outboundCardRepo },
      )
      ;(transportB as unknown as { client: Record<string, unknown> }).client = {
        im: {
          message: {
            list: vi.fn(async () => ({
              data: {
                has_more: false,
                items: [
                  {
                    message_id: 'om_shared_1',
                    chat_id: 'oc_team',
                    msg_type: 'interactive',
                    create_time: '1700000001000',
                    sender: { id: 'ou_bot_a', sender_type: 'app' },
                    body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                  },
                ],
              },
            })),
          },
        },
      }
      const list = await transportB.listMessages({ chatId: 'oc_team' })
      expect(list).toHaveLength(1)
      expect(list[0]?.text).toBe(fields.join('\n\n'))
    } finally {
      store2.close()
    }
  })

  it('keeps old rows unmarked and returns sanitization only for visible rows after upgrade and restart', () => {
    const path = join(makeTempDir(), 'workmate.db')
    const legacy = new BridgeDatabase(path, { migrations: ALL_MIGRATIONS.filter(m => m.version <= 42) })
    const entry = { botId: 'bot', chatId: 'room', updatedAtMs: Date.now() }
    try {
      legacy.prepare(`INSERT INTO outbound_card_contents (message_id, bot_id, chat_id, text, updated_at_ms)
        VALUES ('old', 'bot', 'room', '旧正文', ?)`).run(entry.updatedAtMs)
    } finally {
      legacy.close()
    }

    const upgraded = new BridgeDatabase(path)
    try {
      const repo = new OutboundCardRepo(upgraded)
      repo.record({ ...entry, messageId: 'new', text: '新正文', sanitizedV: 1 })
      repo.record({ ...entry, messageId: 'other', chatId: 'other', text: '其他群', sanitizedV: 1 })
      repo.record({ ...entry, messageId: 'new', botId: 'other', text: '冲突' })
    } finally {
      upgraded.close()
    }

    const reopened = new BridgeDatabase(path)
    try {
      const repo = new OutboundCardRepo(reopened)
      const read = () => {
        const sanitized = new Set<string>()
        const rows = repo.getMany(['old', 'new', 'other'], 'room', id => sanitized.add(id))
        return { rows: Object.fromEntries(rows), sanitized: [...sanitized] }
      }
      expect(read()).toEqual({ rows: { old: '旧正文', new: '新正文' }, sanitized: ['new'] })
      repo.record({ ...entry, messageId: 'new', text: '未标记' })
      repo.record({ ...entry, messageId: 'old', text: '已重新提取', sanitizedV: 2 })
      expect(read()).toEqual({ rows: { old: '已重新提取', new: '未标记' }, sanitized: ['old'] })
      repo.recall('old', 'peer', 'room')
      repo.record({ ...entry, messageId: 'old', text: '迟到正文', sanitizedV: 1 })
      expect(read()).toEqual({ rows: { new: '未标记' }, sanitized: [] })
    } finally {
      reopened.close()
    }
  })

  it('requires a matching stored body even after reopening an early v43 database or a legacy PATCH', () => {
    const path = join(makeTempDir(), 'workmate.db')
    const entry = { messageId: 'card', botId: 'bot', chatId: 'room', updatedAtMs: Date.now(), sanitizedV: 1 }
    const sql = 'ALTER TABLE outbound_card_contents ADD COLUMN sanitized_v INTEGER NOT NULL DEFAULT 0'
    const migrations = ALL_MIGRATIONS.map(m => m.version === 43 ? { ...m, sql } : m)
    const early = new BridgeDatabase(path, { migrations })
    try {
      early.prepare(`INSERT INTO outbound_card_contents (message_id, bot_id, chat_id, text, updated_at_ms, sanitized_v)
        VALUES ('card', 'bot', 'room', '旧版正文', ?, 1)`).run(entry.updatedAtMs)
    } finally {
      early.close()
    }

    const upgraded = new BridgeDatabase(path)
    const verified = vi.fn()
    try {
      const repo = new OutboundCardRepo(upgraded)
      expect(repo.getMany(['card'], 'room', verified).get('card')).toBe('旧版正文')
      expect(verified).not.toHaveBeenCalled()
      repo.record({ ...entry, text: '长'.repeat(OUTBOUND_CARD_TEXT_MAX_CHARS + 1) })
      expect(repo.getMany(['card'], 'other', verified).size).toBe(0)
      expect(verified).not.toHaveBeenCalled()
      expect(repo.getMany(['card'], 'room', verified).get('card')).toMatch(/…$/)
      expect(verified).toHaveBeenCalledExactlyOnceWith('card')
      // A v42 writer only updates the body and leaves newer metadata untouched.
      upgraded.prepare("UPDATE outbound_card_contents SET text = '旧程序覆盖' WHERE message_id = 'card'").run()
    } finally {
      upgraded.close()
    }

    const reopened = new BridgeDatabase(path)
    try {
      const repo = new OutboundCardRepo(reopened)
      verified.mockClear()
      expect(repo.getMany(['card'], 'room', verified).get('card')).toBe('旧程序覆盖')
      expect(verified).not.toHaveBeenCalled()
      repo.record({ ...entry, text: '新正文' })
      repo.getMany(['card'], 'room', verified)
      expect(verified).toHaveBeenCalledExactlyOnceWith('card')
      repo.recall('card', 'peer', 'room')
      expect(reopened.prepare('SELECT text, sanitized_hash FROM outbound_card_contents').get())
        .toEqual({ text: '', sanitized_hash: null })
    } finally {
      reopened.close()
    }
  })

  it('preserves leading indentation for public fence examples and removes split sources in old rows', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const entry = { messageId: 'example', chatId: 'room', botId: 'bot', updatedAtMs: Date.now() }
    const bot = LarkBotConfigSchema.parse({ id: 'bot', name: 'Test', larkAppId: 'example',
      larkAppSecret: 'sec_test', defaultWorkingDir: dir })
    try {
      const transport = new LarkBotTransport(bot, { onMessage() {} }, { outboundMessageStore: store.outboundCardRepo })
      const item = { message_id: entry.messageId, chat_id: entry.chatId, msg_type: 'interactive',
        sender: { sender_type: 'app' }, body: { content: '{}' } }
      const get = async () => ({ code: 0, data: { items: [item] } })
      Object.assign(transport, { client: { im: { message: { get } } } })
      const text = '    ```workmate-page\n    公开示例\n    ```'
      store.outboundCardRepo.record({ ...entry, text, sanitizedV: 1 })
      expect((await transport.getMessageDetail(entry.messageId))?.text).toBe(text)
      store.db.prepare('UPDATE outbound_card_contents SET text = ? WHERE message_id = ?')
        .run(['公开结论', '`', '`workmate-page', 'privateSource'].join('\n\n'), entry.messageId)
      expect((await transport.getMessageDetail(entry.messageId))?.text).toBe('公开结论')
    } finally {
      store.close()
    }
  })

  it('enforces bounded 30-day retention and 5,000-row rolling cap using updated_at_ms index', () => {
    expect(OUTBOUND_CARD_MAX_ROWS).toBe(5_000)
    expect(OUTBOUND_CARD_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000)

    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    try {
      const repo = new OutboundCardRepo(store.db, {
        maxRows: 5,
        retentionMs: 1_000,
        pruneEveryWrites: 2,
      })

      const baseNow = 1_700_000_000_000
      // Insert expired row + 7 fresh rows
      repo.record({ messageId: 'om_expired', botId: 'bot-a', text: 'old', updatedAtMs: baseNow - 5_000 })
      for (let i = 1; i <= 7; i += 1) {
        repo.record({
          messageId: `om_${i}`,
          botId: 'bot-a',
          chatId: 'oc_team',
          text: `msg-${i}`,
          updatedAtMs: baseNow + i * 10,
        })
      }
      // Explicit prune at latest timestamp caps strictly to 5 newest rows
      repo.prune(baseNow + 100)
      expect(repo.count()).toBe(5)

      const fetched = repo.getMany([
        'om_expired',
        'om_1',
        'om_2',
        'om_3',
        'om_4',
        'om_5',
        'om_6',
        'om_7',
      ])
      expect(fetched.has('om_expired')).toBe(false)
      expect(fetched.has('om_1')).toBe(false)
      expect(fetched.has('om_2')).toBe(false)
      expect(fetched.get('om_3')).toBe('msg-3')
      expect(fetched.get('om_7')).toBe('msg-7')
    } finally {
      store.close()
    }
  })
})

it('projects old cache rows and audit summaries safely, and persists recall across a restart or a late send', () => {
  const dir = makeTempDir()
  const first = new LarkBridgeStore(dir)
  const grant = encodeURIComponent(encodeURIComponent('https://example.org/workmate-apps#grantMarker'))
  const entry = { messageId: 'om_existing', chatId: 'oc_source', botId: 'bot-a', text: '公开正文 ' + grant, updatedAtMs: Date.now() }
  try {
    const repo = first.outboundCardRepo
    repo.record(entry)
    const saved = first.db.prepare('SELECT text FROM outbound_card_contents WHERE message_id = ?').get(entry.messageId)
    expect(JSON.stringify(saved)).not.toContain('grantMarker')
    first.db.prepare('UPDATE outbound_card_contents SET text = ?').run(entry.text)
    expect(repo.getMany([entry.messageId], entry.chatId).get(entry.messageId)).not.toContain('grantMarker')
    repo.record({ ...entry, chatId: 'oc_other', text: '错误群' })
    repo.record({ ...entry, botId: 'other', text: '错误伙伴' })
    expect(repo.getMany([entry.messageId], 'oc_other').size).toBe(0)
    expect(repo.getMany([entry.messageId], entry.chatId).get(entry.messageId)).toContain('公开正文')
    repo.recall(entry.messageId, 'other', entry.chatId)
    repo.recall('om_late', entry.botId, entry.chatId)
    const event = first.recordEvent({ kind: 'error', botId: entry.botId, summary: entry.text })
    expect(event.summary).not.toContain('grantMarker')
    first.db.prepare('UPDATE audit_events SET summary = ? WHERE id = ?').run(entry.text, event.id)
    expect(first.listEvents()[0]?.summary).not.toContain('grantMarker')
  } finally {
    first.close()
  }

  const second = new LarkBridgeStore(dir)
  try {
    const repo = second.outboundCardRepo
    for (const messageId of [entry.messageId, 'om_late']) {
      repo.record({ ...entry, messageId, text: '迟到正文' })
      expect(repo.isRecalled(messageId)).toBe(true)
      expect(repo.getMany([messageId]).size).toBe(0)
    }
  } finally {
    second.close()
  }
})

it.each(['timer', 'shutdown'])('masks a confirmed deletion across readers until %s persists it', path => {
  const dir = makeTempDir()
  const store = new LarkBridgeStore(dir)
  const repo = store.outboundCardRepo
  const otherReader = new OutboundCardRepo(store.db)
  const entry = { messageId: 'early', botId: 'partner', chatId: 'room', text: '旧正文', updatedAtMs: Date.now() }
  const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    repo.record(entry)
    store.db.exec('PRAGMA query_only=ON')
    repo.recall('early', 'partner', 'room', 'confirmed-delete')
    expect(otherReader.isRecalled('early')).toBe(true)
    expect(otherReader.isRecalled('early', { chatId: 'room' })).toBe(true)
    expect(otherReader.isRecalled('early', { chatId: 'room', botId: 'peer' })).toBe(false)
    expect(otherReader.isRecalled('early', { chatId: 'other' })).toBe(false)
    expect(otherReader.recalledIds(['early', 'other'])).toEqual(new Set(['early']))
    expect(otherReader.getMany(['early'], 'room').size).toBe(0)
    expect(() => otherReader.record({ ...entry, text: '迟到正文' })).not.toThrow()
    if (path === 'shutdown') {
      vi.advanceTimersByTime(60_000)
      expect(vi.getTimerCount()).toBe(0)
    }
    expect(warnings).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('缓存'))
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/early|partner|room|旧正文/)
    store.db.exec('PRAGMA query_only=OFF')
    if (path === 'timer') {
      vi.advanceTimersByTime(1000)
      expect(store.db.prepare('SELECT text FROM outbound_card_contents').get()?.text).toBe('')
      expect(vi.getTimerCount()).toBe(0)
    }
  } finally {
    store.close()
    vi.useRealTimers()
    warnings.mockRestore()
  }
  const reopened = new LarkBridgeStore(dir)
  try {
    expect(reopened.outboundCardRepo.isRecalled('early', entry)).toBe(true)
    expect(reopened.outboundCardRepo.getMany(['early']).size).toBe(0)
  } finally {
    reopened.close()
  }
})

it('does not let a delayed self-delete replace an independent recall, a new card or another chat', () => {
  const store = new LarkBridgeStore(makeTempDir())
  const repo = store.outboundCardRepo
  const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  const entry = { messageId: 'card', botId: 'partner', chatId: 'room', text: '新正文', updatedAtMs: Date.now() }
  try {
    repo.record(entry)
    repo.record({ ...entry, messageId: 'unrelated', chatId: 'elsewhere' })
    store.db.exec('PRAGMA query_only=ON')
    for (const id of ['early', 'card', 'unrelated']) repo.recall(id, 'partner', 'room', 'confirmed-delete')
    expect(repo.getMany(['unrelated'], 'elsewhere').get('unrelated')).toBe(entry.text)
    store.db.exec('PRAGMA query_only=OFF')
    repo.recall('early', 'peer', 'room')
    store.db.prepare("UPDATE outbound_card_contents SET updated_at_ms = ? WHERE message_id = 'card'").run(Date.now() + 1)
    repo.flushRecalls()
    expect(repo.isRecalled('early', { chatId: 'room', botId: 'peer' })).toBe(true)
    expect(repo.isRecalled('early', { chatId: 'room', botId: 'partner' })).toBe(false)
    expect(repo.getMany(['card'], 'room').get('card')).toBe(entry.text)
    expect(repo.getMany(['unrelated'], 'elsewhere').get('unrelated')).toBe(entry.text)
  } finally {
    store.close()
    warnings.mockRestore()
  }
})

it('persists other confirmed deletions while one marker is temporarily rejected', () => {
  const store = new LarkBridgeStore(makeTempDir())
  const repo = store.outboundCardRepo
  const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  try {
    store.db.exec(`CREATE TEMP TRIGGER fail_first BEFORE INSERT ON outbound_card_contents
      WHEN NEW.message_id = 'first' BEGIN SELECT RAISE(FAIL, 'private reason'); END`)
    repo.recall('first', 'partner', 'room', 'confirmed-delete')
    repo.recall('second', 'partner', 'room', 'confirmed-delete')
    expect(repo.isRecalled('first')).toBe(true)
    expect(store.db.prepare('SELECT message_id, text FROM outbound_card_contents').all())
      .toEqual([{ message_id: 'second', text: '' }])
    expect(JSON.stringify(warnings.mock.calls)).not.toContain('private reason')
    store.db.exec('DROP TRIGGER fail_first')
    repo.flushRecalls()
    expect(repo.count()).toBe(2)
  } finally {
    store.close()
    warnings.mockRestore()
  }
})
