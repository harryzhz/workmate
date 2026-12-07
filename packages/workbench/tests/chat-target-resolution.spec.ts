import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ScheduleNotifier, type HostScheduleService, type ScheduleEntryLike } from '../src/schedule-notifier.js'
import { buildCrossBotGroupNameIndex } from '../src/storage/chat-target-resolver.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

function createFakeContext() {
  return {
    on: () => () => {},
    get: () => undefined,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    sessions: {},
  } as unknown as Context
}

describe('ChatTargetResolver, ScheduleNotifier & Reminder P2P target display', () => {
  const tempDirs: string[] = []

  function makeStore(): LarkBridgeStore {
    const dir = mkdtempSync(join(tmpdir(), 'workmate-target-res-'))
    tempDirs.push(dir)
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'bot-a',
      name: '助手A',
      larkAppId: 'cli_test_a',
      larkAppSecret: 'sec_test_a',
      defaultWorkingDir: '/Users/demo/workspace',
    })
    store.upsertBot({
      id: 'bot-b',
      name: '助手B',
      larkAppId: 'cli_test_b',
      larkAppSecret: 'sec_test_b',
      defaultWorkingDir: '/Users/demo/workspace',
    })
    return store
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('resolves legacy P2P schedule bindings without stored metadata via session bindings, telemetry, and sender profiles', async () => {
    const store = makeStore()
    try {
      store.upsertGroup({
        key: 'bot-a:oc_team',
        botId: 'bot-a',
        chatId: 'oc_team',
        chatName: '研发协作群',
      })

      // Case 1: Active P2P binding missing user_name + telemetry_sender_profiles has name
      store.upsertBinding({
        routeKey: 'cli_test_a:oc_p2p_lin:p2p',
        botId: 'bot-a',
        botName: '助手A',
        larkAppId: 'cli_test_a',
        chatType: 'p2p',
        chatId: 'oc_p2p_lin',
        userOpenId: 'ou_lin',
        workspaceName: 'demo',
        sessionId: 'sess-p2p-lin',
        agentPreset: 'codex',
        workingDir: '/Users/demo/workspace',
        trigger: 'p2p',
        createdAtMs: 1_000,
        lastActivityMs: 2_000,
      })
      store.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_lin',
        unionId: 'on_lin',
        name: '林晓',
        senderType: 'user',
      })

      // Case 2: No active binding, only telemetry usage events with union_id & sender_name
      store.recordUsageEvent({
        id: 'evt-p2p-alex',
        timestampMs: 5_000,
        recordKind: 'inbound',
        botId: 'bot-a',
        chatId: 'oc_p2p_alex',
        chatType: 'p2p',
        sessionId: 'sess-p2p-alex',
        senderId: 'on_alex',
        senderName: 'Alex Chen',
        senderType: 'user',
        trigger: 'p2p',
      })

      // Case 3: Cross-bot union_id profile lookup when telemetry sender_name is empty
      store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_sam_b',
        unionId: 'on_sam',
        name: 'Sam',
        senderType: 'user',
      })
      store.recordUsageEvent({
        id: 'evt-p2p-sam',
        timestampMs: 6_000,
        recordKind: 'inbound',
        botId: 'bot-a',
        chatId: 'oc_p2p_sam',
        chatType: 'p2p',
        sessionId: 'sess-p2p-sam',
        senderId: 'on_sam',
        senderName: '',
        senderType: 'user',
        trigger: 'p2p',
      })

      // Case 4: Managed session P2P with no sender name anywhere -> still p2p (never raw oc_ as group)
      store.upsertManagedSession({
        sessionId: 'sess-p2p-anon',
        botId: 'bot-a',
        chatId: 'oc_p2p_anon',
        routeKey: 'cli_test_a:oc_p2p_anon:p2p',
        trigger: 'p2p',
        createdAtMs: 1_000,
        lastActivityMs: 2_000,
      })

      // Case 5: Historical group only present in group_traffic (not in groups or discoveredChats)
      store.recordMetric({
        botId: 'bot-a',
        chatId: 'oc_hist_group',
        chatName: '历史项目群',
        chatType: 'group',
        kind: 'inbound',
      })

      // Legacy bindings stored with bare { botId, chatId }
      store.upsertScheduleBinding({
        scheduleId: 'sched-p2p-lin',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_lin' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      store.upsertScheduleBinding({
        scheduleId: 'sched-mixed',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_team' },
          { botId: 'bot-a', chatId: 'oc_p2p_alex' },
          { botId: 'bot-a', chatId: 'oc_p2p_sam' },
          { botId: 'bot-a', chatId: 'oc_p2p_anon' },
          { botId: 'bot-a', chatId: 'oc_hist_group' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })

      const entries: ScheduleEntryLike[] = [
        {
          id: 'sched-p2p-lin',
          kind: 'weekly',
          title: '工作日打卡提醒',
          prompt: '提醒打卡',
          status: 'active',
          scheduledAt: '2026-12-01T12:00:00.000Z',
          time: '20:00:00',
          weekdays: [1, 2, 3, 4, 5],
          target: { kind: 'new' },
          involvedSessionIds: [],
        },
        {
          id: 'sched-mixed',
          kind: 'daily',
          title: '多目标汇总',
          prompt: '输出日报',
          status: 'active',
          scheduledAt: '2026-12-01T12:00:00.000Z',
          time: '18:00:00',
          target: { kind: 'new' },
          involvedSessionIds: [],
        },
        {
          id: 'sched-inferred-p2p',
          kind: 'daily',
          title: '私聊隐式回传任务',
          prompt: '检查进度',
          status: 'active',
          scheduledAt: '2026-12-01T13:00:00.000Z',
          time: '21:00:00',
          target: { kind: 'session', sessionId: 'sess-p2p-lin' },
          involvedSessionIds: ['sess-p2p-lin'],
        },
      ]

      const fakeScheduleService: HostScheduleService = {
        catalog: async () => entries,
        view: async ({ id }) => entries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
        run: async ({ id }) => entries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
      }
      const ctx = createFakeContext()
      ;(ctx as unknown as { get: (k: string) => unknown }).get = (k: string) =>
        k === 'schedule' ? fakeScheduleService : undefined

      const notifier = new ScheduleNotifier({
        ctx,
        store,
        workspaces: { attachSession: async () => {}, archiveSession: async () => {} } as unknown as WorkspaceGrouping,
        sendScheduleMessage: async () => {},
      })

      const res = await notifier.listViews()
      expect(res.available).toBe(true)

      const linView = res.schedules.find((s) => s.id === 'sched-p2p-lin')!
      expect(linView.binding.targets).toEqual([
        {
          botId: 'bot-a',
          chatId: 'oc_p2p_lin',
          chatType: 'p2p',
          userOpenId: 'ou_lin',
          userName: '林晓',
        },
      ])

      const mixedView = res.schedules.find((s) => s.id === 'sched-mixed')!
      expect(mixedView.binding.targets).toEqual([
        { botId: 'bot-a', chatId: 'oc_team', chatType: 'group', chatName: '研发协作群' },
        { botId: 'bot-a', chatId: 'oc_p2p_alex', chatType: 'p2p', userName: 'Alex Chen' },
        { botId: 'bot-a', chatId: 'oc_p2p_sam', chatType: 'p2p', userName: 'Sam' },
        { botId: 'bot-a', chatId: 'oc_p2p_anon', chatType: 'p2p' },
        { botId: 'bot-a', chatId: 'oc_hist_group', chatType: 'group', chatName: '历史项目群' },
      ])

      const inferredView = res.schedules.find((s) => s.id === 'sched-inferred-p2p')!
      expect(inferredView.inferredOrigin).toMatchObject({
        botId: 'bot-a',
        botName: '助手A',
        chatType: 'p2p',
        chatId: 'oc_p2p_lin',
        chatName: '私聊 · 林晓',
        userOpenId: 'ou_lin',
        userName: '林晓',
      })

      // Enriched <schedule> prompt labels P2P target as 私聊「林晓」 instead of 群聊「oc_p2p_lin」
      await notifier.refreshScheduleContextCache()
      const msg: UserMessage = {
        role: 'user',
        content: [{ type: 'text', text: 'schedule_id_json: "sched-p2p-lin"\nreminder_prompt_json: "提醒打卡"' }],
        source: { kind: 'schedule' },
      } as unknown as UserMessage
      const enriched = notifier.enrichScheduleUserMessage('sess-run-1', msg)
      const enrichedText = enriched.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      expect(enrichedText).toContain('私聊「林晓」')
      expect(enrichedText).not.toContain('群聊「oc_p2p_lin」')
    } finally {
      store.close()
    }
  })

  it('preserves persisted P2P target metadata and enriches legacy P2P reminders & session bindings', () => {
    const store = makeStore()
    try {
      // 1. Schedule binding persists optional target metadata for long-term resilience
      const saved = store.upsertScheduleBinding({
        scheduleId: 'sched-persisted',
        enabled: true,
        targets: [
          {
            botId: 'bot-a',
            chatId: 'oc_p2p_expired',
            chatType: 'p2p',
            userOpenId: 'ou_expired',
            userName: '林晓',
          },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      expect(saved.targets).toEqual([
        {
          botId: 'bot-a',
          chatId: 'oc_p2p_expired',
          chatType: 'p2p',
          userOpenId: 'ou_expired',
          userName: '林晓',
        },
      ])
      expect(store.resolveChatTarget('bot-a', 'oc_p2p_expired', saved.targets[0])).toEqual({
        botId: 'bot-a',
        chatId: 'oc_p2p_expired',
        chatType: 'p2p',
        userOpenId: 'ou_expired',
        userName: '林晓',
      })

      // 2. Legacy P2P reminder without userName gets enriched on listReminders()
      store.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_owner',
        unionId: 'on_owner',
        name: '林晓',
        senderType: 'user',
      })
      store.upsertReminder({
        id: 'rem-p2p-legacy',
        title: '私聊复核事项',
        prompt: '检查进度',
        scheduledAt: '2026-12-01T10:00:00.000Z',
        status: 'scheduled',
        origin: {
          botId: 'bot-a',
          botName: '助手A',
          larkAppId: 'cli_test_a',
          chatType: 'p2p',
          chatId: 'dream:internal',
          deliveryMode: 'p2p',
          userOpenId: 'ou_owner',
        },
        mentions: [],
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
      })
      const reminders = store.listReminders('all')
      expect(reminders[0]?.origin.userName).toBe('林晓')

      // 3. CockpitProjector.listBindings() backfills P2P userName & detects legacy schedule bindings targeting P2P
      store.upsertBinding({
        routeKey: 'cli_test_a:oc_p2p_sched:p2p',
        botId: 'bot-a',
        botName: '助手A',
        larkAppId: 'cli_test_a',
        chatType: 'p2p',
        chatId: 'oc_p2p_sched',
        userOpenId: 'ou_owner',
        workspaceName: 'demo',
        sessionId: 'sess-p2p-main',
        agentPreset: 'codex',
        workingDir: '/Users/demo/workspace',
        trigger: 'p2p',
        createdAtMs: 1_000,
        lastActivityMs: 2_000,
      })
      store.upsertBinding({
        routeKey: 'cli_test_a:oc_p2p_sched:om_sched_1',
        botId: 'bot-a',
        botName: '助手A',
        larkAppId: 'cli_test_a',
        chatId: 'oc_p2p_sched',
        workspaceName: 'demo',
        sessionId: 'sess-p2p-sched',
        agentPreset: 'codex',
        workingDir: '/Users/demo/workspace',
        trigger: 'schedule',
        createdAtMs: 2_000,
        lastActivityMs: 3_000,
      })
      const bindings = store.listBindings()
      const mainP2p = bindings.find((b) => b.sessionId === 'sess-p2p-main')
      const schedP2p = bindings.find((b) => b.sessionId === 'sess-p2p-sched')
      expect(mainP2p?.userName).toBe('林晓')
      expect(schedP2p?.chatType).toBe('p2p')
      expect(schedP2p?.userName).toBe('林晓')
    } finally {
      store.close()
    }
  })

  it('buildCrossBotGroupNameIndex prefers configured readable names over discovered names and skips raw/internal IDs', () => {
    const index = buildCrossBotGroupNameIndex(
      [
        { chatId: 'oc_group_a', chatName: '  核心研发群  ' },
        { chatId: 'oc_group_a', chatName: '次选群名' },
        { chatId: 'oc_group_b', chatName: 'oc_group_b' },
        { chatId: 'dream:internal', chatName: 'dream:internal' },
      ],
      [
        { chatId: 'oc_group_a', name: '发现群名A' },
        { chatId: 'oc_group_b', name: '发现群名B' },
        { chatId: 'oc_group_c', name: 'cli_raw_entity' },
      ],
    )
    expect(index.get('oc_group_a')).toBe('核心研发群')
    expect(index.get('oc_group_b')).toBe('发现群名B')
    expect(index.has('oc_group_c')).toBe(false)
    expect(index.has('dream:internal')).toBe(false)
  })
})
