import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FEISHU_CARD_FALLBACK_TEXT,
  LarkBotConfigSchema,
  LarkBotTransport,
} from '@workmate/channel-lark'
import {
  OUTBOUND_CARD_MAX_ROWS,
  OUTBOUND_CARD_RETENTION_MS,
  OutboundCardRepo,
} from '../src/storage/outbound-card-repo.js'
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
      expect(store1.getStorageStats().schemaVersion).toBe(42)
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
        body: { elements: [{ tag: 'markdown', content: '更新后的真实 Markdown 正文' }] },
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
      expect(list[0]?.text).toBe('更新后的真实 Markdown 正文')
    } finally {
      store2.close()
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
      store.outboundCardRepo.record({ ...entry, text })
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
  const grant = encodeURIComponent(encodeURIComponent('https://example.org/workmate-live#grantMarker'))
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
